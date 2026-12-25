import { useSyncExternalStore } from 'react'
import {
  environmentReadScope,
  environmentView,
  subscribeEnvironmentView,
  subscribeReadScope,
} from '../../api/environmentView'
import { createFileIconElement } from '../../components/fileIconVisual'

export type ComposerPluginKind = 'plugin' | 'mcp'
export type ComposerPluginStatus = 'connected' | 'needs_auth' | 'disabled'
export type ComposerPluginSettingsTarget = 'plugins' | 'mcp' | 'cli'

export interface ComposerPluginItem {
  id: string
  name: string
  slug?: string | null
  kind: ComposerPluginKind
  status: ComposerPluginStatus
  description?: string | null
  iconUrl?: string | null
  iconDarkUrl?: string | null
  mentionUri?: string | null
  settingsTarget: ComposerPluginSettingsTarget
  settingsPluginId?: string | null
  runtimeRefId?: string | null
}

export const EMPTY_PLUGIN_ITEMS: readonly ComposerPluginItem[] = []
const MAX_PLUGIN_SCOPES = 48
export const pluginStoreByScope = new Map<string, readonly ComposerPluginItem[]>()
export const pluginFetchedAtByScope = new Map<string, number>()
export const pluginInflightByScope = new Map<string, Promise<void>>()
let activeScopeKey = 'builtin'
const listeners = new Set<() => void>()

export function getActiveComposerPluginScopeKey(): string {
  return activeScopeKey
}

export function setActiveComposerPluginScopeKey(scopeKey: string): void {
  activeScopeKey = scopeKey
}

export function emitComposerPluginChange(): void {
  for (const listener of listeners) listener()
}

