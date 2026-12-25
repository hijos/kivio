import { useEffect, useMemo, useState } from 'react'
import { chatApi } from '../api'
import {
  clearComposerConversationsLocal,
  conversationFetchedAtByEnv,
  conversationInflightByEnv,
  conversationStoreByEnv,
  createConversationIconElement,
  currentComposerConversationEnvKey,
  emitComposerConversationChange,
  findConversationMentions,
  formatComposerConversationMention,
  isMentionableConversation,
  normalizeConversationMentionsForMarkdown,
  parseConversationMentionRef,
  prettifyConversationMentions,
  resolveConversationMentionTitle,
  sanitizeConversationMentionTitle,
  setComposerConversationsLocal,
  toComposerConversationItem,
  useComposerConversationsSnapshot,
  type ComposerConversationItem,
  type ConversationMentionMatch,
} from './composerConversationMentions'

export {
  clearComposerConversationsLocal,
  createConversationIconElement,
  findConversationMentions,
  formatComposerConversationMention,
  normalizeConversationMentionsForMarkdown,
  parseConversationMentionRef,
  prettifyConversationMentions,
  resolveConversationMentionTitle,
  sanitizeConversationMentionTitle,
  setComposerConversationsLocal,
  useComposerConversationsSnapshot,
  type ComposerConversationItem,
  type ConversationMentionMatch,
}

const FRESH_TTL_MS = 60_000
const EMPTY_TTL_MS = 10_000

export function refreshComposerConversations(envKey = currentComposerConversationEnvKey()): Promise<void> {
  const existing = conversationInflightByEnv.get(envKey)
  if (existing) return existing
  if (typeof chatApi.getConversations !== 'function') {
    return Promise.resolve()
  }
  const task = chatApi
    .getConversations(0, 60)
    .then((items) => {
      if (envKey !== currentComposerConversationEnvKey()) return
      conversationStoreByEnv.set(
        envKey,
        items.map(toComposerConversationItem).filter(isMentionableConversation),
      )
      conversationFetchedAtByEnv.set(envKey, Date.now())
      emitComposerConversationChange()
    })
    .catch(() => {
      // Leave cache untouched so reopening `@` can retry cleanly.
    })
    .finally(() => {
      conversationInflightByEnv.delete(envKey)
    })
  conversationInflightByEnv.set(envKey, task)
  return task
}

const CONVERSATION_CATEGORY_QUERIES = new Set(['对话', '会话', '聊天', 'chat', 'chats', 'conv', 'conversation', 'conversations'])

export function isConversationCategoryQuery(query: string): boolean {
  return CONVERSATION_CATEGORY_QUERIES.has(query.trim().toLowerCase())
}

export interface ComposerConversationSearchResult {
  query: string
  items: ComposerConversationItem[]
  ready: boolean
}

export function useComposerConversations(
  query: string | null,
  currentConversationId?: string | null,
): ComposerConversationSearchResult | null {
  const envKey = currentComposerConversationEnvKey()
  const cached = useComposerConversationsSnapshot()
  const [remote, setRemote] = useState<{
    envKey: string
    query: string
    items: ComposerConversationItem[]
  } | null>(null)

  useEffect(() => {
    if (query === null) return
    const age = Date.now() - (conversationFetchedAtByEnv.get(envKey) ?? 0)
    const ttl = cached.length > 0 ? FRESH_TTL_MS : EMPTY_TTL_MS
    if (!conversationStoreByEnv.has(envKey) || age > ttl) {
      void refreshComposerConversations(envKey)
    }
  }, [cached.length, envKey, query])

  useEffect(() => {
    if (query === null) {
      setRemote(null)
      return
    }
    const trimmed = query.trim()
    if (!trimmed || isConversationCategoryQuery(trimmed) || typeof chatApi.searchConversations !== 'function') {
      setRemote(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void chatApi
        .searchConversations(trimmed, 15)
        .then((hits) => {
          if (cancelled || envKey !== currentComposerConversationEnvKey()) return
          const normalized = hits
            .map(toComposerConversationItem)
            .filter(isMentionableConversation)
          setRemote({ envKey, query: trimmed, items: normalized })
        })
        .catch(() => {
          if (!cancelled) setRemote({ envKey, query: trimmed, items: [] })
        })
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [envKey, query])

  return useMemo(() => {
    if (query === null) return null
    const trimmed = query.trim()
    const q = trimmed.toLowerCase()
    const seen = new Set<string>()
    const merged: ComposerConversationItem[] = []
    const pushIfAllowed = (item: ComposerConversationItem) => {
      if (!item.id || item.id === currentConversationId || seen.has(item.id)) return
      if (!isMentionableConversation(item)) return
      seen.add(item.id)
      merged.push(item)
    }

    if (!q || isConversationCategoryQuery(q)) {
      for (const item of cached) pushIfAllowed(item)
      return {
        query,
        items: merged.slice(0, !q ? 6 : 12),
        ready: conversationStoreByEnv.has(envKey) || cached.length > 0,
      }
    }

    for (const item of cached) {
      const title = item.title.toLowerCase()
      const preview = (item.preview ?? '').toLowerCase()
      const folder = (item.folder ?? '').toLowerCase()
      if (title.includes(q) || preview.includes(q) || folder.includes(q)) {
        pushIfAllowed(item)
      }
    }
    const remoteMatches = remote && remote.envKey === envKey && remote.query === trimmed
      ? remote.items
      : null
    if (remoteMatches) {
      for (const item of remoteMatches) pushIfAllowed(item)
    }

    merged.sort((a, b) => {
      const rank = (item: ComposerConversationItem) => {
        const title = item.title.toLowerCase()
        if (title === q) return 0
        if (title.startsWith(q)) return 1
        if (title.includes(q)) return 2
        return 3
      }
      const diff = rank(a) - rank(b)
      if (diff !== 0) return diff
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })

    return {
      query,
      items: merged.slice(0, 10),
      ready: Boolean(remoteMatches) || conversationStoreByEnv.has(envKey),
    }
  }, [cached, currentConversationId, envKey, query, remote])
}
