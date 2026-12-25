// 知识库引用 `[n]` 的 mdast 切分逻辑 + remark 插件 + 引用索引。
// 纯 Markdown 引用类型与 remark 切分器位于 `./markdown/citationModel`，避免 `ChatMarkdown` 耦合 `segments.ts`。
import type { ToolCallRecord } from './types'
import { knowledgeSearchHits, type KbHitView } from './knowledge/knowledgeBaseHits'
import {
  citationKey,
  citationMapsEqual,
  isWebCitation,
  remarkCitations,
  splitCitations,
  type CitationKey,
  type CitationView,
  type MdNode,
  type WebCitationRef,
} from './markdown/citationModel'
import { webSearchCardView } from './markdown/webSearchCitations'

export {
  citationKey,
  citationMapsEqual,
  remarkCitations,
  splitCitations,
  type CitationKey,
  type CitationView,
  type MdNode,
}

/** 按唯一来源标记索引新片段，历史记录继续使用数字。 */
export function buildCitationMap(toolCalls: ToolCallRecord[]): Map<CitationKey, CitationView> {
  const map = new Map<CitationKey, CitationView>()
  const knowledgeHits = new Map<string, KbHitView>()
  for (const toolCall of toolCalls) {
    for (const hit of knowledgeSearchHits(toolCall) ?? []) {
      if (hit.citation) knowledgeHits.set(hit.citation, hit)
      else map.set(hit.n, hit)
    }
  }
  for (const toolCall of toolCalls) {
    const view = webSearchCardView(toolCall)
    if (!view) continue
    for (const citation of view.citations) {
      const existing = map.get(citation.n)
      if (!existing || isWebCitation(existing)) {
        const webRef: WebCitationRef = { kind: 'web', ...citation }
        map.set(citation.n, webRef)
      }
    }
  }
  let ordinal = 0
  for (const key of map.keys()) {
    if (typeof key === 'number') ordinal = Math.max(ordinal, key)
  }
  for (const [key, hit] of knowledgeHits) {
    map.set(key, { ...hit, n: ++ordinal })
  }
  return map
}
