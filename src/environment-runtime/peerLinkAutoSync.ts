import { safeIsTauriRuntime } from '../api/environmentContracts'
import type { PeerInvitationInfo, PeerLinkSummary, PeerSettingsSnapshot } from '../api/peerHandoffContracts'
import { generateRpcCommandId } from '../api/remoteBridge'
import { useSyncExternalStore } from 'react'
import { invokeEmbedded } from './embeddedHost'
import { isLocalLoopbackHost, isSharedAddressSpaceHost, isTailnetHost } from './hostClassification'
import type { EnvironmentId } from './model'
import { getSharedEnvironmentRegistry, type EnvironmentRegistry } from './registry'
import type { EnvironmentRpcSession } from './session'
import { matchesTarget } from './targetedCommand'

export type PeerAutoSyncPhase = 'idle' | 'syncing' | 'synced' | 'paused' | 'error'

export interface PeerAutoSyncStatus {
  readonly phase: PeerAutoSyncPhase
  readonly lastSyncedAt?: number
  readonly lastError?: string
  readonly attempts: number
}

export interface PeerLinkAutoSyncOptions {
  readonly isDesktopRuntime?: () => boolean
  readonly backoffMs?: readonly number[]
  readonly now?: () => number
}

const DEFAULT_BACKOFF_MS: readonly number[] = [5_000, 15_000, 45_000, 120_000]
const EXPIRY_SAFETY_MARGIN_MS = 60_000
const EMPTY_STATUS_MAP: Readonly<Record<EnvironmentId, PeerAutoSyncStatus>> = Object.freeze({})

function isFullAccess(access: string | undefined): boolean {
  if (!access) return false
  const norm = access.trim().toLowerCase()
  return norm === 'full_access' || norm === 'full-access'
}

function parseExpiryMs(expiresAt: string | number | undefined): number {
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt)) {
    return expiresAt < 1e12 ? expiresAt * 1000 : expiresAt
  }
  if (typeof expiresAt === 'string' && expiresAt.trim()) {
    const parsed = Date.parse(expiresAt)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

export function hasHealthyFullAccessLink(
  snapshot: PeerSettingsSnapshot | null | undefined,
  targetEnvironmentId: EnvironmentId,
  nowMs = Date.now(),
): boolean {
  const outgoing: readonly PeerLinkSummary[] = snapshot?.outgoing ?? []
  return outgoing.some(
    link =>
      link.environmentId === targetEnvironmentId &&
      isFullAccess(link.access) &&
      link.status === 'reachable' &&
      parseExpiryMs(link.expiresAt) > nowMs + EXPIRY_SAFETY_MARGIN_MS,
  )
}

/**
 * Filters & normalizes candidate peer URLs to match `kivio_work::peer_handoff::normalize_peer_base_url`:
 * allows `https://`, or `http://` strictly on loopback or Tailscale hosts, with no userinfo/query/hash.
 */
export function selectValidPeerUrls(
  rawUrls: readonly (string | null | undefined)[],
  options?: { readonly preferNonLoopback?: boolean },
): string[] {
  const nonLoopback: string[] = []
  const loopback: string[] = []
  const seen = new Set<string>()
  for (const raw of rawUrls) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      continue
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue
    if (parsed.username || parsed.password || parsed.search || parsed.hash) continue
    const host = parsed.hostname
    if (!host) continue
    const isLoop = isLocalLoopbackHost(host)
    if (parsed.protocol === 'http:' && !isLoop && !isTailnetHost(host) && !isSharedAddressSpaceHost(host)) continue
    const normalized = parsed.toString().replace(/\/+$/, '')
    if (seen.has(normalized)) continue
    seen.add(normalized)
    if (options?.preferNonLoopback && isLoop) {
      loopback.push(normalized)
    } else {
      nonLoopback.push(normalized)
    }
  }
  return [...nonLoopback, ...loopback]
}

