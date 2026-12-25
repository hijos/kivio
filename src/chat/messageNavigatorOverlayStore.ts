import type { MarkdownOutlineSourceUpdate } from './ChatMarkdown'
import type { MarkdownHeadingOutlineItem } from './markdown/markdownHeadingOutline'

type OutlineSourceRecord = {
  ownerMessageId: string
  sourceId: string
  items: MarkdownHeadingOutlineItem[]
}

function sameOutlineItems(
  a: readonly MarkdownHeadingOutlineItem[],
  b: readonly MarkdownHeadingOutlineItem[],
): boolean {
  return a.length === b.length && a.every((item, index) => {
    const other = b[index]
    return item.anchorId === other.anchorId && item.title === other.title && item.depth === other.depth
  })
}

const EMPTY_NAVIGATOR_NODE_IDS: string[] = []
const EMPTY_OUTLINE_ITEMS: MarkdownHeadingOutlineItem[] = []

export type NavigatorNavSnapshot = {
  activeNavigatorNodeId: string | null
  visibleNavigatorNodeIds: string[]
}

export type NavigatorOutlineSnapshot = {
  activeOutlineOwnerId: string | null
  activeOutlineAnchorId: string | null
  activeOutlineItems: MarkdownHeadingOutlineItem[]
  hasHeadingNavigator: boolean
}

export function createNavigatorOverlayStore() {
  const navListeners = new Set<() => void>()
  const outlineListeners = new Set<() => void>()
  const outlineSources = new Map<string, OutlineSourceRecord>()
  let outlineItemsByOwner = new Map<string, MarkdownHeadingOutlineItem[]>()
  let byAnchor = new Map<string, MarkdownHeadingOutlineItem>()
  let lastBySource = new Map<string, MarkdownHeadingOutlineItem>()
  let multiHeadingOwnerCount = 0
  let navSnapshot: NavigatorNavSnapshot = {
    activeNavigatorNodeId: null,
    visibleNavigatorNodeIds: EMPTY_NAVIGATOR_NODE_IDS,
  }
  let outlineSnapshot: NavigatorOutlineSnapshot = {
    activeOutlineOwnerId: null,
    activeOutlineAnchorId: null,
    activeOutlineItems: EMPTY_OUTLINE_ITEMS,
    hasHeadingNavigator: false,
  }

  const emitNav = () => {
    for (const listener of navListeners) listener()
  }

  const emitOutline = () => {
    for (const listener of outlineListeners) listener()
  }

  const recomputeActiveOutline = (
    ownerId: string | null,
    anchorId: string | null,
    forceEmit = false,
  ) => {
    const items = ownerId ? (outlineItemsByOwner.get(ownerId) ?? EMPTY_OUTLINE_ITEMS) : EMPTY_OUTLINE_ITEMS
    const hasHeading = Boolean(ownerId && items.length >= 2)
    if (
      !forceEmit
      && outlineSnapshot.activeOutlineOwnerId === ownerId
      && outlineSnapshot.activeOutlineAnchorId === anchorId
      && outlineSnapshot.activeOutlineItems === items
      && outlineSnapshot.hasHeadingNavigator === hasHeading
    ) {
      return
    }
    outlineSnapshot = {
      activeOutlineOwnerId: ownerId,
      activeOutlineAnchorId: anchorId,
      activeOutlineItems: items,
      hasHeadingNavigator: hasHeading,
    }
    emitOutline()
  }

  const rebuildOutlineIndex = () => {
    const nextByOwner = new Map<string, MarkdownHeadingOutlineItem[]>()
    for (const source of outlineSources.values()) {
      const current = nextByOwner.get(source.ownerMessageId)
      if (current) current.push(...source.items)
      else nextByOwner.set(source.ownerMessageId, [...source.items])
    }
    const nextByAnchor = new Map<string, MarkdownHeadingOutlineItem>()
    const nextLastBySource = new Map<string, MarkdownHeadingOutlineItem>()
    let nextMultiCount = 0
    for (const items of nextByOwner.values()) {
      if (items.length >= 2) nextMultiCount++
      for (const item of items) {
        nextByAnchor.set(item.anchorId, item)
        nextLastBySource.set(encodeURIComponent(item.sourceId), item)
      }
    }
    outlineItemsByOwner = nextByOwner
    byAnchor = nextByAnchor
    lastBySource = nextLastBySource
    multiHeadingOwnerCount = nextMultiCount
    if (outlineSnapshot.activeOutlineOwnerId !== null) {
      recomputeActiveOutline(outlineSnapshot.activeOutlineOwnerId, outlineSnapshot.activeOutlineAnchorId)
    }
  }

  return {
    subscribeNav(listener: () => void) {
      navListeners.add(listener)
      return () => { navListeners.delete(listener) }
    },
    subscribeOutline(listener: () => void) {
      outlineListeners.add(listener)
      return () => { outlineListeners.delete(listener) }
    },
    getNavSnapshot: () => navSnapshot,
    getOutlineSnapshot: () => outlineSnapshot,
    hasOutlineSources: () => outlineSources.size > 0,
    hasMultiHeadingOwners: () => multiHeadingOwnerCount > 0,
    getOutlineItemsForOwner: (ownerId: string) => outlineItemsByOwner.get(ownerId) ?? EMPTY_OUTLINE_ITEMS,
    getHeadingByAnchor: (id: string) => byAnchor.get(id),
    getLastHeadingByEncodedSource: (encoded: string) => lastBySource.get(encoded),
    getActiveOutlineOwnerId: () => outlineSnapshot.activeOutlineOwnerId,
    setActiveNavigatorNode(nodeId: string | null) {
      if (navSnapshot.activeNavigatorNodeId === nodeId) return
      navSnapshot = { ...navSnapshot, activeNavigatorNodeId: nodeId }
      emitNav()
    },
    setVisibleNavigatorNodes(nodeIds: string[]) {
      const prev = navSnapshot.visibleNavigatorNodeIds
      if (prev.length === nodeIds.length && prev.every((id, index) => id === nodeIds[index])) return
      navSnapshot = { ...navSnapshot, visibleNavigatorNodeIds: nodeIds.length === 0 ? EMPTY_NAVIGATOR_NODE_IDS : nodeIds }
      emitNav()
    },
    setActiveOutline(ownerId: string | null, anchorId: string | null) {
      recomputeActiveOutline(ownerId, anchorId)
    },
    setActiveOutlineAnchor(anchorId: string | null) {
      recomputeActiveOutline(outlineSnapshot.activeOutlineOwnerId, anchorId)
    },
    updateOutlineSource(update: MarkdownOutlineSourceUpdate): boolean {
      const existing = outlineSources.get(update.sourceId)
      if (update.items == null) {
        if (!existing) return false
        outlineSources.delete(update.sourceId)
        rebuildOutlineIndex()
        return false
      }
      if (
        existing
        && existing.ownerMessageId === update.ownerMessageId
        && sameOutlineItems(existing.items, update.items)
      ) {
        return false
      }
      outlineSources.set(update.sourceId, {
        ownerMessageId: update.ownerMessageId,
        sourceId: update.sourceId,
        items: update.items,
      })
      rebuildOutlineIndex()
      return multiHeadingOwnerCount > 0
    },
  }
}

export type NavigatorOverlayStore = ReturnType<typeof createNavigatorOverlayStore>