export function subscribeComposerPlugins(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function composerPluginDeviceScopePrefix(): string {
  const session = environmentReadScope()
  const view = environmentView()
  if (session > 0) return `s:${session}|`
  if (!view.primaryLocal || view.environmentId) return `e:${view.environmentId || 'remote'}|r:${view.revision}|`
  return ''
}

export function setScopedComposerPlugins(scopeKey: string, items: readonly ComposerPluginItem[]) {
  pluginStoreByScope.delete(scopeKey)
  pluginStoreByScope.set(scopeKey, items)
  pluginFetchedAtByScope.set(scopeKey, Date.now())
  if (pluginStoreByScope.size > MAX_PLUGIN_SCOPES) {
    const oldest = pluginStoreByScope.keys().next().value
    if (oldest !== undefined) {
      pluginStoreByScope.delete(oldest)
      pluginFetchedAtByScope.delete(oldest)
    }
  }
}

export function composerPluginScopeKey(
  usesExternalRuntime: boolean,
  externalAgentName?: string | null,
  _conversationId?: string | null,
  projectId?: string | null,
): string {
  const prefix = composerPluginDeviceScopePrefix()
  if (!usesExternalRuntime || !externalAgentName) return `${prefix}builtin`
  return `${prefix}cli:${externalAgentName}:${projectId ?? ''}`
}

export function setComposerPluginsLocal(
  items: readonly ComposerPluginItem[],
  scopeKey = 'builtin',
) {
  setScopedComposerPlugins(scopeKey, items)
  activeScopeKey = scopeKey
  emitComposerPluginChange()
}

export function clearComposerPluginsLocal() {
  pluginStoreByScope.clear()
  pluginFetchedAtByScope.clear()
  pluginInflightByScope.clear()
  activeScopeKey = 'builtin'
  emitComposerPluginChange()
}

export function composerPluginScopeMatchesPrefix(scopeKey: string, prefix = composerPluginDeviceScopePrefix()): boolean {
  if (prefix) return scopeKey.startsWith(prefix)
  return !scopeKey.startsWith('s:') && !scopeKey.startsWith('e:')
}

function subscribeComposerPluginsSnapshot(listener: () => void): () => void {
  const unsubPlugins = subscribeComposerPlugins(listener)
  const unsubScope = subscribeReadScope(listener)
  const unsubView = subscribeEnvironmentView(listener)
  return () => {
    unsubPlugins()
    unsubScope()
    unsubView()
  }
}

export function getComposerPluginsSnapshot(): readonly ComposerPluginItem[] {
  const prefix = composerPluginDeviceScopePrefix()
  if (composerPluginScopeMatchesPrefix(activeScopeKey, prefix)) {
    return pluginStoreByScope.get(activeScopeKey) ?? EMPTY_PLUGIN_ITEMS
  }
  return pluginStoreByScope.get(`${prefix}builtin`) ?? EMPTY_PLUGIN_ITEMS
}

/**
 * Pure read-only subscription to the currently active composer plugin snapshot.
 * Enforces current device/session scope prefix isolation, triggers zero IPC calls,
 * and avoids pulling `src/chat/api.ts` into Markdown/Lens bundles.
 */
export function useComposerPluginsSnapshot(): readonly ComposerPluginItem[] {
  return useSyncExternalStore(
    subscribeComposerPluginsSnapshot,
    getComposerPluginsSnapshot,
    getComposerPluginsSnapshot,
  )
}

function isBoundaryBefore(value: string, start: number): boolean {
  return start === 0 || /[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。！？；：（）【】,.!?;:()[\]]/u.test(value[start - 1])
}

export function formatComposerPluginMention(name: string): string {
  const trimmed = name.trim()
  if (!/[\s`/]/u.test(trimmed)) return `@${trimmed}`
  const longestRun = (trimmed.match(/`+/g) ?? []).reduce((len, run) => Math.max(len, run.length), 0)
  const fence = '`'.repeat(longestRun + 1)
  return `@${fence}${trimmed}${fence}`
}

export interface PluginMentionMatch {
  start: number
  end: number
  token: string
  plugin: ComposerPluginItem
}

export function findPluginMentions(
  value: string,
  plugins: readonly ComposerPluginItem[],
): PluginMentionMatch[] {
  if (!value.includes('@') || plugins.length === 0) return []
  const candidates: Array<{ key: string; plugin: ComposerPluginItem }> = []
  for (const plugin of plugins) {
    const nameKey = plugin.name.trim().toLowerCase()
    if (nameKey) candidates.push({ key: nameKey, plugin })
    const slugKey = plugin.slug?.trim().toLowerCase()
    if (slugKey && slugKey !== nameKey) candidates.push({ key: slugKey, plugin })
  }
  candidates.sort((a, b) => b.key.length - a.key.length)

  const matches: PluginMentionMatch[] = []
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
    if (codeFence || value[i] !== '@' || !isBoundaryBefore(value, i)) continue

    if (value[i + 1] === '`') {
      let fEnd = i + 2
      while (value[fEnd] === '`') fEnd++
      const fence = value.slice(i + 1, fEnd)
      const closeIdx = value.indexOf(fence, fEnd)
      if (closeIdx !== -1) {
        const inner = value.slice(fEnd, closeIdx).trim().toLowerCase()
        const hit = candidates.find((c) => c.key === inner)
        if (hit) {
          const end = closeIdx + fence.length
          matches.push({ start: i, end, token: value.slice(i, end), plugin: hit.plugin })
          i = end - 1
          continue
        }
      }
      continue
    }

    const restLower = value.slice(i + 1).toLowerCase()
    for (const candidate of candidates) {
      if (!restLower.startsWith(candidate.key)) continue
      const end = i + 1 + candidate.key.length
      const nextChar = value[end]
      if (nextChar && /[a-zA-Z0-9_@.-]/.test(nextChar)) continue
      matches.push({
        start: i,
        end,
        token: value.slice(i, end),
        plugin: candidate.plugin,
      })
      i = end - 1
      break
    }
  }
  return matches
}

export function resolvePluginByRef(
  plugins: readonly ComposerPluginItem[],
  rawRef: string,
): ComposerPluginItem | undefined {
  const clean = rawRef.trim().replace(/^@+/, '').replace(/^`+|`+$/g, '').trim().toLowerCase()
  if (!clean) return undefined
  return plugins.find(
    (p) => p.name.trim().toLowerCase() === clean || p.slug?.trim().toLowerCase() === clean,
  )
}

export function normalizePluginMentionsForMarkdown(
  content: string,
  plugins: readonly ComposerPluginItem[],
): string {
  if (plugins.length === 0 || !content || !content.includes('@')) return content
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
    if (inFence || !line.includes('@')) {
      outLines.push(line)
      continue
    }
    const matches = findPluginMentions(line, plugins)
    if (matches.length === 0) {
      outLines.push(line)
      continue
    }
    let built = ''
    let cursor = 0
    for (const m of matches) {
      built += line.slice(cursor, m.start)
      built += `\`@${m.plugin.name}\``
      cursor = m.end
    }
    built += line.slice(cursor)
    outLines.push(built)
  }
  return outLines.join('\n')
}