function getEligibleOwnerFullSession(
  registry: EnvironmentRegistry,
  environmentId: EnvironmentId,
): { primaryLocalId: EnvironmentId; primaryLabel: string; remoteLabel: string; session: EnvironmentRpcSession; generation: number } | null {
  const snapshot = registry.getSnapshot()
  const primaryLocalId = snapshot.primaryLocalEnvironmentId
  if (!primaryLocalId || !registry.isEmbeddedPrimaryLocal(primaryLocalId)) return null
  if (environmentId === primaryLocalId) return null

  const entry = snapshot.entries.find(item => item.target.environmentId === environmentId)
  if (!entry?.enabled) return null
  const state = snapshot.states[environmentId]
  if (state?.phase !== 'connected') return null

  const session = registry.getSupervisor(environmentId)?.getSession()
  if (!session || !matchesTarget(environmentId, session)) return null
  // Strict security gate: NEVER auto-sync for session_basic, scoped, or unverified sessions.
  if (session.getSessionTier?.() !== 'owner_full_device') return null

  const primaryEntry = snapshot.entries.find(item => item.target.environmentId === primaryLocalId)
  return {
    primaryLocalId,
    primaryLabel: primaryEntry?.target.label || 'Primary Host',
    remoteLabel: entry.target.label || environmentId,
    session,
    generation: state.generation,
  }
}

