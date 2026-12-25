import {
  botDirectMessageRef,
  isRetiredBotRelay,
  parseBotDirectPromptHeader,
  parseBotSystemTurnMessage,
  parseBotWorkRequestId,
} from '../api/botContracts'
import { artifactId } from './artifactPresentation'
import { kivioMcpInvocation } from './centers/kivioMcpTool'
import { directMessageReceipt, type BotWorkReplyReceiptData } from './centers/mcpActionReceipts'
import { messageBodyText } from './messageBody'
import type { CachedSettledTimelineProjection } from './messageTimelineModel'
import { isNativeTaskToolCall, isSubagentTimelineSegment, toolRecordId } from './segments'
import type { ChatMessage, ChatToolArtifact } from './types'

export type CachedBaseMessageProjection = {
  botId: string | null
  historyArtifacts: readonly ChatToolArtifact[]
  messages: ChatMessage[]
  messageIndexById: Map<string, number>
  historyAssistantIds: string[]
  historyGroupIds: string[]
  hasSubagentWorkInHistory: boolean
  botDirectReceiptOwners: Map<string, { messageId: string; toolId: string }>
  botDirectReplyTargets: Map<string, { peerBotId?: string; peerName?: string }>
  botWorkRequestTargets: Map<string, { sourceConversationId?: string; senderName: string; subject?: string; body?: string; createdAt?: number }>
  conversationArtifactsById: Map<string, ChatToolArtifact>
  settledAutoWorkReplies: Map<string, BotWorkReplyReceiptData>
  liveAutoWorkReplies: Map<string, BotWorkReplyReceiptData>
  settledTimeline?: CachedSettledTimelineProjection
}

type SingleMessageBaseFacts = {
  hasSubagentTimeline: boolean
  hasSubagentWork: boolean
  isSubagentResult: boolean
  isIrc: boolean
  retiredInBotChat: boolean
  retiredOutsideBotChat: boolean
  incomingDirect: { messageId: string; senderBotId?: string; senderName?: string } | null
  workRequest: {
    reqId: string
    alsoMessageId: boolean
    target: { sourceConversationId?: string; senderName: string; subject?: string; body?: string; createdAt?: number }
    isQuestion: boolean
    sourceConversationId?: string
    senderName: string
    subject?: string
  } | null
  hasExplicitBotReply: boolean
  hasCompletedNonEmptyAnswer: boolean
  completedAnswerText?: string
  directReceipts: Array<{ id: string; recipientBotId?: string; peerName?: string; silent: boolean; toolId: string }>
  artifacts: Array<[string, ChatToolArtifact]>
}

const singleMessageBaseFactsCache = new WeakMap<ChatMessage, SingleMessageBaseFacts>()
const baseMessageProjectionCache = new WeakMap<readonly ChatMessage[], CachedBaseMessageProjection>()

