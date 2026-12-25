import { memo, Profiler, useSyncExternalStore, type ProfilerOnRenderCallback } from 'react'
import { LangContext } from '../components/i18n'
import { useConversationTransition } from './conversationTransitionStore'
import { Sidebar, type SidebarProps } from './Sidebar'
import type { SidebarProjectionStore } from './sidebarProjectionStore'

export interface ChatSidebarPaneProps extends SidebarProps {
  onRender: ProfilerOnRenderCallback
}

/**
 * 侧栏的 React 子树边界。
 *
 * Chat 仍负责协调路由和会话，但侧栏自己的状态/数据更新不应该把聊天主区
 * 一起带进协调。memo 让侧栏只在真正的侧栏输入变化时重渲染，Profiler 也
 * 留在这个边界内，便于分别观察侧栏和主区的成本。
 */
export const ChatSidebarPane = memo(function ChatSidebarPane({ onRender, ...props }: ChatSidebarPaneProps) {
  const transition = useConversationTransition()
  return (
    <Profiler id="Sidebar" onRender={onRender}>
      <Sidebar
        {...props}
        transitionConversationId={transition.targetConversationId ?? undefined}
      />
    </Profiler>
  )
})

export const ConnectedChatSidebarPane = memo(function ConnectedChatSidebarPane({
  store,
}: {
  store: SidebarProjectionStore
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return (
    <LangContext.Provider value={snapshot.lang}>
      <ChatSidebarPane {...snapshot} />
    </LangContext.Provider>
  )
})