class PeerLinkAutoSyncCoordinator {
  private readonly inflight = new Map<EnvironmentId, Promise<PeerAutoSyncStatus>>()
  private readonly pausedByUser = new Set<EnvironmentId>()
  private readonly statuses = new Map<EnvironmentId, PeerAutoSyncStatus>()
  private readonly syncedGeneration = new Map<EnvironmentId, number>()
  private readonly failedAttempts = new Map<EnvironmentId, { generation: number; count: number }>()
  private readonly retryTimers = new Map<EnvironmentId, ReturnType<typeof setTimeout>>()
  private readonly listeners = new Set<() => void>()
  private snapshotCache: Readonly<Record<EnvironmentId, PeerAutoSyncStatus>> = EMPTY_STATUS_MAP

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): Readonly<Record<EnvironmentId, PeerAutoSyncStatus>> => this.snapshotCache

  private emit(): void {
    const next: Record<EnvironmentId, PeerAutoSyncStatus> = {}
    for (const [id, status] of this.statuses) next[id] = status
    this.snapshotCache = next
    for (const listener of this.listeners) listener()
  }

  private setStatus(environmentId: EnvironmentId, status: PeerAutoSyncStatus): void {
    this.statuses.set(environmentId, status)
    this.emit()
  }

  private clearTimer(environmentId: EnvironmentId): void {
    const timer = this.retryTimers.get(environmentId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.retryTimers.delete(environmentId)
    }
  }

  markUnlinked(environmentId: EnvironmentId): void {
    this.pausedByUser.add(environmentId)
    this.syncedGeneration.delete(environmentId)
    this.failedAttempts.delete(environmentId)
    this.clearTimer(environmentId)
    this.setStatus(environmentId, { phase: 'paused', attempts: 0 })
  }

  isPaused(environmentId: EnvironmentId): boolean {
    return this.pausedByUser.has(environmentId)
  }

  start(registry: EnvironmentRegistry, options: PeerLinkAutoSyncOptions = {}): () => void {
    const isDesktop = options.isDesktopRuntime ?? safeIsTauriRuntime
    if (!isDesktop()) return () => {}

    let disposed = false
    const scan = () => {
      if (disposed) return
      const snapshot = registry.getSnapshot()
      const primaryLocalId = snapshot.primaryLocalEnvironmentId
      if (!primaryLocalId || !registry.isEmbeddedPrimaryLocal(primaryLocalId)) return

      for (const entry of snapshot.entries) {
        const envId = entry.target.environmentId
        if (envId === primaryLocalId) continue
        if (this.pausedByUser.has(envId)) continue

        const eligible = getEligibleOwnerFullSession(registry, envId)
        if (!eligible) continue

        if (this.syncedGeneration.get(envId) === eligible.generation) continue
        if (this.inflight.has(envId) || this.retryTimers.has(envId)) continue

        const prior = this.failedAttempts.get(envId)
        const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS
        if (prior && prior.generation === eligible.generation && prior.count >= backoff.length) {
          continue
        }

        void this.sync(registry, envId, { ...options, isDesktopRuntime: isDesktop, force: false })
      }
    }

    const unsubscribe = registry.subscribe(scan)
    scan()
    return () => {
      disposed = true
      unsubscribe()
      for (const timer of this.retryTimers.values()) clearTimeout(timer)
      this.retryTimers.clear()
    }
  }

  async sync(
    registry: EnvironmentRegistry,
    environmentId: EnvironmentId,
    options: PeerLinkAutoSyncOptions & { readonly force?: boolean } = {},
  ): Promise<PeerAutoSyncStatus> {
    const isDesktop = options.isDesktopRuntime ?? safeIsTauriRuntime
    if (!isDesktop()) {
      return { phase: 'idle', attempts: 0 }
    }
    if (options.force) {
      this.pausedByUser.delete(environmentId)
      this.syncedGeneration.delete(environmentId)
      this.failedAttempts.delete(environmentId)
      this.clearTimer(environmentId)
    } else if (this.pausedByUser.has(environmentId)) {
      return { phase: 'paused', attempts: 0 }
    }

    const existing = this.inflight.get(environmentId)
    if (existing) return existing

    const eligible = getEligibleOwnerFullSession(registry, environmentId)
    if (!eligible) {
      const status: PeerAutoSyncStatus = { phase: 'idle', attempts: 0 }
      if (options.force) {
        throw new Error('目标设备未处于全权在线连接状态（需要 OwnerFullDevice 会话）')
      }
      return status
    }

    const { primaryLocalId, primaryLabel, remoteLabel, session, generation } = eligible
    const now = options.now ?? Date.now
    const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS
    const prior = this.failedAttempts.get(environmentId)
    const attemptNumber = prior && prior.generation === generation ? prior.count + 1 : 1

    const task = (async (): Promise<PeerAutoSyncStatus> => {
      this.setStatus(environmentId, { phase: 'syncing', attempts: attemptNumber })
      try {
        const [localList, remoteList] = await Promise.all([
          invokeEmbedded<PeerSettingsSnapshot>(registry, 'kivio_peer_settings', {
            action: { action: 'list' },
          }),
          session.invokeRpc<PeerSettingsSnapshot>('kivio_peer_settings', {
            action: { action: 'list' },
          }),
        ])

        const currentNow = now()
        const localHasRemote = hasHealthyFullAccessLink(localList, environmentId, currentNow)
        const remoteHasLocal = hasHealthyFullAccessLink(remoteList, primaryLocalId, currentNow)

        let directionAError: string | null = null
        let directionBError: string | null = null

        // Direction A: PrimaryLocal -> Remote
        if (!localHasRemote) {
          try {
            const remoteInvite = await session.invokeRpc<PeerInvitationInfo>(
              'kivio_peer_settings',
              { action: { action: 'invite', access: 'full_access' } },
              { commandId: generateRpcCommandId() },
            )
            const urls = selectValidPeerUrls([
              session.prepared.httpBaseUrl,
              ...(remoteInvite.urls ?? []),
            ])
            if (!urls.length) {
              throw new Error('No valid reachable peer URL for remote host')
            }
            await invokeEmbedded(registry, 'kivio_peer_settings', {
              action: {
                action: 'link',
                url: urls[0],
                ...(urls.length > 1 ? { alternate_urls: urls.slice(1) } : {}),
                pairing_code: remoteInvite.invitation,
                access: 'full_access',
                expected_environment_id: environmentId,
                expected_label: remoteInvite.label || remoteLabel,
              },
            })
          } catch (error) {
            directionAError = error instanceof Error ? error.message : String(error)
          }
        }

        // Direction B: Remote -> PrimaryLocal
        if (!remoteHasLocal) {
          try {
            const localInvite = await invokeEmbedded<PeerInvitationInfo>(
              registry,
              'kivio_peer_settings',
              { action: { action: 'invite', access: 'full_access' } },
            )
            const urls = selectValidPeerUrls(localInvite.urls ?? [], {
              preferNonLoopback: true,
            })
            if (!urls.length) {
              throw new Error('No valid reachable peer URL for primary local host')
            }
            await session.invokeRpc(
              'kivio_peer_settings',
              {
                action: {
                  action: 'link',
                  url: urls[0],
                  ...(urls.length > 1 ? { alternate_urls: urls.slice(1) } : {}),
                  pairing_code: localInvite.invitation,
                  access: 'full_access',
                  expected_environment_id: primaryLocalId,
                  expected_label: localInvite.label || primaryLabel,
                },
              },
              { commandId: generateRpcCommandId() },
            )
          } catch (error) {
            directionBError = error instanceof Error ? error.message : String(error)
          }
        }

        if (directionAError || directionBError) {
          const combinedError = [directionAError, directionBError].filter(Boolean).join('; ')
          throw new Error(combinedError)
        }

        this.syncedGeneration.set(environmentId, generation)
        this.failedAttempts.delete(environmentId)
        this.clearTimer(environmentId)
        const synced: PeerAutoSyncStatus = {
          phase: 'synced',
          lastSyncedAt: now(),
          attempts: attemptNumber,
        }
        this.setStatus(environmentId, synced)
        return synced
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.failedAttempts.set(environmentId, { generation, count: attemptNumber })
        const failed: PeerAutoSyncStatus = {
          phase: 'error',
          lastError: message,
          attempts: attemptNumber,
        }
        this.setStatus(environmentId, failed)

        if (!this.pausedByUser.has(environmentId) && attemptNumber < backoff.length) {
          const delay = backoff[attemptNumber - 1]
          this.clearTimer(environmentId)
          const timer = setTimeout(() => {
            this.retryTimers.delete(environmentId)
            void this.sync(registry, environmentId, { ...options, force: false }).catch(() => {})
          }, delay)
          this.retryTimers.set(environmentId, timer)
        }
        if (options.force) throw error
        return failed
      } finally {
        this.inflight.delete(environmentId)
      }
    })()

    this.inflight.set(environmentId, task)
    return task
  }

  resetForTest(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.inflight.clear()
    this.pausedByUser.clear()
    this.statuses.clear()
    this.syncedGeneration.clear()
    this.failedAttempts.clear()
    this.snapshotCache = EMPTY_STATUS_MAP
    this.emit()
  }
}

