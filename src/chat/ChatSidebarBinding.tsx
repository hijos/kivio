import { memo, useLayoutEffect, type ContextType, type ReactNode } from 'react'
import { ConnectedChatSidebarPane } from './ChatSidebarPane'
import { ChatDockTabContext } from './dock/dockPreview'
import type { SidebarProjectionStore } from './sidebarProjectionStore'

export interface WindowPanels {
  sidebar: ReactNode
  drawerOpen: boolean
}

export interface ChatSidebarBindingProps {
  setPanels: (panels: WindowPanels) => void
  hidden: boolean
  drawerOpen: boolean
  showTab: ContextType<typeof ChatDockTabContext>
  store: SidebarProjectionStore
}

/**
 * 将编辑器作用域的侧栏子树挂载至顶层窗口外壳：
 * 仅在 `hidden` / `drawerOpen` / `showTab` / `store` 变化时投递一次宿主槽位，
 * 会话切换与流式状态更新由 `ConnectedChatSidebarPane` 在侧栏内部局部订阅消化。
 */
export const ChatSidebarBinding = memo(function ChatSidebarBinding({
  setPanels,
  hidden,
  drawerOpen,
  showTab,
  store,
}: ChatSidebarBindingProps) {
  useLayoutEffect(() => {
    setPanels({
      drawerOpen,
      sidebar: hidden ? null : (
        <ChatDockTabContext.Provider value={showTab}>
          <ConnectedChatSidebarPane store={store} />
        </ChatDockTabContext.Provider>
      ),
    })
  }, [drawerOpen, hidden, setPanels, showTab, store])
  return null
})
