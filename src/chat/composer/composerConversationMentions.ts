import { useSyncExternalStore } from 'react'
import { environmentView, subscribeEnvironmentView } from '../../api/environmentView'
import { displayConversationTitle, isPlaceholderTitle } from '../conversationTitle'
import type { ConversationListItem, ConversationSearchHit } from '../types'

export interface ComposerConversationItem {
  id: string
  title: string
  preview?: string
  updatedAt?: number
  folder?: string | null
  projectId?: string | null
  setId?: string | null
  botId?: string | null
  archived?: boolean
  messageCount?: number
}

const EMPTY_ITEMS: readonly ComposerConversationItem[] = []
export const conversationStoreByEnv = new Map<string, readonly ComposerConversationItem[]>()
export const conversationFetchedAtByEnv = new Map<string, number>()
export const conversationInflightByEnv = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
const MAX_TITLE_CHARS = 48

export function currentComposerConversationEnvKey(): string {
  return environmentView().environmentId ?? 'local'
}

export function emitComposerConversationChange() {
  for (const listener of listeners) listener()
}

export function toComposerConversationItem(
  item: ConversationListItem | ConversationSearchHit | ComposerConversationItem,
): ComposerConversationItem {
  const rawTitle = displayConversationTitle(item.title, item.preview)
  const title = rawTitle || item.title?.trim() || ''
  return {
    id: item.id,
    title,
    preview: item.preview,
    updatedAt: 'updatedAt' in item && item.updatedAt !== undefined
      ? item.updatedAt
      : 'updated_at' in item ? item.updated_at : undefined,
    folder: item.folder ?? null,
    projectId: 'projectId' in item && item.projectId !== undefined
      ? item.projectId
      : 'project_id' in item ? (item.project_id ?? null) : null,
    setId: 'setId' in item && item.setId !== undefined
      ? item.setId
      : 'set_id' in item ? (item.set_id ?? null) : null,
    botId: 'botId' in item && item.botId !== undefined
      ? item.botId
      : 'bot_id' in item ? (item.bot_id ?? null) : null,
    archived: item.archived,
    messageCount: 'messageCount' in item && item.messageCount !== undefined
      ? item.messageCount
      : 'message_count' in item ? item.message_count : undefined,
  }
}

export function isMentionableConversation(item: ComposerConversationItem): boolean {
  if (!item.id || item.archived) return false
  if (item.messageCount === 0 && !item.preview?.trim() && (!item.title || isPlaceholderTitle(item.title))) {
    return false
  }
  return Boolean(item.title.trim() || item.preview?.trim())
}

export function setComposerConversationsLocal(
  items: ReadonlyArray<ConversationListItem | ComposerConversationItem>,
  envKey = currentComposerConversationEnvKey(),
) {
  const normalized = items
    .map(toComposerConversationItem)
    .filter(isMentionableConversation)
  conversationStoreByEnv.set(envKey, normalized)
  conversationFetchedAtByEnv.set(envKey, Date.now())
  emitComposerConversationChange()
}

export function clearComposerConversationsLocal() {
  conversationStoreByEnv.clear()
  conversationFetchedAtByEnv.clear()
  conversationInflightByEnv.clear()
  emitComposerConversationChange()
}

function subscribeComposerConversationsSnapshot(listener: () => void): () => void {
  listeners.add(listener)
  const unsubView = subscribeEnvironmentView(listener)
  return () => {
    listeners.delete(listener)
    unsubView()
  }
}

export function getComposerConversationsSnapshot(): readonly ComposerConversationItem[] {
  return conversationStoreByEnv.get(currentComposerConversationEnvKey()) ?? EMPTY_ITEMS
}

export function useComposerConversationsSnapshot(): readonly ComposerConversationItem[] {
  return useSyncExternalStore(
    subscribeComposerConversationsSnapshot,
    getComposerConversationsSnapshot,
    getComposerConversationsSnapshot,
  )
}

export function resolveConversationMentionTitle(
  conversations: readonly ComposerConversationItem[],
  conversationId: string,
  fallbackTitle: string,
): string {
  const hit = conversations.find((item) => item.id === conversationId)
  return hit?.title?.trim() || fallbackTitle
}

