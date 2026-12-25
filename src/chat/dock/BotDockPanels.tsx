import type { Lang } from '../../components/i18n'
import { BotChatsPanel } from '../bots/BotChatsPanel'
import { BotItemsPanel } from '../bots/BotItemsPanel'
import { BotPagesPanel } from '../bots/BotPagesPanel'
import { BotSettingsPanel } from '../bots/BotSettingsPanel'
import { BotSoulMemoryPanel } from '../bots/BotSoulMemoryPanel'
import type { DockTab } from './RightDock'

export interface BotDockPanelsProps {
  botId: string
  open: boolean
  shown: DockTab | null
  lang: Lang
  conversationId: string | null
  onOpenConversation?: (id: string) => void
  onSendPrompt?: (prompt: string) => void
  onChooseEntry: (tab: DockTab) => void
  onBotUpdated?: (botId: string) => void
  onBotDeleted?: (botId: string) => void
}

export function BotDockPanels({
  botId,
  open,
  shown,
  lang,
  conversationId,
  onOpenConversation,
  onSendPrompt,
  onChooseEntry,
  onBotUpdated,
  onBotDeleted,
}: BotDockPanelsProps) {
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col" hidden={shown !== 'bot_items'}>
        <BotItemsPanel
          key={botId}
          botId={botId}
          active={open && shown === 'bot_items'}
          lang={lang}
          onOpenConversation={onOpenConversation}
          onOpenSettings={() => onChooseEntry('bot_settings')}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col" hidden={shown !== 'bot_pages'}>
        <BotPagesPanel
          key={botId}
          botId={botId}
          active={open && shown === 'bot_pages'}
          lang={lang}
          onSendPrompt={onSendPrompt}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col" hidden={shown !== 'bot_memory'}>
        <BotSoulMemoryPanel
          botId={botId}
          active={open && shown === 'bot_memory'}
          lang={lang}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col" hidden={shown !== 'bot_chats'}>
        <BotChatsPanel
          key={botId}
          botId={botId}
          active={open && shown === 'bot_chats'}
          currentConversationId={conversationId}
          lang={lang}
          onOpenConversation={onOpenConversation}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col" hidden={shown !== 'bot_settings'}>
        <BotSettingsPanel
          key={botId}
          botId={botId}
          active={open && shown === 'bot_settings'}
          lang={lang}
          onBack={() => onChooseEntry('bot_items')}
          onBotUpdated={onBotUpdated}
          onBotDeleted={onBotDeleted}
        />
      </div>
    </>
  )
}
