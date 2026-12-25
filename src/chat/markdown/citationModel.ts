// Pure Markdown citation types, equality checks, and mdast/remark `[n]` splitter.
// Zero runtime dependencies on tool-call parsers (`segments.ts`), keeping `ChatMarkdown`
// and cross-window consumers (`Lens`) free of tool-segment catalog code.

export interface KbHitView {
  n: number
  citation?: string
  kbId?: string
  docId?: string
  page?: number
  docName: string
  headingPath?: string
  score: number
  text: string
}

export interface WebCitationView {
  /** 卡片目录里的 1-based 编号（对应答案正文里的 `[n]` 角标）。 */
  n: number
  title: string
  url: string
  /** 去掉 `www.` 的域名，作展示与兜底标题。 */
  host: string
  snippet?: string
  publishedDate?: string
}

/** 引用视图的判别联合：知识库命中 vs 联网来源（ChatMarkdown 角标弹窗用）。 */
export type WebCitationRef = WebCitationView & { kind: 'web' }

/** 答案正文 `[n]` 角标可查到的来源：知识库命中（KB）或联网搜索来源（web）。 */
export type CitationView = KbHitView | WebCitationRef
export type CitationKey = number | string

/** URL → 展示域名（去 www.；解析失败原样返回，绝不 throw）。 */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** 判断一条引用视图是不是联网来源（KB 命中没有 url 字段）。 */
export function isWebCitation(view: unknown): view is WebCitationRef {
  return Boolean(view && typeof view === 'object' && 'url' in (view as object))
}

/** Tool progress can replace the container without changing any visible source. */
export function citationMapsEqual(
  left: ReadonlyMap<CitationKey, CitationView> | undefined,
  right: ReadonlyMap<CitationKey, CitationView> | undefined,
): boolean {
  if (left === right) return true
  if ((left?.size ?? 0) !== (right?.size ?? 0)) return false
  for (const [n, a] of left ?? []) {
    const b = right?.get(n)
    if (!b) return false
    if (a === b) continue
    if (isWebCitation(a)) {
      if (
        !isWebCitation(b)
        || a.n !== b.n
        || a.title !== b.title
        || a.url !== b.url
        || a.host !== b.host
        || a.snippet !== b.snippet
        || a.publishedDate !== b.publishedDate
      ) {
        return false
      }
    } else if (
      isWebCitation(b)
      || a.n !== b.n
      || a.docName !== b.docName
      || a.citation !== b.citation
      || a.kbId !== b.kbId
      || a.docId !== b.docId
      || a.page !== b.page
      || a.headingPath !== b.headingPath
      || a.score !== b.score
      || a.text !== b.text
    ) {
      return false
    }
  }
  return true
}

// 极简 mdast 节点视图：只需 type/value/url/children 来切分文本节点。
export interface MdNode {
  type: string
  value?: string
  url?: string
  children?: MdNode[]
}

export function citationKey(marker: string): CitationKey {
  return marker.startsWith('kb:') ? marker : Number(marker)
}

/** 把一个文本节点里的 `[n]`（且 n 是有效引用）切成 text / link 混排。 */
export function splitCitations(value: string, validNs: Set<number>): MdNode[] {
  const out: MdNode[] = []
  let last = 0
  const re = /\[(\d{1,3}|kb:[a-f0-9]{32}-[1-9]\d?)\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(value))) {
    const key = citationKey(m[1])
    if (typeof key === 'number' && !validNs.has(key)) continue
    if (m.index > last) out.push({ type: 'text', value: value.slice(last, m.index) })
    out.push({ type: 'link', url: `#kb-cite-${key}`, children: [{ type: 'text', value: m[0] }] })
    last = m.index + m[0].length
  }
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) })
  return out
}

/** remark 插件：遍历树，把 text 节点里的有效 `[n]` 换成 `#kb-cite-n` 链接。
 *  跳过 link/code，避免嵌套链接或污染代码。 */
export function remarkCitations(validNs: Set<number>) {
  const walk = (node: MdNode) => {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return
    const next: MdNode[] = []
    for (const child of node.children) {
      if (child.type === 'text' && child.value?.includes('[')) {
        next.push(...splitCitations(child.value, validNs))
      } else {
        walk(child)
        next.push(child)
      }
    }
    node.children = next
  }
  return () => (tree: MdNode) => walk(tree)
}