function isBoundaryBefore(value: string, start: number): boolean {
  return start === 0 || /[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。！？；：（）【】,.!?;:()[\]"'“”‘’]/u.test(value[start - 1])
}

function isValidConversationId(id: string): boolean {
  return Boolean(id) && id.length <= 128 && !id.includes('..') && /^[A-Za-z0-9_.:-]+$/.test(id)
}

export function sanitizeConversationMentionTitle(rawTitle: string): string {
  const flat = rawTitle
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\[/g, '（')
    .replace(/\]/g, '）')
    .trim()
  if (!flat) return '对话'
  const chars = Array.from(flat)
  return chars.length > MAX_TITLE_CHARS
    ? `${chars.slice(0, MAX_TITLE_CHARS - 1).join('')}…`
    : flat
}

export function formatComposerConversationMention(conversationId: string, title: string): string {
  return `@[${sanitizeConversationMentionTitle(title)}](chat:${conversationId.trim()})`
}

export interface ConversationMentionMatch {
  start: number
  end: number
  token: string
  conversationId: string
  title: string
}

export function findConversationMentions(value: string): ConversationMentionMatch[] {
  if (!value.includes('@[')) return []
  const matches: ConversationMentionMatch[] = []
  let codeFence = ''
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '`') {
      let end = i + 1
      while (value[end] === '`') end++
      const fence = value.slice(i, end)
      if (!codeFence) codeFence = fence
      else if (fence === codeFence) codeFence = ''
      i = end - 1
      continue
    }
    if (codeFence || value[i] !== '@' || value[i + 1] !== '[' || !isBoundaryBefore(value, i)) {
      continue
    }
    const closeBracket = value.indexOf('](chat:', i + 2)
    if (closeBracket === -1) continue
    const rawTitle = value.slice(i + 2, closeBracket)
    if (!rawTitle.trim() || /[\r\n\]]/.test(rawTitle)) continue
    const idStart = closeBracket + '](chat:'.length
    const closeParen = value.indexOf(')', idStart)
    if (closeParen === -1) continue
    const conversationId = value.slice(idStart, closeParen).trim()
    if (!isValidConversationId(conversationId)) continue
    const end = closeParen + 1
    matches.push({
      start: i,
      end,
      token: value.slice(i, end),
      conversationId,
      title: rawTitle.trim(),
    })
    i = end - 1
  }
  return matches
}

export function parseConversationMentionRef(raw: string): { conversationId: string; title: string } | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('@[')) return null
  const matches = findConversationMentions(trimmed)
  if (matches.length !== 1 || matches[0].start !== 0 || matches[0].end !== trimmed.length) {
    return null
  }
  return {
    conversationId: matches[0].conversationId,
    title: matches[0].title,
  }
}

export function prettifyConversationMentions(value: string): string {
  const matches = findConversationMentions(value)
  if (matches.length === 0) return value
  let out = ''
  let cursor = 0
  for (const m of matches) {
    out += value.slice(cursor, m.start)
    out += `@${m.title}`
    cursor = m.end
  }
  out += value.slice(cursor)
  return out
}

export function normalizeConversationMentionsForMarkdown(content: string): string {
  if (!content || !content.includes('@[')) return content
  const lines = content.split('\n')
  let inFence = false
  let fenceMarker = ''
  const outLines: string[] = []
  for (const line of lines) {
    const trimmed = line.trimStart()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (marker === fenceMarker && trimmed.slice(fenceMatch[1].length).trim() === '') {
        inFence = false
        fenceMarker = ''
      }
      outLines.push(line)
      continue
    }
    if (inFence || !line.includes('@[')) {
      outLines.push(line)
      continue
    }
    const matches = findConversationMentions(line)
    if (matches.length === 0) {
      outLines.push(line)
      continue
    }
    let built = ''
    let cursor = 0
    for (const m of matches) {
      built += line.slice(cursor, m.start)
      built += `\`${m.token}\``
      cursor = m.end
    }
    built += line.slice(cursor)
    outLines.push(built)
  }
  return outLines.join('\n')
}

export function createConversationIconElement(size = 14): SVGSVGElement {
  const svgNs = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(svgNs, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.85')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('class', 'inline-block shrink-0')
  const paths = [
    'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    'M13 8H7',
    'M17 12H7',
  ]
  for (const d of paths) {
    const p = document.createElementNS(svgNs, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}
