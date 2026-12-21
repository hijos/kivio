import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bindEmbeddedHost } from './embeddedHost'
import {
  hasHealthyFullAccessLink,
  isPeerEnvironmentSyncPaused,
  markPeerEnvironmentUnlinked,
  resetPeerLinkAutoSyncForTest,
  selectValidPeerUrls,
  startPeerLinkAutoSync,
  syncPeerLinkForEnvironment,
} from './peerLinkAutoSync'
import type { EnvironmentRegistry } from './registry'
import type { EnvironmentRpcSession } from './session'

function createMockRegistry(options: {
  primaryId?: string
  remoteId?: string
  remoteTier?: 'owner_full_device' | 'session_basic' | 'scoped' | undefined
  remotePhase?: 'connected' | 'connecting' | 'offline'
  remoteHttpBaseUrl?: string
  generation?: number
  remoteInvokeRpc?: ReturnType<typeof vi.fn>
}) {
  const primaryId = options.primaryId ?? '00000000-0000-0000-0000-000000000001'
  const remoteId = options.remoteId ?? '00000000-0000-0000-0000-000000000002'
  const remoteInvokeRpc = options.remoteInvokeRpc ?? vi.fn()
  const listeners = new Set<() => void>()

  const remoteSession: Partial<EnvironmentRpcSession> = {
    getSessionTier: options.remoteTier ? () => options.remoteTier! : undefined,
    prepared: {
      environmentId: remoteId,
      label: 'Host-B',
      httpBaseUrl: options.remoteHttpBaseUrl ?? 'http://127.0.0.1:4773',
      socketUrl: 'ws://127.0.0.1:4773/ws',
      httpAuthorization: { kind: 'Dpop', accessToken: 'tok', expiresAtEpochMs: Date.now() + 60_000 },
      target: { kind: 'Direct', environmentId: remoteId, label: 'Host-B', connectionId: 'conn-1' },
    },
    invokeRpc: remoteInvokeRpc as EnvironmentRpcSession['invokeRpc'],
  }

  let snapshot = {
    defaultEnvironmentId: primaryId,
    primaryLocalEnvironmentId: primaryId,
    entries: [
      {
        target: { kind: 'PrimaryLocal' as const, environmentId: primaryId, label: 'ZHY-Dev', httpBaseUrl: 'http://127.0.0.1:3773', wsBaseUrl: 'ws://127.0.0.1:3773/ws' },
        profile: null,
        enabled: true,
      },
      {
        target: { kind: 'Direct' as const, environmentId: remoteId, label: 'Host-B', connectionId: 'conn-1' },
        profile: null,
        enabled: true,
      },
    ],
    states: {
      [primaryId]: { desired: true, network: 'online', phase: 'connected', stage: null, attempt: 1, generation: 1, lastFailure: null, retryAt: null, activeRouteId: 'primary-local', refusedRouteIds: [] },
      [remoteId]: { desired: true, network: 'online', phase: options.remotePhase ?? 'connected', stage: null, attempt: 1, generation: options.generation ?? 1, lastFailure: null, retryAt: null, activeRouteId: 'direct', refusedRouteIds: [] },
    },
    cloudUser: null,
    cloudRelayUrl: '',
    cloudEnvironments: [],
    weights: {},
    resources: {},
    serverConfigs: {},
    autoBalanceDrafts: false,
  }

  const registry = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    isEmbeddedPrimaryLocal: (id: string) => id === primaryId,
    getSupervisor: (id: string) => (id === remoteId ? { getSession: () => remoteSession } : undefined),
    __emit: () => { for (const l of listeners) l() },
    __setGeneration: (gen: number) => {
      snapshot = {
        ...snapshot,
        states: {
          ...snapshot.states,
          [remoteId]: { ...snapshot.states[remoteId], generation: gen },
        },
      }
      for (const l of listeners) l()
    },
  } as unknown as EnvironmentRegistry & { __emit: () => void; __setGeneration: (gen: number) => void }

  return { registry, primaryId, remoteId, remoteInvokeRpc }
}