function getSingleMessageBaseFacts(message: ChatMessage): SingleMessageBaseFacts {
  const cached = singleMessageBaseFactsCache.get(message)
  if (cached) return cached
  const hasSubagentTimeline = Boolean(message.segments?.some(isSubagentTimelineSegment))
  const isSubagentResult = message.role === 'assistant' && message.id.startsWith('subagent-result-')
  const toolCalls = message.tool_calls ?? message.toolCalls ?? []
  const hasSubagentWork = hasSubagentTimeline
    || (message.role === 'assistant' && (isSubagentResult || toolCalls.some(isNativeTaskToolCall)))
  const isIrc = Boolean(message.irc_message ?? message.ircMessage)

  let retiredInBotChat = false
  let retiredOutsideBotChat = false
  let incomingDirect: SingleMessageBaseFacts['incomingDirect'] = null
  let workRequest: SingleMessageBaseFacts['workRequest'] = null
  let hasExplicitBotReply = false
  let hasCompletedNonEmptyAnswer = false
  let completedAnswerText: string | undefined

  if (message.role === 'user') {
    retiredInBotChat = isRetiredBotRelay(message.content, true)
    retiredOutsideBotChat = isRetiredBotRelay(message.content, false)
    const incoming = botDirectMessageRef(message.botDirectMessage ?? message.bot_direct_message)
    if (incoming) {
      const header = parseBotDirectPromptHeader(message.content)
      incomingDirect = {
        messageId: incoming.messageId,
        senderBotId: incoming.senderBotId,
        senderName: header?.senderName,
      }
    }
    const systemTurn = parseBotSystemTurnMessage(message.content)
    if (systemTurn?.kind === 'work_request') {
      const reqId = parseBotWorkRequestId(message.content)
        ?? ((message.id.startsWith('msg_peer_') || message.id.startsWith('msg_ord_')) ? message.id : undefined)
      if (reqId) {
        workRequest = {
          reqId,
          alsoMessageId: message.id !== reqId && (message.id.startsWith('msg_peer_') || message.id.startsWith('msg_ord_')),
          target: {
            ...(systemTurn.sourceConversationId ? { sourceConversationId: systemTurn.sourceConversationId } : {}),
            senderName: systemTurn.senderName,
            ...(systemTurn.subject ? { subject: systemTurn.subject } : {}),
            ...(systemTurn.body ? { body: systemTurn.body } : {}),
            ...(message.timestamp ? { createdAt: message.timestamp } : {}),
          },
          isQuestion: systemTurn.purpose === 'question',
          sourceConversationId: systemTurn.sourceConversationId,
          senderName: systemTurn.senderName,
          ...(systemTurn.subject ? { subject: systemTurn.subject } : {}),
        }
      }
    }
  } else if (message.role === 'assistant') {
    for (const tool of toolCalls) {
      const call = kivioMcpInvocation(tool)
      if (call?.name === 'bot_send' && call.args.action === 'reply') {
        hasExplicitBotReply = true
        break
      }
    }
    const outcome = message.stream_outcome ?? message.streamOutcome
    if (!outcome || outcome === 'completed') {
      const text = messageBodyText(message).trim()
      hasCompletedNonEmptyAnswer = text.length > 0 && text !== 'NO_REPLY'
      if (hasCompletedNonEmptyAnswer) completedAnswerText = text
    }
  }

  const directReceipts: SingleMessageBaseFacts['directReceipts'] = []
  const artifacts: Array<[string, ChatToolArtifact]> = []
  for (const tool of toolCalls) {
    const receipt = directMessageReceipt(tool)
    if (receipt) {
      directReceipts.push({
        id: receipt.reference.messageId,
        recipientBotId: receipt.reference.recipientBotId,
        peerName: receipt.peerName,
        silent: Boolean(receipt.silent),
        toolId: toolRecordId(tool),
      })
    }
    for (const artifact of tool.artifacts ?? []) {
      const id = artifactId(artifact)
      if (id) artifacts.push([id, artifact])
    }
  }
  for (const artifact of message.artifacts ?? []) {
    const id = artifactId(artifact)
    if (id) artifacts.push([id, artifact])
  }

  const computed: SingleMessageBaseFacts = {
    hasSubagentTimeline,
    hasSubagentWork,
    isSubagentResult,
    isIrc,
    retiredInBotChat,
    retiredOutsideBotChat,
    incomingDirect,
    workRequest,
    hasExplicitBotReply,
    hasCompletedNonEmptyAnswer,
    ...(completedAnswerText ? { completedAnswerText } : {}),
    directReceipts,
    artifacts,
  }
  singleMessageBaseFactsCache.set(message, computed)
  return computed
}

/**
 * 基于 `WeakMap` 缓存的消息基础事实与 Bot 私聊/移交回执、产物索引投影器：
 * 与虚拟滚动测量和 DOM 生命周期正交，仅在 `storedMessages` / `botId` / `historyArtifacts` 变更时计算一次。
 */