function createFallbackPluginSvg(kind: ComposerPluginKind, size: number): SVGSVGElement {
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
  if (kind === 'mcp') {
    for (const d of ['M9 3 V7', 'M15 3 V7', 'M7 7 H17 V11 A5 5 0 0 1 7 11 Z', 'M12 16 V21']) {
      const p = document.createElementNS(svgNs, 'path')
      p.setAttribute('d', d)
      svg.append(p)
    }
  } else {
    for (const d of ['M6 8.5 V6.5 A1 1 0 0 1 7 5.5 H9 A1 1 0 0 1 10 6.5 V8.5', 'M14 8.5 V6.5 A1 1 0 0 1 15 5.5 H17 A1 1 0 0 1 18 6.5 V8.5']) {
      const p = document.createElementNS(svgNs, 'path')
      p.setAttribute('d', d)
      svg.append(p)
    }
    const rect = document.createElementNS(svgNs, 'rect')
    rect.setAttribute('x', '3.5')
    rect.setAttribute('y', '8.5')
    rect.setAttribute('width', '17')
    rect.setAttribute('height', '10')
    rect.setAttribute('rx', '1.75')
    svg.append(rect)
  }
  return svg
}

export function createPluginIconElement(
  plugin: Pick<ComposerPluginItem, 'kind' | 'iconUrl'> & { name?: string | null; slug?: string | null } | undefined,
  size = 15,
): HTMLElement | SVGSVGElement {
  const kind = plugin?.kind ?? 'plugin'
  const iconUrl = plugin?.iconUrl?.trim()
  const key = `${plugin?.name ?? ''} ${plugin?.slug ?? ''}`.toLowerCase()

  const fallback = (): SVGSVGElement => {
    if (/\btypescript[-_ ]lsp\b/.test(key)) return createFileIconElement('index.ts', false, size)
    if (/\brust[-_ ]analyzer\b/.test(key)) return createFileIconElement('lib.rs', false, size)
    if (/\bpython[-_ ]lsp\b|\bpyright\b/.test(key)) return createFileIconElement('main.py', false, size)
    if (/\bpdf\b/.test(key)) return createFileIconElement('doc.pdf', false, size)
    if (/\bspreadsheets?\b|\bexcel\b|\bxlsx\b/.test(key)) return createFileIconElement('sheet.xlsx', false, size)
    if (/\bpresentations?\b|\bslides?\b|\bpptx\b/.test(key)) return createFileIconElement('deck.pptx', false, size)
    if (/\bdocuments?\b|\bofficecli\b|\bdocx\b/.test(key)) return createFileIconElement('doc.docx', false, size)
    if (/\bcua[-_ ]?driver\b|\bcomputer[-_ ]?use\b|\bcomputer[-_ ]?history\b/.test(key)) {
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
      const rect = document.createElementNS(svgNs, 'rect')
      rect.setAttribute('x', '2.5')
      rect.setAttribute('y', '3.5')
      rect.setAttribute('width', '19')
      rect.setAttribute('height', '13')
      rect.setAttribute('rx', '2')
      svg.append(rect)
      for (const d of ['M8 20.5h8', 'M12 16.5v4']) {
        const p = document.createElementNS(svgNs, 'path')
        p.setAttribute('d', d)
        svg.append(p)
      }
      return svg
    }
    return createFallbackPluginSvg(kind, size)
  }

  const searchAsset = /\bexa\b/.test(key)
    ? '/search-icons/exa.png'
    : /\btavily\b/.test(key)
      ? '/search-icons/tavily.png'
      : /\btinyfish\b/.test(key)
        ? '/search-icons/tinyfish.png'
        : null
  const resolvedSrc = iconUrl || searchAsset
  if (!resolvedSrc) return fallback()

  const wrap = document.createElement('span')
  wrap.className = 'inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[4px]'
  wrap.style.width = `${size}px`
  wrap.style.height = `${size}px`
  const img = document.createElement('img')
  img.src = resolvedSrc
  img.alt = ''
  img.draggable = false
  img.referrerPolicy = 'no-referrer'
  img.className = 'h-full w-full object-contain'
  img.onerror = () => {
    wrap.replaceChildren(fallback())
  }
  wrap.append(img)
  return wrap
}