describe('peerLinkAutoSync', () => {
  let unbindEmbedded: (() => void) | undefined

  beforeEach(() => {
    resetPeerLinkAutoSyncForTest()
  })

  afterEach(() => {
    unbindEmbedded?.()
    unbindEmbedded = undefined
    resetPeerLinkAutoSyncForTest()
    vi.useRealTimers()
  })

  it('filters plain HTTP non-loopback LAN URLs while keeping HTTPS, Tailscale, and loopback', () => {
    expect(
      selectValidPeerUrls([
        'http://192.168.1.50:3773/',
        'https://relay.kivio.dev/kivio-link/t/env-1/',
        'http://100.64.1.2:3773/',
        'http://127.0.0.1:4773/',
        'https://relay.kivio.dev/kivio-link/t/env-1',
      ]),
    ).toEqual([
      'https://relay.kivio.dev/kivio-link/t/env-1',
      'http://100.64.1.2:3773',
      'http://127.0.0.1:4773',
    ])

    expect(
      selectValidPeerUrls(
        ['http://127.0.0.1:3773/', 'https://relay.kivio.dev/kivio-link/t/local/'],
        { preferNonLoopback: true },
      ),
    ).toEqual([
      'https://relay.kivio.dev/kivio-link/t/local',
      'http://127.0.0.1:3773',
    ])
  })

  it('detects healthy reachable FullAccess links and rejects expired or restricted links', () => {
    const now = 1_700_000_000_000
    const future = new Date(now + 3600_000).toISOString()
    const past = new Date(now - 60_000).toISOString()

    expect(
      hasHealthyFullAccessLink(
        {
          incoming: [],
          requests: [],
          outgoing: [{ environmentId: 'env-b', label: 'Host-B', urls: ['https://b.test'], access: 'full_access', status: 'reachable', linkedAt: future, expiresAt: future }],
        },
        'env-b',
        now,
      ),
    ).toBe(true)

    expect(
      hasHealthyFullAccessLink(
        {
          incoming: [],
          requests: [],
          outgoing: [{ environmentId: 'env-b', label: 'Host-B', urls: ['https://b.test'], access: 'workspace_write', status: 'reachable', linkedAt: future, expiresAt: future }],
        },
        'env-b',
        now,
      ),
    ).toBe(false)

    expect(
      hasHealthyFullAccessLink(
        {
          incoming: [],
          requests: [],
          outgoing: [{ environmentId: 'env-b', label: 'Host-B', urls: ['https://b.test'], access: 'full_access', status: 'reachable', linkedAt: past, expiresAt: past }],
        },
        'env-b',
        now,
      ),
    ).toBe(false)
  })

  it('auto-syncs bidirectional FullAccess peer links for connected OwnerFullDevice hosts', async () => {
    const remoteInvokeRpc = vi.fn(async (_cmd: string, args: { action: { action: string } }) => {
      if (args.action.action === 'list') return { incoming: [], requests: [], outgoing: [] }
      if (args.action.action === 'invite') {
        return {
          id: 'inv-remote',
          invitation: 'CODE-REMOTE',
          label: 'Host-B',
          urls: ['http://192.168.1.99:4773', 'http://127.0.0.1:4773'],
        }
      }
      if (args.action.action === 'link') return { link: {}, alreadyLinked: false }
      throw new Error(`Unexpected remote action ${args.action.action}`)
    })

    const { registry, primaryId, remoteId } = createMockRegistry({
      remoteTier: 'owner_full_device',
      remoteInvokeRpc,
    })

    const localInvoke = vi.fn(async (_cmd: string, args?: Record<string, unknown>) => {
      const action = (args?.action as { action?: string } | undefined)?.action
      if (action === 'list') return { incoming: [], requests: [], outgoing: [] }
      if (action === 'invite') {
        return {
          id: 'inv-local',
          invitation: 'CODE-LOCAL',
          label: 'ZHY-Dev',
          urls: ['http://127.0.0.1:3773', 'https://relay.example.com/kivio-link/t/local'],
        }
      }
      if (action === 'link') return { link: {}, alreadyLinked: false }
      throw new Error(`Unexpected local action ${String(action)}`)
    })
    unbindEmbedded = bindEmbeddedHost(registry, localInvoke)

    const status = await syncPeerLinkForEnvironment(remoteId, {
      registry,
      isDesktopRuntime: () => true,
    })
    expect(status.phase).toBe('synced')

    // Local linked to Remote using filtered valid URLs & remote pairing code
    expect(localInvoke).toHaveBeenCalledWith('kivio_peer_settings', {
      action: expect.objectContaining({
        action: 'link',
        url: 'http://127.0.0.1:4773',
        pairing_code: 'CODE-REMOTE',
        access: 'full_access',
        expected_environment_id: remoteId,
      }),
    })

    // Remote linked to Local prioritizing non-loopback HTTPS URL first with loopback fallback
    expect(remoteInvokeRpc).toHaveBeenCalledWith(
      'kivio_peer_settings',
      {
        action: expect.objectContaining({
          action: 'link',
          url: 'https://relay.example.com/kivio-link/t/local',
          alternate_urls: ['http://127.0.0.1:3773'],
          pairing_code: 'CODE-LOCAL',
          access: 'full_access',
          expected_environment_id: primaryId,
        }),
      },
      expect.objectContaining({ commandId: expect.any(String) }),
    )
  })

  it.each(['session_basic', 'scoped', undefined] as const)(
    'refuses to auto-sync when remote sessionTier is %s',
    async tier => {
      const remoteInvokeRpc = vi.fn()
      const { registry, remoteId } = createMockRegistry({
        remoteTier: tier,
        remoteInvokeRpc,
      })
      const localInvoke = vi.fn()
      unbindEmbedded = bindEmbeddedHost(registry, localInvoke)

      const stop = startPeerLinkAutoSync(registry, { isDesktopRuntime: () => true })
      await Promise.resolve()
      stop()

      expect(localInvoke).not.toHaveBeenCalled()
      expect(remoteInvokeRpc).not.toHaveBeenCalled()

      const res = await syncPeerLinkForEnvironment(remoteId, {
        registry,
        isDesktopRuntime: () => true,
      })
      expect(res.phase).toBe('idle')
      expect(localInvoke).not.toHaveBeenCalled()
    },
  )

  it('respects user unlink pause until explicitly forced, and bounds retry backoff on failure', async () => {
    vi.useFakeTimers()
    const remoteInvokeRpc = vi.fn().mockRejectedValue(new Error('transient offline'))
    const { registry, remoteId } = createMockRegistry({
      remoteTier: 'owner_full_device',
      remoteInvokeRpc,
    })
    const localInvoke = vi.fn(async () => ({ incoming: [], requests: [], outgoing: [] }))
    unbindEmbedded = bindEmbeddedHost(registry, localInvoke)

    // Paused after user unlink -> startPeerLinkAutoSync must not trigger sync
    markPeerEnvironmentUnlinked(remoteId)
    expect(isPeerEnvironmentSyncPaused(remoteId)).toBe(true)
    const stop = startPeerLinkAutoSync(registry, {
      isDesktopRuntime: () => true,
      backoffMs: [100, 200],
    })
    await Promise.resolve()
    expect(remoteInvokeRpc).not.toHaveBeenCalled()

    // Explicit force clears pause, attempts sync, fails, then schedules bounded retry
    await expect(
      syncPeerLinkForEnvironment(remoteId, {
        registry,
        isDesktopRuntime: () => true,
        backoffMs: [100, 200],
        force: true,
      }),
    ).rejects.toThrow('transient offline')
    expect(isPeerEnvironmentSyncPaused(remoteId)).toBe(false)
    expect(remoteInvokeRpc).toHaveBeenCalledTimes(1)

    // Advance past 1st backoff (100ms) -> 2nd (and final) attempt fires
    await vi.advanceTimersByTimeAsync(150)
    expect(remoteInvokeRpc).toHaveBeenCalledTimes(2)

    // Advance well past any further delay -> bounded, no 3rd attempt
    await vi.advanceTimersByTimeAsync(10_000)
    expect(remoteInvokeRpc).toHaveBeenCalledTimes(2)
    stop()
  })
})
