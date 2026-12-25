import { memo, useLayoutEffect, useSyncExternalStore, type RefObject } from 'react'
import { MessageNavigator } from './ChatMessageNavigator'
import { ChatHeadingOutline } from './markdown/ChatHeadingOutline'
import type { MarkdownHeadingOutlineItem } from './markdown/markdownHeadingOutline'
import type { MessageNavigatorNode } from './messageNavigator'
import type { NavigatorOverlayStore } from './messageNavigatorOverlayStore'

export const ConnectedChatHeadingOutline = memo(function ConnectedChatHeadingOutline({
  store,
  listRootRef,
  conversationId,
  onNavigate,
}: {
  store: NavigatorOverlayStore
  listRootRef: RefObject<HTMLDivElement | null>
  conversationId: string | null | undefined
  onNavigate: (item: MarkdownHeadingOutlineItem) => void
}) {
  const snap = useSyncExternalStore(store.subscribeOutline, store.getOutlineSnapshot)
  useLayoutEffect(() => {
    const el = listRootRef.current
    if (!el) return
    if (snap.hasHeadingNavigator) el.setAttribute('data-has-heading-navigator', 'true')
    else el.removeAttribute('data-has-heading-navigator')
    return () => { el.removeAttribute('data-has-heading-navigator') }
  }, [listRootRef, snap.hasHeadingNavigator])
  if (!snap.activeOutlineOwnerId || snap.activeOutlineItems.length < 2) return null
  return (
    <ChatHeadingOutline
      conversationId={conversationId}
      items={snap.activeOutlineItems}
      activeAnchorId={snap.activeOutlineAnchorId}
      onNavigate={onNavigate}
    />
  )
})

export const ConnectedMessageNavigator = memo(function ConnectedMessageNavigator({
  store,
  nodes,
  onBrowse,
  onNavigate,
}: {
  store: NavigatorOverlayStore
  nodes: MessageNavigatorNode[]
  onBrowse: () => void
  onNavigate: (node: MessageNavigatorNode) => void
}) {
  const snap = useSyncExternalStore(store.subscribeNav, store.getNavSnapshot)
  return (
    <MessageNavigator
      nodes={nodes}
      onBrowse={onBrowse}
      activeNodeId={snap.activeNavigatorNodeId}
      visibleNodeIds={snap.visibleNavigatorNodeIds}
      onNavigate={onNavigate}
    />
  )
})