export function projectBaseMessages(
  storedMessages: readonly ChatMessage[],
  botId: string | null | undefined,
  historyArtifacts: readonly ChatToolArtifact[],
): CachedBaseMessageProjection {
  const normalizedBotId = botId ?? null
  const cached = baseMessageProjectionCache.get(storedMessages)
  if (cached && cached.botId === normalizedBotId && cached.historyArtifacts === historyArtifacts) {
    return cached
  }
  const inBotChat = Boolean(normalizedBotId)
  const seenIncomingDirectIds = new Set<string>()
  let hasSubagentWorkInHistory = false
  const visibleMessages: ChatMessage[] = []
  const visibleFacts: SingleMessageBaseFacts[] = []
  for (const message of storedMessages) {
    const facts = getSingleMessageBaseFacts(message)
    if (!hasSubagentWorkInHistory && facts.hasSubagentWork) {
      hasSubagentWorkInHistory = true
    }
    if (facts.isSubagentResult) continue
    if (message.role === 'user') {
      if (inBotChat ? facts.retiredInBotChat : facts.retiredOutsideBotChat) continue
      const directId = facts.incomingDirect?.messageId
      if (directId) {
        if (seenIncomingDirectIds.has(directId)) continue
        seenIncomingDirectIds.add(directId)
      }
    }
    if (facts.isIrc && !facts.hasSubagentTimeline) continue
    visibleMessages.push(message)
    visibleFacts.push(facts)
  }

  const messageIndexById = new Map<string, number>()
  const historyAssistantIds: string[] = []
  const historyGroupIds: string[] = []
  const seenHistoryGroupIds = new Set<string>()
  const owners = new Map<string, { messageId: string; toolId: string }>()
  const replyTargets = new Map<string, { peerBotId?: string; peerName?: string }>()
  const workTargets = new Map<string, { sourceConversationId?: string; senderName: string; subject?: string; body?: string; createdAt?: number }>()
  const artifacts = new Map(historyArtifacts.map((artifact) => [artifactId(artifact), artifact]))

  const settledAutoWorkReplies = new Map<string, BotWorkReplyReceiptData>()
  const liveAutoWorkReplies = new Map<string, BotWorkReplyReceiptData>()
  let activeQuestion: { requestId: string; sourceConversationId?: string; senderName: string; subject?: string } | null = null
  let hasExplicitReply = false
  let lastCompletedAnswerId: string | null = null
  let lastCompletedAnswerText: string | undefined
  let lastCompletedAnswerTimestamp: number | undefined
  const flushQuestion = (includeSettledTail: boolean) => {
    if (activeQuestion && !hasExplicitReply && lastCompletedAnswerId) {
      const receipt: BotWorkReplyReceiptData = {
        resource: 'bot-work-reply',
        requestId: activeQuestion.requestId,
        ...(activeQuestion.sourceConversationId ? { targetConversationId: activeQuestion.sourceConversationId } : {}),
        targetConversationTitle: activeQuestion.senderName,
        ...(activeQuestion.subject ? { subject: activeQuestion.subject } : {}),
        ...(lastCompletedAnswerText ? { body: lastCompletedAnswerText } : {}),
        ...(lastCompletedAnswerTimestamp ? { createdAt: lastCompletedAnswerTimestamp } : {}),
      }
      settledAutoWorkReplies.set(lastCompletedAnswerId, receipt)
      if (!includeSettledTail) liveAutoWorkReplies.set(lastCompletedAnswerId, receipt)
    }
    activeQuestion = null
    hasExplicitReply = false
    lastCompletedAnswerId = null
    lastCompletedAnswerText = undefined
    lastCompletedAnswerTimestamp = undefined
  }

  for (let visibleIndex = 0; visibleIndex < visibleMessages.length; visibleIndex++) {
    const message = visibleMessages[visibleIndex]
    const facts = visibleFacts[visibleIndex]
    messageIndexById.set(message.id, visibleIndex)
    if (message.role === 'assistant') {
      historyAssistantIds.push(message.id)
      const groupId = message.group_id ?? message.groupId
      if (groupId && !seenHistoryGroupIds.has(groupId)) {
        seenHistoryGroupIds.add(groupId)
        historyGroupIds.push(groupId)
      }
    }
    if (message.role === 'user') {
      flushQuestion(false)
      if (facts.incomingDirect) {
        replyTargets.set(facts.incomingDirect.messageId, {
          peerBotId: facts.incomingDirect.senderBotId,
          peerName: facts.incomingDirect.senderName,
        })
      }
      if (facts.workRequest) {
        workTargets.set(facts.workRequest.reqId, facts.workRequest.target)
        if (facts.workRequest.alsoMessageId) {
          workTargets.set(message.id, facts.workRequest.target)
        }
        if (facts.workRequest.isQuestion) {
          activeQuestion = {
            requestId: facts.workRequest.reqId,
            sourceConversationId: facts.workRequest.sourceConversationId,
            senderName: facts.workRequest.senderName,
            ...(facts.workRequest.subject ? { subject: facts.workRequest.subject } : {}),
          }
        }
      }
    } else if (message.role === 'assistant' && activeQuestion) {
      if (facts.hasExplicitBotReply) hasExplicitReply = true
      if (facts.hasCompletedNonEmptyAnswer) {
        lastCompletedAnswerId = message.id
        lastCompletedAnswerText = facts.completedAnswerText
        lastCompletedAnswerTimestamp = message.timestamp || undefined
      }
    }

    for (const receipt of facts.directReceipts) {
      if (!replyTargets.has(receipt.id)) {
        replyTargets.set(receipt.id, {
          peerBotId: receipt.recipientBotId,
          peerName: receipt.peerName,
        })
      }
      if (!receipt.silent && !owners.has(receipt.id)) {
        owners.set(receipt.id, { messageId: message.id, toolId: receipt.toolId })
      }
    }
    for (const [id, artifact] of facts.artifacts) {
      artifacts.set(id, artifact)
    }
  }
  flushQuestion(true)

  const computed: CachedBaseMessageProjection = {
    botId: normalizedBotId,
    historyArtifacts,
    messages: visibleMessages,
    messageIndexById,
    historyAssistantIds,
    historyGroupIds,
    hasSubagentWorkInHistory,
    botDirectReceiptOwners: owners,
    botDirectReplyTargets: replyTargets,
    botWorkRequestTargets: workTargets,
    conversationArtifactsById: artifacts,
    settledAutoWorkReplies,
    liveAutoWorkReplies,
  }
  baseMessageProjectionCache.set(storedMessages, computed)
  return computed
}
