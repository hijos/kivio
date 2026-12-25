import type { ChatSidebarPaneProps } from './ChatSidebarPane'

export function shallowEqualRecord<T extends object>(prev: T, next: T): boolean {
  if (Object.is(prev, next)) return true
  const prevKeys = Object.keys(prev) as Array<keyof T>
  const nextKeys = Object.keys(next) as Array<keyof T>
  if (prevKeys.length !== nextKeys.length) return false
  for (let i = 0; i < prevKeys.length; i += 1) {
    const key = prevKeys[i]
    if (!Object.prototype.hasOwnProperty.call(next, key) || !Object.is(prev[key], next[key])) {
      return false
    }
  }
  return true
}

export interface SidebarProjectionStore {
  getSnapshot: () => ChatSidebarPaneProps
  setSnapshot: (next: ChatSidebarPaneProps) => void
  subscribe: (listener: () => void) => () => void
}

/**
 * 编辑器作用域的侧栏投影 Store：
 * 让 `ChatSidebarBinding` 只需把侧栏子树挂载到 `ChatWindowHost` 一次，
 * 会话切换、流式运行标记、审批等待与乐观列表更新均在侧栏子树内通过 `useSyncExternalStore` 局部消化，
 * 不再触发 `setPanels` 反向驱动顶层窗口外壳二次同步重渲。
 */
export function createSidebarProjectionStore(initial: ChatSidebarPaneProps): SidebarProjectionStore {
  let snapshot = initial
  const listeners = new Set<() => void>()

  return {
    getSnapshot: () => snapshot,
    setSnapshot: (next) => {
      if (shallowEqualRecord(snapshot, next)) return
      snapshot = next
      for (const listener of listeners) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
