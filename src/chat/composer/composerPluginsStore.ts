import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { environmentReadScope, environmentView, subscribeReadScope } from '../../api/environmentView'
import type { ChatMcpServer } from '../../api/tauri'
import { isPluginManagedServer } from '../../settings/public/connectors'
import { chatApi } from '../api'
import {
  clearComposerPluginsLocal,
  composerPluginDeviceScopePrefix,
  composerPluginScopeKey,
  composerPluginScopeMatchesPrefix,
  createPluginIconElement,
  emitComposerPluginChange,
  EMPTY_PLUGIN_ITEMS,
  findPluginMentions,
  formatComposerPluginMention,
  getActiveComposerPluginScopeKey,
  normalizePluginMentionsForMarkdown,
  pluginFetchedAtByScope,
  pluginInflightByScope,
  pluginStoreByScope,
  resolvePluginByRef,
  setActiveComposerPluginScopeKey,
  setComposerPluginsLocal,
  setScopedComposerPlugins,
  subscribeComposerPlugins,
  useComposerPluginsSnapshot,
  type ComposerPluginItem,
  type ComposerPluginKind,
  type ComposerPluginSettingsTarget,
  type ComposerPluginStatus,
  type PluginMentionMatch,
} from './composerPluginMentions'

export {
  clearComposerPluginsLocal,
  composerPluginScopeKey,
  createPluginIconElement,
  findPluginMentions,
  formatComposerPluginMention,
  normalizePluginMentionsForMarkdown,
  resolvePluginByRef,
  setComposerPluginsLocal,
  useComposerPluginsSnapshot,
  type ComposerPluginItem,
  type ComposerPluginKind,
  type ComposerPluginSettingsTarget,
  type ComposerPluginStatus,
  type PluginMentionMatch,
}

const FRESH_TTL_MS = 120_000
const EMPTY_TTL_MS = 15_000

export function refreshComposerPlugins(
  usesExternalRuntime: boolean,
  externalAgentName?: string | null,
  conversationId?: string | null,
  projectId?: string | null,
): Promise<void> {
  const session = environmentReadScope()
  const view = environmentView()
  const scopeKey = composerPluginScopeKey(usesExternalRuntime, externalAgentName, conversationId, projectId)
  setActiveComposerPluginScopeKey(scopeKey)
  const existing = pluginInflightByScope.get(scopeKey)
  if (existing) return existing
  if (typeof chatApi.listComposerPlugins !== 'function') {
    return Promise.resolve()
  }
  const agentId = usesExternalRuntime ? (externalAgentName ?? null) : null
  const task = chatApi
    .listComposerPlugins(agentId, conversationId, projectId)
    .then((items) => {
      if (environmentReadScope() !== session || environmentView() !== view) return
      setScopedComposerPlugins(scopeKey, items)
      emitComposerPluginChange()
    })
    .catch(() => {
      // Do not cache transient IPC failures so opening `@` again retries cleanly.
    })
    .finally(() => {
      if (pluginInflightByScope.get(scopeKey) === task) pluginInflightByScope.delete(scopeKey)
    })
  pluginInflightByScope.set(scopeKey, task)
  return task
}

function fallbackItemsFromMcpServers(mcpServers?: readonly ChatMcpServer[]): ComposerPluginItem[] {
  if (!mcpServers?.length) return []
  return mcpServers
    .filter((s) => s.name.trim() && s.name.trim().toLowerCase() !== 'kivio-server')
    .map((s) => {
      const isConnector = Boolean(s.connectorId?.trim())
      const isPlugin = isPluginManagedServer(s)
      const needsAuth = isConnector
        && !s.connectorId?.startsWith('plugin:')
        && !s.auth?.accessToken?.trim()
        && !Object.entries(s.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'authorization' && v.trim())
        && s.transport !== 'stdio'
      return {
        id: `kivio-mcp:${s.id}`,
        name: s.name.trim(),
        slug: s.connectorId ?? null,
        kind: isPlugin || isConnector ? 'plugin' : 'mcp',
        status: needsAuth ? 'needs_auth' : s.enabled ? 'connected' : 'disabled',
        description: s.url?.trim() || s.command?.trim() || null,
        settingsTarget: 'mcp',
        runtimeRefId: s.id,
      }
    })
}

export function useComposerPlugins(options?: {
  enabled?: boolean
  usesExternalRuntime?: boolean
  externalAgentName?: string | null
  conversationId?: string | null
  projectId?: string | null
  scopeKey?: string | null
  mcpServers?: readonly ChatMcpServer[]
  eager?: boolean
  /** Read cached scope only without triggering IPC refresh or mutating global activeScopeKey. */
  readOnly?: boolean
}): readonly ComposerPluginItem[] {
  const enabled = options?.enabled ?? true
  const readOnly = Boolean(options?.readOnly)
  const usesExternal = Boolean(options?.usesExternalRuntime && options?.externalAgentName)
  const session = useSyncExternalStore(subscribeReadScope, environmentReadScope)
  const prefix = composerPluginDeviceScopePrefix()
  const scopeKey = options?.scopeKey
    ?? (options
      ? composerPluginScopeKey(usesExternal, options.externalAgentName, options.conversationId, options.projectId)
      : null)

  const snapshot = useSyncExternalStore(
    subscribeComposerPlugins,
    () => {
      if (!enabled) return EMPTY_PLUGIN_ITEMS
      const activeScopeKey = getActiveComposerPluginScopeKey()
      const targetKey = scopeKey
        ?? (composerPluginScopeMatchesPrefix(activeScopeKey, prefix) ? activeScopeKey : `${prefix}builtin`)
      const exact = pluginStoreByScope.get(targetKey)
      if (exact) return exact
      if (usesExternal && options?.externalAgentName) {
        const genericCliKey = `${prefix}cli:${options.externalAgentName}:`
        const genericCli = pluginStoreByScope.get(genericCliKey)
        if (genericCli) return genericCli
        if (activeScopeKey.startsWith(genericCliKey)) {
          return pluginStoreByScope.get(activeScopeKey) ?? EMPTY_PLUGIN_ITEMS
        }
      }
      return EMPTY_PLUGIN_ITEMS
    },
  )

  useEffect(() => {
    void session
    if (readOnly || !scopeKey || !enabled) return
    setActiveComposerPluginScopeKey(scopeKey)
    const cached = pluginStoreByScope.get(scopeKey)
    const age = Date.now() - (pluginFetchedAtByScope.get(scopeKey) ?? 0)
    const ttl = cached && cached.length > 0 ? FRESH_TTL_MS : EMPTY_TTL_MS
    if (!cached || age > ttl || (options?.eager && age > 15_000)) {
      void refreshComposerPlugins(
        usesExternal,
        options?.externalAgentName,
        options?.conversationId,
        options?.projectId,
      )
    }
  }, [
    enabled,
    options?.conversationId,
    options?.eager,
    options?.externalAgentName,
    options?.projectId,
    readOnly,
    scopeKey,
    session,
    usesExternal,
  ])

  const mcpServers = options?.mcpServers
  return useMemo(() => {
    if (!enabled) return EMPTY_PLUGIN_ITEMS
    if (snapshot.length > 0 || usesExternal || !mcpServers?.length) return snapshot
    return fallbackItemsFromMcpServers(mcpServers)
  }, [enabled, mcpServers, snapshot, usesExternal])
}