const sharedCoordinator = new PeerLinkAutoSyncCoordinator()

export function startPeerLinkAutoSync(
  registry: EnvironmentRegistry = getSharedEnvironmentRegistry(),
  options?: PeerLinkAutoSyncOptions,
): () => void {
  return sharedCoordinator.start(registry, options)
}

export function syncPeerLinkForEnvironment(
  environmentId: EnvironmentId,
  options?: PeerLinkAutoSyncOptions & { readonly force?: boolean; readonly registry?: EnvironmentRegistry },
): Promise<PeerAutoSyncStatus> {
  return sharedCoordinator.sync(options?.registry ?? getSharedEnvironmentRegistry(), environmentId, options)
}

export function markPeerEnvironmentUnlinked(environmentId: EnvironmentId): void {
  sharedCoordinator.markUnlinked(environmentId)
}

export function isPeerEnvironmentSyncPaused(environmentId: EnvironmentId): boolean {
  return sharedCoordinator.isPaused(environmentId)
}

export function getPeerLinkAutoSyncSnapshot(): Readonly<Record<EnvironmentId, PeerAutoSyncStatus>> {
  return sharedCoordinator.getSnapshot()
}

export function usePeerLinkAutoSyncStatuses(): Readonly<Record<EnvironmentId, PeerAutoSyncStatus>> {
  return useSyncExternalStore(
    sharedCoordinator.subscribe,
    sharedCoordinator.getSnapshot,
    () => EMPTY_STATUS_MAP,
  )
}

export function resetPeerLinkAutoSyncForTest(): void {
  sharedCoordinator.resetForTest()
}
