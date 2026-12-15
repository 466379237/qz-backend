import axios from 'axios';
import { and, asc, eq, inArray, isNull, lte, ne, or } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { chatMessages, intradayTRecords } from '../db/schema.js';
import { formatLocalDateTime } from '../utils/doTCommon.js';
import { toBeijingIso } from '../config/timezone.js';
import { doTRecordService } from './doTRecord.service.js';
import { logger } from '../utils/logger.js';
import { sysConfigService } from './sysConfig.service.js';
import { chatCapabilityRegistry, type ChatCapabilityCatalog } from './chatCapabilityRegistry.service.js';
import { aiToolService } from './aiTool.service.js';
import { chatFormPrefillService } from './chatFormPrefill.service.js';
import { executeTool } from '../modules/ai-workflow/handlers/tool.handler.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { aiWorkflowRunService } from './aiWorkflowRun.service.js';
import { aiWorkflowApprovalService } from './aiWorkflowApproval.service.js';
import { resumeRunAndAncestors } from './aiWorkflowResumeChain.service.js';
import { chatWriteActionService } from './chatWriteAction.service.js';
import { doTHoldingChangeHintService } from './doTHoldingChangeHint.service.js';
import { holdingReconcileService } from './holdingReconcile.service.js';
import { trainingService } from './training.service.js';
import { chatService, isChatCancelled } from '../modules/data-analysis/providers/chat.provider.js';
import type { ChatAskResult, ChatStreamHandlers, ChatTurn } from '../modules/data-analysis/providers/chat.provider.js';
import { ENGINE_ERRORS } from '../modules/ai-workflow/types.js';
import { startLlmCall } from './llmCallLog.service.js';

/**
 * 聊天工作流编排服务
 *
 * 链路：上下文 → 路由大模型（JSON）→ 校验 → 调工作流/工具 → 校验结果 → 组织答复。
 * 开关：chat_orchestration_enabled；关闭时 chat.provider 走原 legacy 链路。
 * 灰度：chat_orchestration_rollout_user_ids 为空=全量，非空按逗号分隔的 userId 命中。
 */

interface ChatServiceLike {
  getConversationMeta(userId: number, uuid: string): Promise<any>;
  resolveQuestionStockTarget(
    userId: number,
    question: string,
    conversation: { stockCode?: string | null; stockName?: string | null },
  ): Promise<{ target: { fromConversation?: boolean }; otherStock?: { code: string; name: string | null } }>;
  resolveAgent(): Promise<any>;
  resolveModel(): Promise<any>;
  loadAgentSkills(modeId: number): Promise<Array<{ skillName: string; skillKey: string; content: string }>>;
  loadHistory(conversationId: number): Promise<Array<{ role: string; content: string }>>;
  buildSystemContent(agent: any, skills: Array<{ skillName: string; skillKey: string; content: string }>): string;
  beginTurn(params: {
    userId: number;
    conversationUuid: string;
    question: string;
    agent: any;
    model: any;
    clientRequestId?: string;
  }): Promise<ChatTurn>;
  createAssistantMessage(userId: number, conversationId: number, agent: any, model: any): Promise<{ uuid: string; id: number }>;
  finalize(
    messageUuid: string,
    conversationId: number,
    data: {
      content: string;
      status: 'success' | 'error' | 'aborted' | 'waiting_approval' | 'cancelled';
      durationMs: number;
      usage?: { promptTokens?: number; completionTokens?: number };
      contextSummary?: Record<string, any>;
      model?: any;
      errorMessage?: string;
      orchestrationJson?: Record<string, any> | null;
      routeType?: string | null;
      routeKey?: string | null;
    },
  ): Promise<void>;
  updateMessageOrchestration(
    userId: number,
    messageUuid: string,
    patch: {
      content?: string;
      status?: 'success' | 'error' | 'aborted' | 'waiting_approval' | 'cancelled';
      orchestrationJson?: Record<string, any> | null;
      routeType?: string | null;
      routeKey?: string | null;
      errorMessage?: string | null;
    },
  ): Promise<void>;
}

/** 做T 写接口 key：确认前需先按同一算价内核校验可行性 */
const WRITE_DOT_TOOL_KEY = 'write.dot.createRecords';
const MAX_QUESTION_CHARS = 2000;
const ROUTER_MAX_CAPABILITIES = 40;
const ROUTER_PROMPT_BUDGET = 6000;
const MAX_TOOL_CALLS = 3;
const RESULT_JSON_LIMIT = 8000;

/**
 * 写操作子流程 → ai_tools 写接口 key
 * 聊天下发工作流确认卡时据此取 formSchema，保证「走工作流」也能在卡片上改参数。
 */
const CHAT_WRITE_SUBFLOW_TOOL_KEYS: Record<string, string> = {
  chat_dot_confirm_v1: 'write.dot.createRecords',
  chat_channel_create_v1: 'write.channel.create',
  chat_channel_delete_v1: 'write.channel.delete',
  chat_channel_stock_add_v1: 'write.channel.stock.add',
  chat_channel_stock_delete_v1: 'write.channel.stock.delete',
  chat_event_create_v1: 'write.investmentEvent.create',
};

/** 总工作流里代表「写操作」的 route 取值（其余为 tool / chat） */
const CHAT_WRITE_ROUTES = new Set([
  'dot', 'channel_create', 'channel_delete', 'channel_stock_add', 'channel_stock_delete', 'event_create',
]);

const ROUTER_SYSTEM_PROMPT = `你是聊天消息的意图路由器。
你只能输出一个 JSON 对象，不要输出 Markdown、代码块或任何解释。
可用 route：
- "chat"：闲聊、常识、创作、无法确定意图的问题；
- "tool"：需要实时行情、持仓、板块热度、K线、日历等只读数据；
- "action"：需要执行一条写操作（登记做T、管理渠道商、创建关注事件等，需用户确认后落库）。
输出结构：
{"route":"chat|action|tool","targetKey":"目标 key 或 null","args":{},"calls":[{"toolKey":"key","args":{}}],"reason":"一句话理由","confidence":0.0}
规则：
1. tool 路由的 calls 最多 3 条；单条时也要写进 calls。
2. 只能使用清单中出现的 key，不得编造。
3. 参数用清单里的入参键；没有把握就留空，交给用户在确认表单里补全。
4. 无法确定时输出 route="chat"。
5. 写操作一律 route="action"，targetKey 用「写接口」清单里的 key，args 从用户原话里提取能确定的字段。
6. 用户只是询问「能不能 / 可不可以 / 怎么」这类能力咨询、没有给出具体操作时，route="chat"。
7. 写操作涉及渠道商时，args.channelId 必须取自「可选渠道商」清单里的 id，禁止编造。
8. 用户只说了渠道商名称（如「早盘之星」）时，按名称在「可选渠道商」清单里匹配对应 id；匹配不到就留空，交给用户在确认表单里补。
9. 可选渠道商清单为空时不要填 channelId。
10. 写操作涉及股票时，args 同时给出 stockName 与 stockCode；能确定代码就填（如「中兴通讯」= 000063），不确定就留空，禁止编造。`;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function stripDangerousKeys(value: any): any {
  if (Array.isArray(value)) return value.map(stripDangerousKeys);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    out[key] = stripDangerousKeys(child);
  }
  return out;
}

function safeArgs(raw: any): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = stripDangerousKeys(raw);
  try {
    return JSON.stringify(clean).length <= 2000 ? clean : {};
  } catch {
    return {};
  }
}

function extractJsonObject(text: string): any {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fenced = raw.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(fenced.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function getConfigValue(key: string): Promise<string> {
  const row: any = await sysConfigService.getByKey(key);
  if (!row || row.deletedAt || row.enabled === false) return '';
  return String(row.configValue ?? '').trim();
}

function isCancelled(error: any, signal?: AbortSignal): boolean {
  return isChatCancelled(error, signal) || error?.errorCode === ENGINE_ERRORS.CANCELLED.errorCode;
}

function createAbortError(): Error {
  const error = new Error('已停止生成');
  error.name = 'AbortError';
  return error;
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

class ChatOrchestratorService {
  /** 是否对当前用户启用编排链路 */
  async isEnabled(userId: number): Promise<boolean> {
    const enabled = (await getConfigValue('chat_orchestration_enabled')).toLowerCase();
    if (enabled !== 'true' && enabled !== '1') return false;
    const rollout = await getConfigValue('chat_orchestration_rollout_user_ids');
    if (!rollout) return true;
    const ids = rollout.split(',').map((item) => item.trim()).filter(Boolean);
    return ids.includes('*') || ids.includes(String(userId));
  }

  /** 主入口：SSE 流式问答 */
  async askStream(params: {
    chat: ChatServiceLike;
    userId: number;
    conversationUuid: string;
    question: string;
    handlers?: ChatStreamHandlers;
  }): Promise<ChatAskResult> {
    const started = Date.now();
    const { chat, userId, conversationUuid, handlers = {} } = params;
    const question = String(params.question ?? '').trim();
    if (!question) throw new Error('请输入问题');
    if (question.length > MAX_QUESTION_CHARS) {
      throw new Error(`问题太长了，请控制在 ${MAX_QUESTION_CHARS} 字以内`);
    }

    const conv = await chat.getConversationMeta(userId, conversationUuid);
    if (!conv) throw new Error('会话不存在或已删除');

    const agent = await chat.resolveAgent();
    const model = await chat.resolveModel();
    const skills = await chat.loadAgentSkills(Number(agent.id));
    const history = await chat.loadHistory(Number(conv.id));
    // 股票会话中的省略追问需要把默认标的显式传给意图识别与答复模型；
    // 这里只生成模型输入，不改 question 原文，也不影响会话标题和消息持久化。
    const stockResolution = await chat.resolveQuestionStockTarget(userId, question, conv);
    const stockContext = stockResolution.target.fromConversation && conv.stockCode
      ? {
        code: String(conv.stockCode),
        name: String(conv.stockName || ''),
        prompt: `当前对话标的：${conv.stockName || conv.stockCode}（${conv.stockCode}）。用户本轮没有点名其他股票时，涉及个股、行情、持仓或做T的指令都归到该标的；若用户明确提到其他股票，以当轮文本为准。`,
      }
      : null;
    const turn = await chat.beginTurn({
      userId,
      conversationUuid,
      question,
      agent,
      model,
      clientRequestId: handlers.clientRequestId,
    });
    if (turn.replay) return this.replayTurn(turn, handlers);
    const { assistant, userMessageUuid } = turn;

    handlers.onMeta?.({
      conversationUuid: conv.uuid,
      messageUuid: assistant.uuid,
      userMessageUuid,
      clientRequestId: handlers.clientRequestId,
      agentName: agent.modeName,
      modelName: model.modelName,
    });

    // 「第 N 笔结束」这类纯指令：直接结束对应条件单，不必绕一圈大模型
    const closeReply = await this.tryHandleCloseCommand({
      userId, conv, assistant, question, started, handlers, model, signal: handlers.signal,
    }).catch((error) => {
      logger.warn(`[chat-orchestrator] 结束条件单指令处理失败: ${error?.message || error}`);
      return null;
    });
    if (closeReply) return closeReply;

    /**
     * 总工作流入口（开关控制）：chat_master_workflow_key 非空时先跑总工作流，
     * 由它做意图识别并分发给子流程；空值保持原有路由链路，零行为变化。
     */
    const masterWorkflowKey = await getConfigValue('chat_master_workflow_key');
    if (masterWorkflowKey) {
      return await this.askViaMasterWorkflow({
        chat,
        userId,
        conv,
        assistant,
        agent,
        model,
        skills,
        history,
        question,
        stockContext,
        handlers,
        started,
        masterWorkflowKey,
      });
    }

    const orchestration: Record<string, any> = {};
    let content = '';
    let usage: { promptTokens?: number; completionTokens?: number } | undefined;
    // 经典路由同样需要会话标的；只用于模型/工具输入，不落库、不改用户原文
    const awareQuestion = this.withConversationStockPrompt(question, stockContext);
    try {
      throwIfCancelled(handlers.signal);
      const catalog = await chatCapabilityRegistry.list({ userId });
      const route = await this.route(awareQuestion, history, catalog, model, handlers.signal);
      orchestration.route = route;
      // 经典聊天链路不走工作流：显式标记，便于前端如实展示「未使用工作流」
      orchestration.usedWorkflow = false;
      handlers.onRoute?.(route);
      this.logEvent(handlers, {
        event: 'chat_route',
        conversationUuid: conv.uuid,
        messageUuid: assistant.uuid,
        route: route.type,
        routeKey: route.targetKey ?? null,
        status: 'routed',
        duration: Date.now() - started,
      });

      const executions = await this.executeRoute(
        route, userId, awareQuestion, conv.uuid, assistant.uuid, handlers, catalog, handlers.signal,
      );
      orchestration.executions = executions;
      orchestration.pipeline = this.buildPipeline(route, executions);

      const waiting = executions.find((item) => item.status === 'WAITING_APPROVAL');
      if (waiting) {
        const confirmation = waiting.confirmation;
        // 写接口统一走确认单：前端按 formSchema 渲染通用表单，回填后确认才复用写 handler 落库
        orchestration.confirmation = {
          approvalId: confirmation?.id ?? null,
          runId: 0,
          workflowKey: route.targetKey,
          toolKey: route.targetKey,
          formSchema: waiting.formSchema ?? null,
          draft: waiting.draft ?? null,
          expiresAt: toBeijingIso(confirmation?.expiresAt),
          messageUuid: assistant.uuid,
        };
        content = '需要你确认后继续执行';
        handlers.onConfirm?.(orchestration.confirmation);
        handlers.onDelta?.(content);
        throwIfCancelled(handlers.signal);
        const durationMs = Date.now() - started;
        await chat.finalize(assistant.uuid, Number(conv.id), {
          content,
          status: 'waiting_approval',
          durationMs,
          contextSummary: { route: route.type, targetKey: route.targetKey },
          model,
          orchestrationJson: orchestration,
          routeType: route.type,
          routeKey: route.targetKey ?? null,
        });
        return {
          conversationUuid: conv.uuid,
          messageUuid: assistant.uuid,
          content,
          status: 'waiting_approval',
          durationMs,
          agentName: agent.modeName,
          modelName: model.modelName,
          contextSummary: { route: route.type, targetKey: route.targetKey },
        };
      }

      const failed = executions.find((item) => item.status === 'FAILED');
      if (failed) {
        throw new Error(failed.error || `能力 ${failed.targetKey} 执行失败`);
      }

      const direct = this.extractDirectReply(executions);
      if (direct) {
        content = direct;
        this.streamText(content, handlers, handlers.signal);
      } else {
        const streamed = await this.streamAnswer({
          chat,
          agent,
          model,
          skills,
          history,
          question: this.withConversationStockPrompt(question, stockContext),
          route,
          executions,
          signal: handlers.signal,
          onDelta: (text) => handlers.onDelta?.(text),
          onContent: (accumulated) => { content = accumulated; },
        });
        content = streamed.content;
        usage = streamed.usage;
      }

      throwIfCancelled(handlers.signal);
      const durationMs = Date.now() - started;
      const contextSummary = {
        route: route.type,
        targetKey: route.targetKey,
        executions: executions.map((item) => ({
          targetKey: item.targetKey,
          runId: item.runId,
          status: item.status,
        })),
      };
      handlers.onContext?.(contextSummary);
      await chat.finalize(assistant.uuid, Number(conv.id), {
        content,
        status: 'success',
        durationMs,
        usage,
        contextSummary,
        model,
        orchestrationJson: orchestration,
        routeType: route.type,
        routeKey: route.targetKey ?? null,
      });
      this.logEvent(handlers, {
        event: 'chat_result',
        conversationUuid: conv.uuid,
        messageUuid: assistant.uuid,
        route: route.type,
        routeKey: route.targetKey ?? null,
        status: 'success',
        duration: durationMs,
        token: { prompt: usage?.promptTokens ?? null, completion: usage?.completionTokens ?? null },
      });
      return {
        conversationUuid: conv.uuid,
        messageUuid: assistant.uuid,
        content,
        status: 'success',
        durationMs,
        agentId: Number(agent.id),
        agentName: agent.modeName,
        modelName: model.modelName,
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
        contextSummary,
      };
    } catch (error: any) {
      const durationMs = Date.now() - started;
      const aborted = isCancelled(error, handlers.signal);
      const message = aborted ? '已停止生成' : (error?.message || '生成失败，请重试');
      this.logEvent(handlers, {
        event: 'chat_result',
        conversationUuid: conv.uuid,
        messageUuid: assistant.uuid,
        route: orchestration.route?.type ?? null,
        routeKey: orchestration.route?.targetKey ?? null,
        status: aborted ? 'aborted' : 'error',
        duration: durationMs,
        token: {
          prompt: usage?.promptTokens ?? null,
          completion: usage?.completionTokens ?? null,
        },
        errorType: aborted ? 'AbortError' : (error?.name ?? 'Error'),
      });
      orchestration.error = message;
      await chat.finalize(assistant.uuid, Number(conv.id), {
        content,
        status: aborted ? 'aborted' : 'error',
        durationMs,
        usage,
        errorMessage: message,
        model,
        orchestrationJson: orchestration,
        routeType: orchestration.route?.type ?? null,
        routeKey: orchestration.route?.targetKey ?? null,
      });
      if (aborted) {
        return {
          conversationUuid: conv.uuid,
          messageUuid: assistant.uuid,
          content,
          status: 'aborted',
          durationMs,
          agentName: agent.modeName,
          modelName: model.modelName,
          promptTokens: usage?.promptTokens,
          completionTokens: usage?.completionTokens,
        };
      }
      handlers.onError?.(message);
      throw new Error(message);
    }
  }

  /** 幂等命中：回放已有结果与确认卡，不重复调用模型或工作流。 */
  private replayTurn(turn: ChatTurn, handlers: ChatStreamHandlers): ChatAskResult {
    const replay = turn.replay!;
    handlers.onMeta?.({
      conversationUuid: replay.result.conversationUuid,
      messageUuid: replay.result.messageUuid,
      userMessageUuid: turn.userMessageUuid,
      clientRequestId: handlers.clientRequestId,
      agentName: replay.result.agentName,
      modelName: replay.result.modelName,
    });
    handlers.onContext?.(replay.result.contextSummary ?? {});
    if (replay.result.content) handlers.onDelta?.(replay.result.content);
    if (replay.result.status === 'waiting_approval' && replay.orchestration?.confirmation) {
      handlers.onConfirm?.(replay.orchestration.confirmation);
    }
    return replay.result;
  }

  /** 结构化聊天日志：只记录标识、路由、状态、耗时和 token，不记录问题正文。 */
  private logEvent(handlers: ChatStreamHandlers, payload: Record<string, any>) {
    logger.info(`[chat-orchestrator] ${JSON.stringify({
      requestId: handlers.requestId ?? null,
      clientRequestId: handlers.clientRequestId ?? null,
      ...payload,
    })}`);
  }

  /**
   * 总工作流链路：runWorkflow(chat_master_*) → 工具答复 / 写操作确认卡 / 闲聊答复
   *
   * 职责边界：
   *   - 总流程负责「意图识别 + 分发」，读工具与写操作都在工作流里执行（产生 run，可在执行记录看到）；
   *   - 答复文本仍由聊天模型生成，保证人设、skills、历史上下文与原来一致。
   */
  private async askViaMasterWorkflow(params: {
    chat: ChatServiceLike;
    userId: number;
    conv: any;
    assistant: { uuid: string; id: number };
    agent: any;
    model: any;
    skills: Array<{ skillName: string; skillKey: string; content: string }>;
    history: Array<{ role: string; content: string }>;
    question: string;
    stockContext: { code: string; name: string; prompt: string } | null;
    handlers: ChatStreamHandlers;
    started: number;
    masterWorkflowKey: string;
  }): Promise<ChatAskResult> {
    const {
      chat, userId, conv, assistant, agent, model, skills, history, question, stockContext, handlers, started, masterWorkflowKey,
    } = params;
    const orchestration: Record<string, any> = { masterWorkflowKey };
    const contextSummary = { route: 'workflow', targetKey: masterWorkflowKey };
    let content = '';
    let usage: { promptTokens?: number; completionTokens?: number } | undefined;

    try {
      throwIfCancelled(handlers.signal);
      // 渠道商清单是动态的：随入参传给总流程的意图节点，定义里只放固定的 JSON 契约
      const catalog = await chatCapabilityRegistry.list({ userId });
      // 意图识别统一走专用模式（chat_intent_ai_mode_id），未配置时回退当前聊天模式
      const intentModeId = Number(await getConfigValue('chat_intent_ai_mode_id')) || Number(agent.id);
      // 近 3 条内存在持股变动总结时，把业务上下文注入意图节点，让「做T 0.882*5800」能挂到该股票上
      const holdingChangeContext = await this.buildHoldingChangeChatContext(userId, conv.uuid);
      const outcome = await runWorkflow({
        workflowKey: masterWorkflowKey,
        userId,
        triggerType: 'API',
        bizKey: conv.uuid,
        input: {
          question: this.withConversationStockPrompt(question, stockContext),
          originalQuestion: question,
          stockContext,
          modeId: Number(agent.id),
          modelId: Number(model.id),
          intentModeId,
          history: history.slice(-6),
          catalogText: this.buildCatalogText(catalog),
          ...(holdingChangeContext ? { holdingChangeContext } : {}),
        },
        signal: handlers.signal,
      });
      throwIfCancelled(handlers.signal);
      if (outcome.status === 'CANCELLED') throw createAbortError();

      orchestration.run = { runId: outcome.runId, runNo: outcome.runNo, status: outcome.status };
      // 总工作流链路：标记「用了哪条工作流」，前端据此展示工作流与 runId
      orchestration.usedWorkflow = true;
      orchestration.workflow = { workflowKey: masterWorkflowKey, runId: outcome.runId, status: outcome.status };
      handlers.onStep?.({
        phase: 'execute',
        targetKey: masterWorkflowKey,
        status: outcome.status === 'WAITING_APPROVAL'
          ? 'waiting_approval'
          : (outcome.status === 'FAILED' ? 'failed' : 'success'),
      });

      // 子流程挂起人工确认：父 run 同样 WAITING_APPROVAL，聊天下发可编辑确认卡
      if (outcome.status === 'WAITING_APPROVAL') {
        const confirmation = await this.buildWorkflowConfirmation(
          masterWorkflowKey,
          Number(outcome.runId),
          assistant.uuid,
          { userId, question },
        );
        orchestration.confirmation = confirmation;
        orchestration.route = {
          type: 'action',
          targetKey: confirmation.toolKey ?? null,
          targetName: confirmation.formSchema?.title ?? null,
          args: confirmation.draft ?? {},
        };
        orchestration.executions = [{
          targetKey: confirmation.toolKey || masterWorkflowKey,
          runId: Number(outcome.runId),
          status: 'WAITING_APPROVAL',
        }];
        orchestration.pipeline = this.buildPipeline(orchestration.route, orchestration.executions);
        content = '需要你确认后继续执行';
        handlers.onConfirm?.(confirmation);
        handlers.onDelta?.(content);
        throwIfCancelled(handlers.signal);
        const durationMs = Date.now() - started;
        await chat.finalize(assistant.uuid, Number(conv.id), {
          content,
          status: 'waiting_approval',
          durationMs,
          contextSummary,
          model,
          orchestrationJson: orchestration,
          routeType: 'workflow',
          routeKey: masterWorkflowKey,
        });
        return {
          conversationUuid: conv.uuid,
          messageUuid: assistant.uuid,
          content,
          status: 'waiting_approval',
          durationMs,
          agentName: agent.modeName,
          modelName: model.modelName,
          contextSummary,
        };
      }

      if (outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') {
        // 子流程失败兜底：做T 子流程的校验失败属于用户可修正的输入问题，
        // 不应把整个聊天流程打成硬错误（旧行为：父流程 FAILED → 前端只看到 2001）。
        const recovery = await this.buildDotChildFailureReply(Number(outcome.runId));
        if (recovery) {
          content = recovery.content;
          this.streamText(content, handlers, handlers.signal);
          orchestration.route = { type: 'chat', targetKey: null, args: {}, reason: '做T 子流程失败，已转为提示' };
          orchestration.executions = [{
            targetKey: 'write.dot.createRecords',
            runId: recovery.childRunId,
            status: 'FAILED',
            error: recovery.error,
          }];
          orchestration.pipeline = this.buildPipeline(orchestration.route, orchestration.executions);
          throwIfCancelled(handlers.signal);
          const durationMs = Date.now() - started;
          await chat.finalize(assistant.uuid, Number(conv.id), {
            content,
            status: 'success',
            durationMs,
            contextSummary,
            model,
            orchestrationJson: orchestration,
            routeType: 'workflow',
            routeKey: masterWorkflowKey,
          });
          return {
            conversationUuid: conv.uuid,
            messageUuid: assistant.uuid,
            content: recovery.content,
            status: 'success',
            durationMs,
            agentName: agent.modeName,
            modelName: model.modelName,
            contextSummary,
          };
        }
        throw new Error(outcome.errorMessage || `总工作流执行失败（${outcome.status}）`);
      }

      // 读意图节点输出：write 直接用业务摘要；tool/chat 交给聊天模型组织答复
      const intentOutput = await aiWorkflowRunService.getNodeOutput(Number(outcome.runId), 'intent');
      const intent = (intentOutput && typeof intentOutput === 'object'
        && intentOutput.data && typeof intentOutput.data === 'object')
        ? intentOutput.data as Record<string, any>
        : {};
      const routeKey = String(intent.route ?? 'chat').trim() || 'chat';
      usage = {
        promptTokens: outcome.promptTokens,
        completionTokens: outcome.completionTokens,
      };

      if (routeKey === 'dot_ask') {
        // 信息不足（笔数对不上 / 缺价格数量）：直接下发追问文本，不调模型、不建确认卡
        content = String(intent.question ?? '').trim() || '请补充这次做T的笔数，以及每笔的价格和数量。';
        this.streamText(content, handlers, handlers.signal);
        orchestration.route = {
          type: 'chat',
          targetKey: null,
          args: {},
          reason: intent.reason,
        };
        orchestration.executions = [];
        orchestration.pipeline = this.buildPipeline(orchestration.route, orchestration.executions);
      } else if (CHAT_WRITE_ROUTES.has(routeKey)) {
        content = this.extractWorkflowReply(outcome.output) || '已执行完成';
        this.streamText(content, handlers, handlers.signal);
        orchestration.route = {
          type: 'action',
          targetKey: intent.toolKey ?? null,
          args: intent.params ?? {},
          reason: intent.reason,
        };
        orchestration.executions = [{
          targetKey: String(intent.toolKey ?? masterWorkflowKey),
          status: 'SUCCESS',
          output: outcome.output,
        }];
      } else {
        const isTool = routeKey === 'tool';
        const targetKey = isTool ? String(intent.toolKey ?? '').trim() : null;
        const targetName = isTool ? catalog.tools.find((tool) => tool.key === targetKey)?.name : undefined;
        const executions = isTool
          ? [{ targetKey: targetKey || 'tool', targetName, status: 'SUCCESS', output: outcome.output }]
          : [];
        const route = isTool
          ? {
            type: 'tool', targetKey, targetName, args: intent.toolArgs ?? {}, reason: intent.reason, confidence: intent.confidence,
          }
          : {
            type: 'chat', targetKey: null, args: {}, reason: intent.reason, confidence: intent.confidence,
          };
        orchestration.route = route;
        orchestration.executions = executions;
        orchestration.pipeline = this.buildPipeline(route, executions);

        const streamed = await this.streamAnswer({
          chat,
          agent,
          model,
          skills,
          history,
          question: this.withConversationStockPrompt(question, stockContext),
          route,
          executions,
          signal: handlers.signal,
          onDelta: (text) => handlers.onDelta?.(text),
          onContent: (accumulated) => { content = accumulated; },
        });
        content = streamed.content;
        usage = streamed.usage;
      }

      throwIfCancelled(handlers.signal);
      orchestration.pipeline = this.buildPipeline(orchestration.route, orchestration.executions);
      const durationMs = Date.now() - started;
      await chat.finalize(assistant.uuid, Number(conv.id), {
        content,
        status: 'success',
        durationMs,
        usage,
        contextSummary,
        model,
        orchestrationJson: orchestration,
        routeType: 'workflow',
        routeKey: masterWorkflowKey,
      });
      this.logEvent(handlers, {
        event: 'chat_result',
        conversationUuid: conv.uuid,
        messageUuid: assistant.uuid,
        route: 'workflow',
        routeKey: masterWorkflowKey,
        status: 'success',
        duration: durationMs,
        token: { prompt: usage?.promptTokens ?? null, completion: usage?.completionTokens ?? null },
      });
      return {
        conversationUuid: conv.uuid,
        messageUuid: assistant.uuid,
        content,
        status: 'success',
        durationMs,
        agentName: agent.modeName,
        modelName: model.modelName,
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
        contextSummary,
      };
    } catch (error: any) {
      const durationMs = Date.now() - started;
      const aborted = isCancelled(error, handlers.signal);
      const message = aborted ? '已停止生成' : (error?.message || '总工作流执行失败');
      this.logEvent(handlers, {
        event: 'chat_result',
        conversationUuid: conv.uuid,
        messageUuid: assistant.uuid,
        route: 'workflow',
        routeKey: masterWorkflowKey,
        status: aborted ? 'aborted' : 'error',
        duration: durationMs,
        token: {
          prompt: usage?.promptTokens ?? null,
          completion: usage?.completionTokens ?? null,
        },
        errorType: aborted ? 'AbortError' : (error?.name ?? 'Error'),
      });
      orchestration.error = message;
      await chat.finalize(assistant.uuid, Number(conv.id), {
        content,
        status: aborted ? 'aborted' : 'error',
        durationMs,
        usage,
        errorMessage: message,
        model,
        orchestrationJson: orchestration,
        routeType: 'workflow',
        routeKey: masterWorkflowKey,
      });
      if (aborted) {
        return {
          conversationUuid: conv.uuid,
          messageUuid: assistant.uuid,
          content,
          status: 'aborted',
          durationMs,
          agentName: agent.modeName,
          modelName: model.modelName,
          promptTokens: usage?.promptTokens,
          completionTokens: usage?.completionTokens,
        };
      }
      handlers.onError?.(message);
      throw new Error(message);
    }
  }

  /**
   * 取最近一条持股变动主动消息的业务上下文（仅在最近 3 条消息内注入）
   *
   * 为什么限制 3 条：用户可能在总结之后问别的；上下文离得太远时强行挂靠会误解析。
   * 训练条件单读取失败只降级为空数组，不影响意图识别主流程。
   */
  private async buildHoldingChangeChatContext(
    userId: number,
    conversationUuid: string,
  ): Promise<Record<string, any> | null> {
    try {
      const recent = await chatService.getConversation(userId, conversationUuid, 10);
      const messages = recent.messages || [];
      const tail = messages.slice(-3);
      const proactiveMsg = [...tail].reverse().find(
        (item: any) => item?.orchestration?.proactive?.kind === 'holdingChange',
      );
      if (!proactiveMsg) return null;
      const proactive = proactiveMsg.orchestration.proactive;

      let trainingOrders: any[] = [];
      try {
        const training = await trainingService.listOrdersForDate(
          userId,
          String(proactive.stockCode ?? ''),
          String(proactive.tradeDate ?? ''),
        );
        trainingOrders = training?.orders ?? [];
      } catch (error: any) {
        logger.warn(`[chat-orchestrator] 读取训练条件单失败: ${error?.message || error}`);
      }

      return {
        stockCode: proactive.stockCode,
        stockName: proactive.stockName,
        securityType: proactive.securityType,
        tradeDate: proactive.tradeDate,
        direction: proactive.direction,
        residualQty: proactive.residualQty,
        prevQty: proactive.prevQty,
        currentQty: proactive.currentQty,
        avgPrice: proactive.avgPrice,
        suggestedQty: proactive.suggestedQty,
        availableCash: proactive.availableCash,
        trainingOrders,
      };
    } catch (error: any) {
      logger.warn(`[chat-orchestrator] 组装持股变动上下文失败: ${error?.message || error}`);
      return null;
    }
  }

  /**
   * 做T 子流程失败 → 可读提示
   *
   * 只处理 chat_dot_confirm_v1：日期/数量/底仓等校验失败是用户可在确认卡里修正的输入问题，
   * 因此在聊天层转成一句可操作的提示，避免整个父流程以 2001 终止、用户只看到「执行失败」。
   * 其它子流程/系统错误仍按原逻辑抛错，不做静默降级。
   */
  private async buildDotChildFailureReply(
    parentRunId: number,
  ): Promise<{ content: string; childRunId: number; error: string } | null> {
    try {
      const child = await aiWorkflowRunService.findLatestChildRun(parentRunId);
      if (!child || String(child.workflowKey) !== 'chat_dot_confirm_v1') return null;
      const detail = await aiWorkflowRunService.getRunById(Number(child.id));
      if (!detail || String(detail.status) !== 'FAILED') return null;
      // run.error_message 形如「[1001] NODE_FAILED: 第 1 笔：xxx」，去掉机器码只留业务原因
      const reason = String(detail.errorMessage ?? '')
        .replace(/^\[\d+\]\s*[A-Z_]+:\s*/, '')
        .trim();
      const hint = reason || '请检查日期、价格与数量后重试';
      return {
        childRunId: Number(child.id),
        error: hint,
        content: `这次做T登记没有完成：${hint}。请在确认卡里修正后重新确认，或补充信息后重新发送。`,
      };
    } catch (error: any) {
      logger.warn(`[chat-orchestrator] 读取做T子流程失败原因异常: ${error?.message || error}`);
      return null;
    }
  }

  /** 取父 run 当前挂起的子流程确认单，组装成前端确认卡载荷（带可编辑表单） */
  private async buildWorkflowConfirmation(
    masterWorkflowKey: string,
    parentRunId: number,
    messageUuid: string,
    ctx: { userId: number; question?: string },
  ) {
    const childRun = await aiWorkflowRunService.findLatestChildRun(parentRunId);
    const approval = childRun ? await aiWorkflowApprovalService.findLatestByRun(Number(childRun.id)) : null;
    const childWorkflowKey = String(childRun?.workflowKey ?? '');
    const toolKey = CHAT_WRITE_SUBFLOW_TOOL_KEYS[childWorkflowKey] ?? '';

    // 工作流确认卡也要能改参数：按子流程对应的写接口取 formSchema，并注入渠道商/股票选项
    let formSchema: any = null;
    let draft: Record<string, any> | null = null;
    if (toolKey && childRun) {
      try {
        const tool = (await aiToolService.getAllowedWriteTools()).find((item) => item.toolKey === toolKey);
        if (tool?.formSchema) {
          const childInput = await aiWorkflowRunService.getRunInput(Number(childRun.id));
          // 多笔登记：intent 输出 records 数组时，确认卡按多记录形态渲染
          // 兼容历史/自由的键名：部分模型会把多笔放在 params.records 或 params.trades
          const childParams = (childInput as any)?.params ?? null;
          const inputRecords = [
            (childInput as any)?.records,
            childParams?.records,
            childParams?.trades,
          ].find((item) => Array.isArray(item) && item.length) as any[] | undefined;
          const hasHoldingContext = Boolean((childInput as any)?.holdingChangeContext);
          let draftSource: any = childParams;
          if (Array.isArray(inputRecords) && inputRecords.length) {
            draftSource = {
              records: inputRecords.map((row: any) => (
                hasHoldingContext ? { ...row, alreadyExecuted: true } : row
              )),
              params: childParams,
            };
          }
          const prepared = await chatFormPrefillService.prepare({
            userId: Number(ctx.userId),
            toolKey,
            draft: draftSource,
            formSchema: tool.formSchema,
            question: ctx.question,
            // 与写节点同一口径：持股变动上下文的交易日优先，缺省最近交易日
            defaultOpenTime: (childInput as any)?.holdingChangeContext?.tradeDate,
          });
          formSchema = prepared.formSchema;
          draft = prepared.draft;
        }
      } catch (error: any) {
        logger.warn(`[chat-orchestrator] 工作流确认表单构建失败 tool=${toolKey}: ${error?.message || error}`);
      }
    }

    return {
      kind: 'workflow' as const,
      approvalId: approval ? Number(approval.id) : null,
      runId: childRun ? Number(childRun.id) : 0,
      workflowKey: masterWorkflowKey,
      toolKey: toolKey || masterWorkflowKey,
      formSchema,
      draft,
      prompt: approval?.promptText ?? '需要你确认后继续执行',
      summaryPreview: approval?.summaryPreview ?? null,
      expiresAt: toBeijingIso(approval?.expiresAt),
      messageUuid,
      status: 'pending',
    };
  }

  /** 从工作流最终输出里提取可直接展示的文本（兼容子流程包装与写节点结果） */
  private extractWorkflowReply(output: any): string {
    if (typeof output === 'string') return output.trim();
    if (!output || typeof output !== 'object') return '';
    const direct = this.extractDirectReply([{ output }]);
    if (direct) return direct;
    if (typeof output.message === 'string' && output.message.trim()) return output.message.trim();
    if (typeof output.created === 'number') {
      return Number(output.created) > 0 ? `已登记 ${output.created} 笔做T 记录` : '没有新增记录（可能已登记过）';
    }
    if (output.output !== undefined) return this.extractWorkflowReply(output.output);
    return '';
  }

  /** 调用路由大模型并校验结果 */
  private async route(
    question: string,
    history: Array<{ role: string; content: string }>,
    catalog: ChatCapabilityCatalog,
    model: any,
    signal?: AbortSignal,
  ): Promise<Record<string, any>> {
    const catalogText = this.buildCatalogText(catalog);
    const historyText = history
      .slice(-6)
      .map((item) => `${item.role === 'user' ? '用户' : '助手'}：${truncate(String(item.content ?? ''), 500)}`)
      .join('\n');
    const userContent = [
      `【可用能力清单】\n${catalogText || '（无）'}`,
      historyText ? `【最近对话】\n${historyText}` : '',
      `【本次用户消息】\n${question}`,
    ].filter(Boolean).join('\n\n');

    let content = '';
    try {
      const resp = await this.callModelOnce(model, [
        { role: 'system', content: ROUTER_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ], 800, signal);
      content = resp.content;
    } catch (error: any) {
      throwIfCancelled(signal);
      if (isCancelled(error, signal)) throw error;
      logger.warn(`[chat-orchestrator] 路由模型调用失败，回落 chat: ${error?.message || error}`);
      return { type: 'chat', targetKey: null, args: {}, calls: [], reason: '路由不可用', confidence: 0 };
    }

    const parsed = extractJsonObject(content);
    if (!parsed) {
      logger.warn(`[chat-orchestrator] 路由输出不是合法 JSON，回落 chat: ${truncate(content, 200)}`);
      return { type: 'chat', targetKey: null, args: {}, calls: [], reason: '路由 JSON 解析失败', confidence: 0 };
    }

    const routeType = String(parsed.route ?? 'chat');
    const confidence = Number(parsed.confidence ?? 0);
    const reason = String(parsed.reason ?? '').slice(0, 200);
    const args = safeArgs(parsed.args);
    if (confidence < 0.55) {
      return { type: 'chat', targetKey: null, args, calls: [], reason, confidence };
    }
    if (routeType === 'tool') {
      const workflowKeys = new Set(catalog.tools.map((tool) => tool.key));
      const rawCalls = Array.isArray(parsed.calls) && parsed.calls.length
        ? parsed.calls
        : (parsed.targetKey ? [{ toolKey: parsed.targetKey, args }] : []);
      const calls = rawCalls
        .map((call: any) => ({
          toolKey: String(call?.toolKey ?? '').trim(),
          args: safeArgs(call?.args),
        }))
        .filter((call: any) => workflowKeys.has(call.toolKey))
        .slice(0, MAX_TOOL_CALLS);
      if (!calls.length) {
        return { type: 'chat', targetKey: null, args, calls: [], reason, confidence };
      }
      const toolName = catalog.tools.find((tool) => tool.key === calls[0].toolKey)?.name;
      return { type: 'tool', targetKey: calls[0].toolKey, targetName: toolName, args, calls, reason, confidence };
    }
    if (routeType === 'action') {
      const key = String(parsed.targetKey ?? '').trim();
      const tool = catalog.writeTools.find((item) => item.key === key);
      if (!tool) {
        return { type: 'chat', targetKey: null, args, calls: [], reason, confidence };
      }
      return { type: 'action', targetKey: key, targetName: tool.name, args, calls: [], reason, confidence };
    }
    return { type: 'chat', targetKey: null, args, calls: [], reason, confidence };
  }

  /** 能力清单 Prompt（带预算：超限先丢只读工具 schema，再截断） */
  private buildCatalogText(catalog: ChatCapabilityCatalog): string {
    const limitedWriteTools = catalog.writeTools.slice(0, ROUTER_MAX_CAPABILITIES);
    const limitedTools = catalog.tools.slice(0, Math.max(1, ROUTER_MAX_CAPABILITIES - limitedWriteTools.length));
    // 渠道商清单放在写接口之后、只读工具之前：预算不足先丢只读工具 schema，渠道商字典必须保留
    const channelLines = catalog.channels.length
      ? [
        '可选渠道商（channelId 只能从这里选）：',
        ...catalog.channels.map((item) => `- ${item.id} | ${item.name}`),
      ]
      : [];
    const build = (withSchema: boolean) => [
      '写接口（route=action，需确认）：',
      ...limitedWriteTools.map((tool) => {
        const fields = tool.formSchema?.fields ?? [];
        const fieldKeys = Array.isArray(fields) ? fields.map((field: any) => field?.prop).filter(Boolean).join(',') : '';
        return `- ${tool.key} | ${tool.name} | ${truncate(tool.description || '无描述', 120)} | 可填字段:${truncate(fieldKeys, 160)}`;
      }),
      ...channelLines,
      '只读工具（route=tool）：',
      ...limitedTools.map((tool) => {
        const schema = withSchema ? ` | 入参:${truncate(JSON.stringify(tool.inputSchema ?? {}), 400)}` : '';
        return `- ${tool.key} | ${tool.name} | ${truncate(tool.description || '无描述', 120)}${schema}`;
      }),
    ].join('\n');

    let text = build(true);
    if (text.length > ROUTER_PROMPT_BUDGET) text = build(false);
    return truncate(text, ROUTER_PROMPT_BUDGET);
  }

  /**
   * 执行链路摘要（给人看，不参与执行）
   * stage=route/execute/result；确认接口在完成后会追加 result 项。
   */
  private buildPipeline(route: Record<string, any>, executions: Array<Record<string, any>>) {
    const typeLabel = route.type === 'action' ? '写操作' : route.type === 'tool' ? '工具' : '闲聊';
    const targetLabel = route.targetName || route.targetKey || '';
    const pipeline: Array<Record<string, any>> = [{
      stage: 'route',
      label: targetLabel ? `识别为：${typeLabel} · ${targetLabel}（${route.targetKey}）` : `识别为：${typeLabel}`,
      detail: route.reason || undefined,
    }];
    for (const step of executions) {
      const statusLabel = step.status === 'SUCCESS'
        ? '成功'
        : (step.status === 'FAILED' ? '失败' : (step.status === 'WAITING_APPROVAL' ? '待确认' : String(step.status ?? '')));
      pipeline.push({
        stage: 'execute',
        label: `${step.targetName || step.targetKey}：${statusLabel}`,
        runId: step.runId,
      });
    }
    return pipeline;
  }

  /** 确认/取消后补一条结果项，历史消息里能看到最终结果 */
  private appendPipelineResult(orchestration: Record<string, any>, label: string): Array<Record<string, any>> {
    const pipeline = Array.isArray(orchestration.pipeline) ? orchestration.pipeline : [];
    return [...pipeline, { stage: 'result', label }];
  }

  /** 执行路由结果：只读工具走桥接工作流，写接口走确认单 */
  private async executeRoute(
    route: Record<string, any>,
    userId: number,
    question: string,
    conversationUuid: string,
    messageUuid: string,
    handlers: ChatStreamHandlers,
    catalog: ChatCapabilityCatalog,
    signal?: AbortSignal,
  ): Promise<Array<{ targetKey: string; targetName?: string; runId?: number; status: string; output?: any; error?: string; confirmation?: any; formSchema?: any; draft?: any }>> {
    throwIfCancelled(signal);
    if (route.type === 'chat') return [];

    if (route.type === 'tool') {
      const results = [];
      for (const call of route.calls ?? []) {
        throwIfCancelled(signal);
        const targetKey = String(call.toolKey);
        const targetName = catalog.tools.find((tool) => tool.key === targetKey)?.name;
        handlers.onStep?.({ phase: 'execute', targetKey, status: 'running' });
        try {
          // 只读工具直调 executeTool，不再走 chat_tool_call_v1 桥接工作流
          const output = await executeTool({
            toolKey: targetKey,
            params: call.args ?? {},
            userId,
            audit: false,
          });
          throwIfCancelled(signal);
          results.push({ targetKey, targetName, status: 'SUCCESS', output });
          handlers.onStep?.({ phase: 'execute', targetKey, status: 'success' });
        } catch (error: any) {
          throwIfCancelled(signal);
          if (isCancelled(error, signal)) throw error;
          const message = error?.message || `工具 ${targetKey} 执行失败`;
          handlers.onStep?.({ phase: 'execute', targetKey, status: 'failed', error: message });
          results.push({ targetKey, targetName, status: 'FAILED', error: message });
        }
      }
      return results;
    }

    throwIfCancelled(signal);
    const targetKey = String(route.targetKey);
    const targetName = catalog.writeTools.find((tool) => tool.key === targetKey)?.name;
    handlers.onStep?.({ phase: 'execute', targetKey, status: 'running' });
    try {
      // 写接口不直接执行：建独立确认单，前端按 formSchema 回填后确认才复用写 handler 落库
      const confirmation = await chatWriteActionService.createConfirmation({
        userId,
        toolKey: targetKey,
        draft: route.args ?? null,
        bizKey: conversationUuid,
        messageUuid,
        question,
      });
      throwIfCancelled(signal);
      handlers.onStep?.({ phase: 'execute', targetKey, status: 'waiting_approval' });
      return [{
        targetKey,
        targetName,
        status: 'WAITING_APPROVAL',
        confirmation,
        formSchema: confirmation.formSchema,
        draft: confirmation.draft,
      }];
    } catch (error: any) {
      throwIfCancelled(signal);
      if (isCancelled(error, signal)) throw error;
      const message = error?.message || `写接口 ${targetKey} 建确认单失败`;
      handlers.onStep?.({ phase: 'execute', targetKey, status: 'failed', error: message });
      return [{ targetKey, targetName, status: 'FAILED', error: message }];
    }
  }

  /** 结果里已有可直接展示的文本时不重复调用 LLM */
  private extractDirectReply(executions: Array<{ output?: any }>): string {
    for (const execution of executions) {
      const output = execution?.output;
      if (typeof output === 'string' && output.trim()) return output.trim();
      if (output && typeof output === 'object') {
        for (const key of ['reply', 'answer', 'text']) {
          if (typeof output[key] === 'string' && output[key].trim()) return output[key].trim();
        }
      }
    }
    return '';
  }

  /** 组织答复：把真实执行结果交给聊天模型，流式输出 */
  /** 把会话默认标的作为独立提示块加入模型输入，避免改写用户原话。 */
  private withConversationStockPrompt(
    question: string,
    stockContext: { prompt: string } | null,
  ): string {
    return stockContext ? `【会话标的约束】\n${stockContext.prompt}\n\n【用户问题】\n${question}` : question;
  }

  private async streamAnswer(params: {
    chat: ChatServiceLike;
    agent: any;
    model: any;
    skills: Array<{ skillName: string; skillKey: string; content: string }>;
    history: Array<{ role: string; content: string }>;
    question: string;
    route: Record<string, any>;
    executions: Array<{ targetKey: string; status: string; output?: any; error?: string }>;
    signal?: AbortSignal;
    onDelta: (text: string) => void;
    onContent?: (content: string) => void;
  }): Promise<{ content: string; usage?: { promptTokens?: number; completionTokens?: number } }> {
    const system = [
      params.chat.buildSystemContent(params.agent, params.skills),
      '【本次系统执行结果（真实调用，不是模型记忆）】',
      '下面 JSON 是系统按用户意图调用工作流/工具后的真实结果。只能引用其中的数值；没有的必须写「没有取到这项数据」，严禁编造。',
    ].join('\n\n');

    const resultBlock = params.executions.length
      ? truncate(JSON.stringify(params.executions.map((item) => ({
          targetKey: item.targetKey,
          status: item.status,
          output: item.output,
          error: item.error,
        }))), RESULT_JSON_LIMIT)
      : '无（本次没有执行外部能力）';

    const messages: Array<{ role: string; content: string }> = [{ role: 'system', content: system }];
    for (const item of params.history) {
      if (item.role === 'user' || item.role === 'assistant') messages.push({ role: item.role, content: item.content });
    }
    messages.push({
      role: 'user',
      content: `【本次数据】\n${resultBlock}\n\n【用户问题】\n${params.question}`,
    });

    const resp = await this.streamModel(
      params.model,
      messages,
      Number(params.agent.temperature ?? 0.3),
      Number(params.agent.maxTokens ?? 2000),
      params.signal,
      params.onDelta,
      params.onContent,
    );
    return resp;
  }

  /** 非流式调用（路由用） */
  private async callModelOnce(
    model: any,
    messages: Array<{ role: string; content: string }>,
    maxTokens: number,
    signal?: AbortSignal,
  ): Promise<{ content: string; usage?: { promptTokens?: number; completionTokens?: number } }> {
    const timeout = Number(model.timeout) > 0 ? Math.min(Number(model.timeout), 60000) : 30000;
    const body: Record<string, any> = {
      model: model.model,
      messages,
      temperature: 0.1,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
    };
    /** 每次真实 HTTP 调用单独记日志（含去掉 response_format 的降级重发） */
    const postWithLog = async () => {
      const log = startLlmCall({
        scene: 'CHAT_ORCH',
        model: model.modelName || model.model,
        apiUrl: model.apiUrl,
        request: body,
      });
      try {
        const resp = await axios.post(model.apiUrl, body, {
          headers: { Authorization: `Bearer ${model.apiKey}`, 'Content-Type': 'application/json' },
          timeout,
          signal,
        });
        log.success({
          httpStatus: resp.status,
          usage: resp.data?.usage
            ? {
                promptTokens: resp.data.usage.prompt_tokens,
                completionTokens: resp.data.usage.completion_tokens,
              }
            : undefined,
          response: resp.data,
        });
        return resp;
      } catch (error) {
        if (signal?.aborted) log.cancelled(error);
        else log.failure(error);
        throw error;
      }
    };
    let response;
    try {
      response = await postWithLog();
    } catch (error: any) {
      throwIfCancelled(signal);
      if (isCancelled(error, signal)) throw error;
      // 部分网关不支持 response_format，去掉后再试一次
      delete body.response_format;
      throwIfCancelled(signal);
      response = await postWithLog();
    }
    return {
      content: String(response.data?.choices?.[0]?.message?.content ?? ''),
      usage: response.data?.usage
        ? { promptTokens: response.data.usage.prompt_tokens, completionTokens: response.data.usage.completion_tokens }
        : undefined,
    };
  }

  /** 流式调用聊天模型 */
  private async streamModel(
    model: any,
    messages: Array<{ role: string; content: string }>,
    temperature: number,
    maxTokens: number,
    signal: AbortSignal | undefined,
    onDelta: (text: string) => void,
    onContent?: (content: string) => void,
  ): Promise<{ content: string; usage?: { promptTokens?: number; completionTokens?: number } }> {
    const body: Record<string, any> = {
      model: model.model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    };
    const log = startLlmCall({
      scene: 'CHAT_ORCH',
      model: model.modelName || model.model,
      apiUrl: model.apiUrl,
      request: body,
    });
    try {
      const response = await axios.post(model.apiUrl, body, {
        headers: { Authorization: `Bearer ${model.apiKey}`, 'Content-Type': 'application/json' },
        responseType: 'stream',
        timeout: 120000,
        signal,
      });

      const stream = response.data as NodeJS.ReadableStream;
      let content = '';
      let usage: { promptTokens?: number; completionTokens?: number } | undefined;
      let buffer = '';

      await new Promise<void>((resolve, reject) => {
        const handleLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) return;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') return;
          try {
            const json = JSON.parse(payload);
            const delta = json?.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta) {
              content += delta;
              onDelta(delta);
              onContent?.(content);
            }
            if (json?.usage) {
              usage = {
                promptTokens: json.usage.prompt_tokens,
                completionTokens: json.usage.completion_tokens,
              };
            }
          } catch {
            // 单个分片解析失败不影响整体
          }
        };
        stream.on('data', (chunk: Buffer | string) => {
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) handleLine(line);
        });
        stream.on('end', () => {
          if (buffer) handleLine(buffer);
          resolve();
        });
        stream.on('error', (error: any) => reject(error));
      });

      if (!content.trim()) throw new Error('模型没有返回有效内容，请重试');
      log.success({ httpStatus: response.status, usage, response: content });
      return { content, usage };
    } catch (error) {
      if (signal?.aborted) log.cancelled(error);
      else log.failure(error);
      throw error;
    }
  }

  /** 直接文本也按小块推给前端，保持流式观感 */
  private streamText(text: string, handlers: ChatStreamHandlers, signal?: AbortSignal) {
    const chunkSize = 24;
    for (let index = 0; index < text.length; index += chunkSize) {
      throwIfCancelled(signal);
      handlers.onDelta?.(text.slice(index, index + chunkSize));
    }
  }

  /**
   * 解析「第 N 笔结束」这类纯指令
   *
   * 为什么只认纯指令：用户也可能说「第 2 笔结束了，另外再做一笔 26.5*800」，
   * 这种混合语义交给大模型更稳；这里只处理「就一句话让某笔收工」的场景，
   * 匹配不上就原样交回原有链路，行为不变。
   */
  private parseCloseCommand(text: string): { all: boolean; indexes: number[] } | null {
    const compact = String(text ?? '').replace(/[\s,，。！!？?：:；;]/g, '');
    if (!compact || compact.length > 20) return null;
    const verb = '(?:结束|平了|平仓|撤了|撤销|取消|关了|关闭|不做了|没做|作废)';
    // 全部结束：两笔都结束 / 全部结束 / 都关了吧
    if (new RegExp(`^(?:把|将)?(?:这|那)?(?:两笔|三笔|全部|全都|所有|都|它们?)(?:条件单)?(?:都|全)?${verb}(?:了|掉)?(?:吧|啊)?$`).test(compact)) {
      return { all: true, indexes: [] };
    }
    const matched = compact.match(new RegExp(`^(?:把|将)?(?:第)?([0-9一二三四五六七八九十两、和]+)(?:笔|条)?(?:都|全)?${verb}(?:了|掉)?(?:吧|啊)?$`));
    if (!matched) return null;
    const nums = matched[1]
      .split(/[、和]/)
      .flatMap((part) => part.match(/[0-9]+|[一二三四五六七八九十两]/g) ?? [])
      .map(cnNumber)
      .filter((n) => n > 0);
    const all = /都|全/.test(compact.replace(matched[1], ''));
    if (!nums.length && !all) return null;
    return { all, indexes: [...new Set(nums)] };
  }

  /**
   * 「第 N 笔结束」→ 直接结束对应的未完成条件单（ABANDONED），并立刻给出新的对账结论
   *
   * 返回 null 表示不是这类指令，调用方继续走原有链路。
   */
  private async tryHandleCloseCommand(params: {
    userId: number;
    conv: any;
    assistant: any;
    question: string;
    started: number;
    handlers: ChatStreamHandlers;
    model: any;
    signal?: AbortSignal;
  }): Promise<ChatAskResult | null> {
    const { userId, conv, assistant, question, started, handlers, model, signal } = params;
    const parsed = this.parseCloseCommand(question);
    if (!parsed) return null;

    // 找到最近一条还生效的持股变动询问：股票、复盘日、以及「第 N 笔」的顺序都记在上面
    const recent = await chatService.getConversation(userId, conv.uuid, 50).catch(() => null);
    const messages: any[] = recent?.messages ?? [];
    const inquiry = [...messages].reverse().find((item: any) => {
      const proactive = item?.orchestration?.proactive;
      return proactive?.kind === 'holdingChange' && proactive?.invalidated !== true;
    });
    if (!inquiry) return null;

    const proactive = inquiry.orchestration.proactive;
    const stockCode = String(proactive.stockCode ?? '').trim();
    const tradeDate = String(proactive.tradeDate ?? '').trim();
    if (!/^\d{6}$/.test(stockCode) || !/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return null;

    const stored: any[] = Array.isArray(proactive.openRecords) && proactive.openRecords.length
      ? proactive.openRecords
      : await this.listOpenDoTRecords(userId, stockCode, tradeDate);
    if (!stored.length) return null;

    const picked: Array<{ index: number; record: any }> = parsed.all
      ? stored.map((record, index) => ({ index: index + 1, record }))
      : parsed.indexes
        .filter((index) => index <= stored.length)
        .map((index) => ({ index, record: stored[index - 1] }));

    const closedLabels: string[] = [];
    const failures: string[] = [];
    for (const item of picked) {
      throwIfCancelled(signal);
      try {
        await doTRecordService.closeRecord(userId, Number(item.record.id), {});
        closedLabels.push(
          `第 ${item.index} 笔（${item.record.direction === 'BUY_FIRST' ? '正T' : '反T'} `
          + `${Number(item.record.openPrice).toFixed(2)} × ${item.record.openQty} 股）`,
        );
      } catch (error: any) {
        failures.push(`第 ${item.index} 笔：${error?.message || '结束失败'}`);
      }
    }

    let content: string;
    if (!closedLabels.length) {
      content = failures.length
        ? `没能结束：${failures.join('；')}。`
        : `现在只有 ${stored.length} 笔未完成的条件单，你说的编号不在里面。`;
      content += '\n' + stored.map((record, index) => (
        `${index + 1}. ${record.direction === 'BUY_FIRST' ? '正T' : '反T'} `
        + `${Number(record.openPrice).toFixed(2)} × ${record.openQty} 股（剩余 ${record.remainingQty} 股）`
      )).join('\n');
    }

    // 结束做T会改持股口径：重算对账 + 作废旧询问，再给一条新的结论
    await holdingReconcileService.refresh(userId, stockCode, tradeDate).catch(() => null);
    await chatService.invalidateHoldingChangeInquiry(userId, stockCode, tradeDate).catch(() => 0);

    let orchestration: Record<string, any> = {
      usedWorkflow: true,
      route: { type: 'chat', targetKey: null, args: {} },
    };

    if (closedLabels.length) {
      const context = await this.resolveHoldingInquiryContext(userId, tradeDate, stockCode);
      content = `已结束${closedLabels.join('、')}。`;
      if (failures.length) content += `\n另外还有 ${failures.length} 笔没结束成功：${failures.join('；')}。`;
      if (!context) {
        content += '\n现在没有未完成的条件单，持股已对平，不用再处理。';
        orchestration.pipeline = this.appendPipelineResult(orchestration, content);
      } else {
        content += '\n\n' + await this.buildInquiryText(userId, context, signal);
        orchestration = {
          ...orchestration,
          pipeline: this.appendPipelineResult(orchestration, content),
          proactive: {
            kind: 'holdingChange',
            stockCode,
            stockName: context.stockName,
            securityType: context.securityType,
            tradeDate,
            prevQty: context.baselineQty,
            currentQty: context.currentQty,
            baselineQty: context.baselineQty,
            expectedQty: context.expectedQty,
            openAdjust: context.openAdjust,
            deltaQty: context.deltaQty,
            direction: context.direction,
            avgPrice: context.avgPrice,
            suggestedQty: context.suggestedQty,
            availableCash: null,
            residualQty: context.residualQty,
            openRecords: context.openRecords,
            reviewUuid: null,
          },
        };
      }
    }

    const durationMs = Date.now() - started;
    this.streamText(content, handlers, handlers.signal);
    throwIfCancelled(signal);
    await chatService.finalize(assistant.uuid, Number(conv.id), {
      content,
      status: 'success',
      durationMs,
      contextSummary: { route: 'chat', targetKey: 'holdingCloseCommand' },
      model,
      orchestrationJson: orchestration,
      routeType: 'chat',
      routeKey: 'chat_holding_close',
    });

    logger.info(
      `[chat-orchestrator] 结束条件单指令 user=${userId} stock=${stockCode} closed=${closedLabels.length} `
      + `indexes=${picked.map((item) => item.index).join(',') || '-'}`,
    );

    return {
      conversationUuid: conv.uuid,
      messageUuid: assistant.uuid,
      content,
      status: 'success',
      durationMs,
      modelName: model?.modelName,
    };
  }

  /** 询问文案：优先走 chat_new_trade_inquiry_v1（纯规则），失败时退化成纯数字文案 */
  private async buildInquiryText(userId: number, context: Record<string, any>, signal?: AbortSignal): Promise<string> {
    try {
      const outcome = await runWorkflow({
        workflowKey: 'chat_new_trade_inquiry_v1',
        userId,
        triggerType: 'API',
        input: { ...context },
        signal,
      });
      const text = String((outcome?.output as any)?.content ?? '').trim();
      if (text) return text;
    } catch (error: any) {
      throwIfCancelled(signal);
      if (isCancelled(error, signal)) throw error;
      logger.warn(`[chat-orchestrator] 询问文案生成失败: ${error?.message || error}`);
    }
    const sign = (value: number) => `${value > 0 ? '+' : ''}${value}`;
    return `基数 ${context.baselineQty} 股 → 实际 ${context.currentQty} 股，差额 ${sign(context.deltaQty)} 股；`
      + `未回做T ${sign(context.openAdjust)} 股，还有 ${Math.abs(context.residualQty)} 股没说明。`;
  }

  /**
   * 个人复盘：持股数量较上一交易日变动 → 聊天窗主动询问（多笔登记闭环）
   *
   * 新口径（对账驱动）：
   *   1) 页面先跑 stock_reconcile_v1，把「上一快照 + 已登记做T」与最新持股的差额落库；
   *   2) 失衡时调用本方法，用 chat_new_trade_inquiry_v1 生成总结文案（不带确认卡）；
   *   3) 用户回复「做T N笔 ...」后由 chat_master_v1 v4 解析成多笔并渲染 N 张表单；
   *   4) 确认落库后写节点按新记录重跑对账（holdingReconcileService.refresh），
   *      对不上就如实留在 UNBALANCED，下次进页面按新差额再问一次。
   *
   * 去重（不再依赖 approval）：
   *   - 总结消息之后没有用户消息 → 复用原总结消息（刷新后不重复推送）；
   *   - 已回复且存在待处理做T卡 → 返回 triggered，前端据此恢复多笔确认卡；
   *   - 已回复且无待处理卡 → 视为已处理（含回复「不用登记」），不再推送。
   */
  async promptHoldingChange(params: {
    userId: number;
    conversationUuid?: string;
    tradeDate: string;
    stockCode: string;
    stockName?: string;
    reviewUuid?: string;
  }): Promise<{
    triggered: boolean;
    /** true = 已由聊天侧处理，前端不要再回退卖出弹窗 */
    handled: boolean;
    reason?: string;
    conversationUuid?: string;
    messageUuid?: string;
    content?: string;
    confirmation?: any;
  }> {
    const { userId, tradeDate, stockCode } = params;
    const promptEnabled = (await getConfigValue('chat_holding_change_prompt_enabled')).toLowerCase();
    if (promptEnabled === 'false' || promptEnabled === '0') {
      return { triggered: false, handled: false, reason: '持股变动聊天提示已关闭' };
    }

    // 先判断是否真的有失衡/待处理内容，再确保会话存在，避免每次进复盘都新建空会话。
    // 新提示只进入股票专属会话；params.conversationUuid 仅为旧客户端兼容保留，
    // 不再回退写入旧的综合会话，否则不同股票仍会混在一起。
    let conv = await chatService.findLatestStockConversation(userId, stockCode);
    const resolveContext = async () => this.resolveHoldingInquiryContext(userId, tradeDate, stockCode);

    if (!conv) {
      const context = await resolveContext();
      if (!context) return { triggered: false, handled: false, reason: '当日持股数量无变化' };
      conv = await chatService.ensureStockConversation(userId, stockCode, params.stockName || context.stockName);
    }

    const recent = await chatService.getConversation(userId, conv.uuid, 50);
    const messages: any[] = recent.messages || [];

    // 待确认卡优先：卡还挂着就先把卡恢复给用户，避免重复生成一条新的询问。
    // 关键：卡必须属于当前这只股票，否则切股时会把别股的卡捞出来接着做。
    const pendingCard = [...messages].reverse().find((item: any) => {
      if (item.status !== 'waiting_approval') return false;
      if (!item?.orchestration?.confirmation?.approvalId) return false;
      if (item?.orchestration?.confirmation?.toolKey !== WRITE_DOT_TOOL_KEY) return false;
      if (!this.orchestrationMentionsStock(item?.orchestration ?? null, stockCode)) return false;
      // 卡上的交易日（能读到时）必须与本次复盘日一致，避免把隔日的旧卡捞出来继续做
      const cardDate = this.confirmationTradeDate(item?.orchestration ?? null);
      return !cardDate || cardDate === String(tradeDate);
    });
    if (pendingCard) {
      return {
        triggered: true,
        handled: true,
        reason: '该股票当日做T登记待确认',
        conversationUuid: conv.uuid,
        messageUuid: pendingCard.uuid,
        content: pendingCard.content,
        confirmation: pendingCard.orchestration?.confirmation,
      };
    }

    // 当日去重：找最后一条同股同日的持股变动主动消息
    const existingList = messages.filter((item: any) => {
      const proactive = item?.orchestration?.proactive;
      return proactive?.kind === 'holdingChange'
        && proactive?.invalidated !== true
        && String(proactive?.stockCode ?? '') === String(stockCode)
        && String(proactive?.tradeDate ?? '') === String(tradeDate);
    });
    const existing = existingList[existingList.length - 1];
    if (existing) {
      const existingAt = new Date(existing.createdAt).getTime();
      const replied = messages.some(
        (item: any) => item.role === 'user' && new Date(item.createdAt).getTime() > existingAt,
      );
      if (!replied) {
        // 用户还没回复：复用同一条总结消息，刷新/切股回来仍能看到
        return {
          triggered: true,
          handled: true,
          reason: '该股票当日持股变动待回复',
          conversationUuid: conv.uuid,
          messageUuid: existing.uuid,
          content: existing.content,
        };
      }

      // 差额变了说明「上次的询问已经过期」：典型场景是登记完发现仍对不平、
      // 或者把某条做T 记录删掉后持股重新失衡，此时必须按新的差额再问一次。
      const latestReconcile = await holdingReconcileService
        .getLatest(userId, stockCode, tradeDate)
        .catch(() => null);
      const latestResidual = latestReconcile && String(latestReconcile.status) !== 'SKIPPED'
        ? Number(latestReconcile.residualQty)
        : null;
      const previousResidual = Number(existing?.orchestration?.proactive?.residualQty);
      // 老消息可能没记差额，缺失时不判定为过期，避免历史会话被反复追问
      const staleInquiry = latestResidual !== null
        && latestResidual !== 0
        && Number.isFinite(previousResidual)
        && previousResidual !== latestResidual;

      if (!staleInquiry) {
        // 已回复、差额也没变：视为已处理（确认完成 / 回复不用登记）
        return { triggered: false, handled: true, reason: '该股票当日持股变动已处理' };
      }
      logger.info(
        `[chat-orchestrator] 持股差额变化，重新询问 stock=${stockCode} date=${tradeDate} `
        + `old=${previousResidual} new=${latestResidual}`,
      );
    }

    // 组装询问上下文：优先对账结果（更贴合新口径），缺失时回退旧检测
    const context = await resolveContext();
    if (!context) return { triggered: false, handled: false, reason: '当日持股数量无变化' };

    const inquiryKey = (await getConfigValue('chat_new_trade_inquiry_workflow_key')) || 'chat_new_trade_inquiry_v1';
    const started = Date.now();
    let inquiryOut: Record<string, any> = {};
    let runId = 0;
    let runStatus = 'FAILED';
    try {
      const outcome = await runWorkflow({
        workflowKey: inquiryKey,
        userId,
        triggerType: 'API',
        bizKey: conv.uuid,
        input: { ...context },
      });
      runId = Number(outcome.runId) || 0;
      runStatus = String(outcome.status);
      if (outcome.status === 'SUCCESS' || outcome.status === 'PARTIAL') {
        inquiryOut = (outcome.output ?? {}) as Record<string, any>;
      } else {
        logger.warn(`[chat-orchestrator] 新增交易询问流程未成功: ${outcome.errorMessage || outcome.status}`);
      }
    } catch (error: any) {
      logger.warn(`[chat-orchestrator] 新增交易询问流程异常: ${error?.message || error}`);
    }

    const absResidual = Math.abs(context.residualQty);
    const sign = (value: number) => `${value > 0 ? '+' : ''}${value}`;
    const fallbackContent = `检测到 ${context.stockName}（${context.stockCode}）${tradeDate} 持股和基数对不上：`
      + `基数 ${context.baselineQty} 股 → 实际 ${context.currentQty} 股，差额 ${sign(context.deltaQty)} 股；`
      + `未回做T ${sign(context.openAdjust)} 股，还有 ${absResidual} 股没说明。\n`
      + `请回复这 ${absResidual} 股怎么做、做几笔，例如：做T 0.882*5800。不是做T 请回复「不用登记」。`;
    const content = String(inquiryOut.content ?? '').trim() || fallbackContent;

    const agent = await chatService.resolveAgent();
    const model = await chatService.resolveModel();
    const assistant = await chatService.createAssistantMessage(userId, Number(conv.id), agent, model);

    const orchestration: Record<string, any> = {
      usedWorkflow: true,
      workflow: { workflowKey: inquiryKey, runId, status: runStatus },
      route: { type: 'chat', targetKey: null, args: {} },
      proactive: {
        kind: 'holdingChange',
        stockCode: context.stockCode,
        stockName: context.stockName,
        securityType: context.securityType,
        tradeDate,
        prevQty: context.prevQty,
        currentQty: context.currentQty,
        // 对账口径：基数 + 未完成做T = 应有；deltaQty 保留为「实际 − 基数」
        baselineQty: context.baselineQty,
        expectedQty: context.expectedQty,
        openAdjust: context.openAdjust,
        deltaQty: context.currentQty - context.baselineQty,
        direction: inquiryOut.direction ?? context.direction,
        avgPrice: context.avgPrice,
        suggestedQty: inquiryOut.suggestedQty ?? context.suggestedQty,
        availableCash: inquiryOut.availableCash ?? null,
        residualQty: context.residualQty,
        // 「第 N 笔」的编号来源：用户回「第2笔结束」时按这个顺序解析
        openRecords: context.openRecords,
        reviewUuid: params.reviewUuid ?? null,
      },
    };

    await chatService.finalize(assistant.uuid, Number(conv.id), {
      content,
      status: 'success',
      durationMs: Date.now() - started,
      contextSummary: { route: 'chat', targetKey: inquiryKey },
      model,
      orchestrationJson: orchestration,
      routeType: 'chat',
      routeKey: inquiryKey,
    });

    return {
      triggered: true,
      handled: true,
      conversationUuid: conv.uuid,
      messageUuid: assistant.uuid,
      content,
    };
  }

  /**
   * 判断一条消息的编排信息是否属于指定股票。
   * 做T 确认卡的股票代码可能在 route.args.records[]、route.args.stockCode、
   * proactive.stockCode 或确认草稿里，全部兼容。
   */
  /** 从确认卡草稿里取交易日（取不到返回空串，表示不做日期校验） */
  private confirmationTradeDate(orch: Record<string, any> | null): string {
    const o = orch ?? {};
    const confirmation = o?.confirmation ?? {};
    const draft = confirmation?.draft ?? confirmation?.params ?? null;
    const rows: any[] = Array.isArray(draft?.records)
      ? draft.records
      : (draft && typeof draft === 'object' ? [draft] : []);
    const routeRecords = o?.route?.args?.records;
    if (Array.isArray(routeRecords)) rows.push(...routeRecords);
    for (const row of rows) {
      const matched = String(row?.openTime ?? '').match(/^(\d{4}-\d{2}-\d{2})/);
      if (matched) return matched[1];
    }
    return '';
  }

  private orchestrationMentionsStock(orch: Record<string, any> | null, stockCode: string): boolean {
    const target = String(stockCode ?? '').trim();
    if (!/^\d{6}$/.test(target)) return false;
    const o = orch ?? {};
    const codes: string[] = [];
    const push = (v: any) => {
      const s = String(v ?? '').trim();
      if (/^\d{6}$/.test(s)) codes.push(s);
    };
    push(o?.proactive?.stockCode);
    push(o?.route?.args?.stockCode);
    const records = o?.route?.args?.records;
    if (Array.isArray(records)) records.forEach((r: any) => push(r?.stockCode));
    const draft = o?.confirmation?.draft ?? o?.confirmation?.params;
    if (draft && typeof draft === 'object') {
      push(draft.stockCode);
      if (Array.isArray(draft.records)) draft.records.forEach((r: any) => push(r?.stockCode));
    }
    return codes.includes(target);
  }

  /**
   * 切换个股时作废「上一只股票」遗留的待确认做T卡与主动询问。
   *
   * 为什么要显式作废：
   *   - 聊天会话全局共用，卡片恢复只看 waiting_approval 不看股票 → 切股会串单；
   *   - 审批可能已超时（EXPIRED）但消息仍是 waiting_approval，只靠审批超时清不掉卡片。
   * 本方法把该股的待确认卡收敛成 cancelled（历史留痕不删），并给主动询问打
   * invalidated 标记，让去重不再认为「已处理」——切回来时重新询问、重新输入。
   */
  async invalidatePendingForStock(params: {
    userId: number;
    conversationUuid?: string;
    stockCode: string;
  }): Promise<{ cancelled: number; inquiryInvalidated: number }> {
    const { userId, stockCode } = params;
    if (!/^\d{6}$/.test(stockCode)) return { cancelled: 0, inquiryInvalidated: 0 };

    // 股票会话优先按 stock_code 定位；旧前端只传当前综合会话 uuid 时仍兼容原路径。
    const latestStockConv = await chatService.findLatestStockConversation(userId, stockCode).catch(() => null);
    const conversationUuid = latestStockConv?.uuid || params.conversationUuid;
    if (!conversationUuid) return { cancelled: 0, inquiryInvalidated: 0 };
    const conv = await chatService.getConversationMeta(userId, conversationUuid);
    if (!conv) return { cancelled: 0, inquiryInvalidated: 0 };

    const recent = await chatService.getConversation(userId, conversationUuid, 50);
    const messages: any[] = recent.messages || [];
    let cancelled = 0;

    for (const item of messages) {
      if (item.role !== 'assistant' || item.status !== 'waiting_approval') continue;
      const orch = this.safeParse(item.orchestration) ?? {};
      if (!this.orchestrationMentionsStock(orch, stockCode)) continue;

      const confirmation = orch.confirmation ?? {};
      const approvalId = Number(confirmation.approvalId);
      if (approvalId) {
        if (confirmation.kind === 'workflow') {
          try {
            const approval = await aiWorkflowApprovalService.getById(approvalId);
            if (approval?.status === 'PENDING') {
              await aiWorkflowApprovalService.decide(
                approvalId,
                { id: Number(userId), role: '' },
                'REJECT',
                '切换股票，作废未确认的做T登记',
              );
              await resumeRunAndAncestors(approval.runId).catch(() => null);
            }
          } catch (error: any) {
            logger.warn(`[chat-orchestrator] 切股作废审批失败 id=${approvalId}: ${error?.message || error}`);
          }
        } else {
          await chatWriteActionService.reject(userId, approvalId).catch(() => null);
        }
      }

      await chatService.updateMessageOrchestration(userId, String(item.uuid), {
        content: '已作废：切换股票后未确认的做T登记，请重新输入',
        status: 'cancelled',
        orchestrationJson: {
          ...orch,
          confirmation: { ...confirmation, status: 'cancelled' },
          cancelledReason: 'SWITCH_STOCK',
        },
      });
      cancelled += 1;
    }

    // 该股主动询问打失效标记：切回来时不再复用旧卡，重新发一条询问
    let inquiryInvalidated = 0;
    for (const item of messages) {
      const orch = this.safeParse(item.orchestration) ?? {};
      const proactive = orch.proactive;
      if (proactive?.kind !== 'holdingChange') continue;
      if (String(proactive.stockCode ?? '') !== String(stockCode)) continue;
      if (proactive.invalidated) continue;
      await chatService.updateMessageOrchestration(userId, String(item.uuid), {
        orchestrationJson: { ...orch, proactive: { ...proactive, invalidated: true } },
      });
      inquiryInvalidated += 1;
    }

    if (cancelled || inquiryInvalidated) {
      logger.info(`[chat-orchestrator] 切股作废 user=${userId} stock=${stockCode} cards=${cancelled} inquiries=${inquiryInvalidated}`);
    }
    return { cancelled, inquiryInvalidated };
  }

  /**
   * 当前未完成的条件单（未平仓做T），顺序即询问文案里的「第 1 笔 / 第 2 笔」
   *
   * 为什么按 open_time 升序：用户是按登记先后认笔数的，按 id/时间倒序会让编号每天乱跳。
   * 已转基数的记录不算（它们已经并入基数，不再是被挂起的条件单）。
   */
  private async listOpenDoTRecords(userId: number, stockCode: string, tradeDate: string) {
    const rows = await getDb()
      .select({
        id: intradayTRecords.id,
        direction: intradayTRecords.direction,
        openPrice: intradayTRecords.openPrice,
        openQty: intradayTRecords.openQty,
        closeQty: intradayTRecords.closeQty,
        openTime: intradayTRecords.openTime,
      })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.stockCode, stockCode),
        isNull(intradayTRecords.deletedAt),
        isNull(intradayTRecords.baselineConvertedAt),
        inArray(intradayTRecords.status, ['OPEN', 'PARTIAL']),
        lte(intradayTRecords.tradeDate, new Date(`${tradeDate}T23:59:59`)),
        // 网格交易没有定量、不计入做T数，不列为「挂着的条件单」（避免被「第N笔结束」误操作）
        or(isNull(intradayTRecords.triggerMode), ne(intradayTRecords.triggerMode, 'GRID')),
      ))
      .orderBy(asc(intradayTRecords.openTime), asc(intradayTRecords.id));

    return rows.map((row) => {
      const openQty = Number(row.openQty) || 0;
      const closeQty = Number(row.closeQty) || 0;
      return {
        id: Number(row.id),
        direction: String(row.direction),
        openPrice: Number(row.openPrice) || 0,
        openQty,
        closeQty,
        remainingQty: Math.max(0, openQty - closeQty),
        openTime: formatLocalDateTime(row.openTime) ?? '',
      };
    });
  }

  /**
   * 组装「新增交易询问」入参：对账结果优先，旧持股变动检测兜底
   * 返回 null 表示既无失衡也无净变动。
   */
  private async resolveHoldingInquiryContext(
    userId: number,
    tradeDate: string,
    stockCode: string,
  ): Promise<{
    stockCode: string;
    stockName: string;
    securityType: string;
    tradeDate: string;
    prevQty: number;
    currentQty: number;
    tBuyQty: number;
    tSellQty: number;
    /** 基数余额（对账基准） */
    baselineQty: number;
    /** 未完成做T净额（正=多、负=少） */
    openAdjust: number;
    /** 差额 = 实际 − 基数（总变动） */
    deltaQty: number;
    /** 基数 + 未完成做T（仅展示） */
    expectedQty: number;
    /** 未说明 = 差额 − 未完成做T */
    residualQty: number;
    /** 当前未完成的条件单（顺序即「第N笔」的编号） */
    openRecords: Array<{
      id: number;
      direction: string;
      openPrice: number;
      openQty: number;
      closeQty: number;
      remainingQty: number;
      openTime: string;
    }>;
    direction: string | null;
    avgPrice: number;
    sellableQty: number;
    suggestedQty: number;
  } | null> {
    const hint = await doTHoldingChangeHintService
      .getHoldingChangeHint(userId, tradeDate, stockCode)
      .catch(() => null);
    const reconcile = await holdingReconcileService
      .getLatest(userId, stockCode, tradeDate)
      .catch(() => null);

    // 判定口径：只有「欠仓」（实际比「基数+做T」少）才发问；
    // 多仓按加仓处理放行，不主动打扰（见 docs/system/DOT-EXPIRY-RECONCILE-PLAN.md 2.3）。
    // 这里再加 residualQty < 0 是历史数据的双重保险：老库里可能残留 UNBALANCED 且 residual > 0。
    if (reconcile && String(reconcile.status) === 'UNBALANCED' && Number(reconcile.residualQty) < 0) {
      const resultJson = (reconcile.resultJson ?? {}) as Record<string, any>;
      const residualQty = Number(reconcile.residualQty);
      const absResidual = Math.abs(residualQty);
      const securityType = String(resultJson.securityType || hint?.securityType || 'STOCK');
      // 示例价：优先操作记录均价，其次当日现价（没有快照差值时 hint 会是空）
      const avgPrice = Number(hint?.avgPrice ?? 0) || Number(resultJson.current?.latestPrice ?? 0) || 0;
      const baselineQty = Number(
        resultJson.baseline?.shareBalance ?? reconcile.prevQty ?? 0,
      );
      const openRecords = await this.listOpenDoTRecords(userId, stockCode, tradeDate);
      return {
        stockCode,
        stockName: String(reconcile.stockName || hint?.stockName || stockCode),
        securityType,
        tradeDate,
        prevQty: baselineQty,
        currentQty: Number(reconcile.currentQty ?? 0),
        tBuyQty: Number(reconcile.tBuyQty ?? 0),
        tSellQty: Number(reconcile.tSellQty ?? 0),
        baselineQty,
        openAdjust: Number(resultJson.tRecords?.openAdjust ?? 0),
        openRecords,
        deltaQty: Number(resultJson.deltaQty ?? (Number(reconcile.currentQty ?? 0) - baselineQty)),
        expectedQty: Number(reconcile.expectedQty ?? 0),
        residualQty,
        direction: residualQty > 0 ? 'BUY_FIRST' : 'SELL_FIRST',
        avgPrice,
        sellableQty: Number(hint?.sellableQty ?? absResidual),
        suggestedQty: Number(hint?.suggestedQty ?? absResidual),
      };
    }

    // 对账不可用（没有基数 / 工作流失败）时不再回退「上一快照差值」口径：
    // 那套口径和基数口径会给出两个不同的差额，用户只会更懵；宁可这次不问。
    logger.info(
      `[chat-orchestrator] 无可用对账结果，跳过持股询问 stock=${stockCode} date=${tradeDate} `
      + `status=${reconcile?.status ?? 'none'}`,
    );
    return null;
  }

  /**
   * 确认/取消待办
   *
   * 两种来源：
   *   1) 聊天写接口确认单（ai_chat_confirmations.id，kind=chat 或缺省）：按 formSchema 回填后直接落库；
   *   2) 总工作流子流程的 approval（ai_workflow_approvals.id，kind=workflow）：
   *      确认后先续跑子 run，再沿 parent_run_id 续跑父 run，最终结果写回同一条 assistant 消息。
   */
  async confirm(params: {
    userId: number;
    conversationUuid: string;
    messageUuid: string;
    approvalId: number;
    action: 'approve' | 'reject';
    comment?: string;
    payload?: any;
    kind?: 'chat' | 'workflow';
  }) {
    const { userId, conversationUuid, messageUuid, approvalId, action } = params;
    const db = getDb();
    const conv = await chatService.getConversationMeta(userId, conversationUuid);
    if (!conv) throw new Error('会话不存在或已删除');

    const [message] = await db
      .select({ id: chatMessages.id, conversationId: chatMessages.conversationId, orchestrationJson: chatMessages.orchestrationJson })
      .from(chatMessages)
      .where(and(eq(chatMessages.uuid, messageUuid), eq(chatMessages.userId, userId)))
      .limit(1);
    if (!message || Number(message.conversationId) !== Number(conv.id)) throw new Error('消息不存在或不属于当前会话');

    const orchestration = this.safeParse(message.orchestrationJson) ?? {};

    // 总工作流确认卡：直接走 workflow approval 分支，避免与聊天确认单 id 段混淆
    if (params.kind === 'workflow') {
      return await this.confirmWorkflowApproval({
        userId,
        conversationUuid,
        messageUuid,
        approvalId: Number(approvalId),
        action,
        comment: params.comment,
        payload: params.payload,
        orchestration,
      });
    }

    const confirmation = await chatWriteActionService.getById(Number(approvalId));
    // 聊天确认单未命中时按 workflow approval 兜底（兼容未传 kind 的旧前端）
    if (!confirmation) {
      return await this.confirmWorkflowApproval({
        userId,
        conversationUuid,
        messageUuid,
        approvalId: Number(approvalId),
        action,
        comment: params.comment,
        payload: params.payload,
        orchestration,
      });
    }
    if (Number(confirmation.userId) !== Number(userId)) throw new Error('无权确认该操作');

    if (action === 'reject') {
      await chatWriteActionService.reject(userId, confirmation.id);
      const content = '已取消，本次未写入任何记录';
      const nextOrchestration = {
        ...orchestration,
        confirmation: { ...(orchestration.confirmation ?? {}), status: 'cancelled' },
        pipeline: this.appendPipelineResult(orchestration, content),
      };
      await chatService.updateMessageOrchestration(userId, messageUuid, {
        content,
        status: 'cancelled',
        orchestrationJson: nextOrchestration,
      });
      return { status: 'cancelled', content };
    }

    // 写接口自身会做字段/重复笔/可卖底仓等真实校验；对账差额只做落库后的提示，
    // 不再在确认前硬拦截（分次登记、加仓都是合法场景）。
    let result: any;
    try {
      result = await chatWriteActionService.confirm(userId, confirmation.id, params.payload ?? {});
    } catch (error: any) {
      const messageText = error?.message || '执行失败';
      // 只有「参数/业务校验」类错误才允许用户在原卡片上改完重提；
      // 无权、单据不存在、已处理/已过期等状态错误继续按失败收尾，避免刷新后复活旧卡片。
      const nonRetryable = /无权|不存在|已删除|已处理|已超时|已过期|APPROVAL_/.test(messageText);
      const retryable = !nonRetryable && (error?.code === 1001 || error?.code === 2001);
      if (retryable) {
        // 可修正的输入问题：保留确认卡与上次输入，用户改完可在原卡片重提
        await chatService.updateMessageOrchestration(userId, messageUuid, {
          orchestrationJson: {
            ...orchestration,
            confirmation: { ...(orchestration.confirmation ?? {}), draft: params.payload ?? {} },
          },
        }).catch(() => null);
      } else {
        await chatService.updateMessageOrchestration(userId, messageUuid, {
          content: `确认后执行失败：${messageText}`,
          status: 'error',
          errorMessage: messageText,
        });
      }
      throw error;
    }

    const content = this.formatWriteResult(result);
    const nextOrchestration = {
      ...orchestration,
      confirmation: { ...(orchestration.confirmation ?? {}), status: 'approved' },
      pipeline: this.appendPipelineResult(orchestration, content),
      result,
      pending: undefined,
    };
    await chatService.updateMessageOrchestration(userId, messageUuid, {
      content,
      status: 'success',
      orchestrationJson: nextOrchestration,
    });
    return { status: 'success', content, output: result };
  }

  /**
   * 总工作流子流程确认：决定 → 续子 run → 续父链 → 把父 run 最终文本写回消息。
   * 归属校验防止拿到别处 approvalId 就能操作别人的流程。
   */
  private async confirmWorkflowApproval(params: {
    userId: number;
    conversationUuid: string;
    messageUuid: string;
    approvalId: number;
    action: 'approve' | 'reject';
    comment?: string;
    payload?: any;
    orchestration: Record<string, any>;
  }) {
    const {
      userId, conversationUuid, messageUuid, approvalId, action, comment, payload, orchestration,
    } = params;

    const approval = await aiWorkflowApprovalService.getById(approvalId);
    if (!approval) throw new Error('确认单不存在');
    const childRun = await aiWorkflowRunService.getRunById(Number(approval.runId));
    const parentRunId = childRun?.parentRunId == null ? null : Number(childRun.parentRunId);
    const parentRun = parentRunId ? await aiWorkflowRunService.getRunById(parentRunId) : null;
    if (!childRun || !parentRun) throw new Error('该确认单不属于聊天工作流');
    if (Number(parentRun.triggerUserId) !== Number(userId) || String(parentRun.bizKey ?? '') !== String(conversationUuid)) {
      throw new Error('无权确认该操作');
    }

    const actor = { id: Number(userId), role: '' };

    if (action === 'reject') {
      await aiWorkflowApprovalService.decide(approvalId, actor, 'REJECT', comment ?? null);
      // 拒绝同样要续跑：子 run 以 APPROVAL_REJECTED 结束，父 run 随之失败收尾
      await resumeRunAndAncestors(approval.runId).catch(() => null);
      const content = '已取消，本次未写入任何记录';
      await chatService.updateMessageOrchestration(userId, messageUuid, {
        content,
        status: 'cancelled',
        orchestrationJson: {
          ...orchestration,
          confirmation: { ...(orchestration.confirmation ?? {}), status: 'cancelled' },
          pipeline: this.appendPipelineResult(orchestration, content),
        },
      });
      return { status: 'cancelled', content };
    }

    // 可编辑确认卡：先把用户回填的参数写入待办，子流程的 approvalPayload 节点会读取它
    if (payload && typeof payload === 'object' && Object.keys(payload).length) {
      let decisionPayload: any = payload;
      // 多笔登记：带持股变动上下文时，每笔都视为「已发生的买卖」，跳过事前仓位/现金风控
      if (Array.isArray((payload as any).records) && (payload as any).records.length) {
        const parentInput = await aiWorkflowRunService.getRunInput(Number(parentRunId)).catch(() => null);
        if (parentInput && (parentInput as any).holdingChangeContext) {
          decisionPayload = {
            ...payload,
            records: (payload as any).records.map((row: any) => ({ ...row, alreadyExecuted: true })),
          };
        }
      }
      await aiWorkflowApprovalService.setDecisionPayload(approvalId, decisionPayload);
    }

    // 做T 登记：在「消费审批」之前，把写节点要跑的整套校验（批次对账 → 交易日/停牌 →
    // 可卖底仓 → 重复笔）先跑一遍，只校验不落库。
    // 为什么必须在 decide 之前：审批一旦改成 APPROVED 就作废，写节点再报错，用户改完也没法重提
    // （run 1961 的「两笔完全相同」、run 2305 的「可卖底仓不足」都是这么把确认卡烧掉的）。
    if (String(orchestration?.confirmation?.toolKey ?? '') === WRITE_DOT_TOOL_KEY) {
      const hasPayload = Boolean(payload && typeof payload === 'object' && Object.keys(payload).length);
      try {
        const childInput = await aiWorkflowRunService.getRunInput(Number(approval.runId)).catch(() => null);
        // 运行时 import：写 handler 会牵到对账/引擎一侧，静态导入容易踩循环依赖的 TDZ
        const { precheckDotWrite } = await import('../modules/ai-workflow/handlers/dotRecordWrite.handler.js');
        await precheckDotWrite({
          userId: Number(userId),
          runId: Number(approval.runId),
          input: (childInput as Record<string, any> | null) ?? null,
        });
      } catch (error: any) {
        // 卡片保留 + 回写这次填的草稿：刷新页面也能回显上次输入，改完就在原卡片重提
        if (hasPayload) {
          await chatService.updateMessageOrchestration(userId, messageUuid, {
            orchestrationJson: {
              ...orchestration,
              confirmation: { ...(orchestration.confirmation ?? {}), draft: payload },
            },
          }).catch(() => null);
        }
        throw error;
      }
    }
    await aiWorkflowApprovalService.decide(approvalId, actor, 'APPROVE', comment ?? null);
    const resumed = await resumeRunAndAncestors(approval.runId);
    if (resumed.error && !resumed.run) throw new Error(resumed.error);

    const refreshedParent = await aiWorkflowRunService.getRunById(Number(parentRunId));
    const parentStatus = String(refreshedParent?.status ?? '');
    const masterWorkflowKey = String(orchestration.masterWorkflowKey ?? '').trim()
      || await getConfigValue('chat_master_workflow_key');

    // 父链路又挂起在下一个确认节点：把新的确认卡推给前端
    if (parentStatus === 'WAITING_APPROVAL') {
      const nextConfirmation = await this.buildWorkflowConfirmation(
        masterWorkflowKey,
        Number(parentRunId),
        messageUuid,
        { userId },
      );
      const content = '需要你继续确认下一步';
      await chatService.updateMessageOrchestration(userId, messageUuid, {
        content,
        orchestrationJson: { ...orchestration, confirmation: nextConfirmation },
      });
      return { status: 'waiting_approval', content, confirmation: nextConfirmation };
    }

    let content: string;
    let messageStatus: 'success' | 'error';
    if (parentStatus === 'SUCCESS' || parentStatus === 'PARTIAL') {
      const output = await aiWorkflowRunService.getRunFinalOutput(Number(parentRunId));
      content = this.extractWorkflowReply(output) || '已执行完成';
      messageStatus = 'success';
    } else {
      const cleanError = this.cleanWorkflowError(
        String(refreshedParent?.errorMessage || parentStatus || '未知状态'),
      );
      content = `执行失败：${cleanError}`;
      messageStatus = 'error';
    }

    await chatService.updateMessageOrchestration(userId, messageUuid, {
      content,
      status: messageStatus,
      errorMessage: messageStatus === 'error' ? content : null,
      orchestrationJson: {
        ...orchestration,
        confirmation: { ...(orchestration.confirmation ?? {}), status: 'approved' },
        pipeline: this.appendPipelineResult(orchestration, content),
      },
    });
    // 执行失败不能伪装成 code=0：前端会因为「成功」把确认卡关掉，
    // 用户既看不到失败原因，也丢了刚才填的内容。抛回接口层让它变成业务错误，
    // 前端收到非 0 → 弹错误提示 + 保留确认卡（表单里的上次输入原样还在）。
    if (messageStatus === 'error') throw new Error(content.replace(/^执行失败：/, ''));
    return { status: messageStatus, content };
  }

  /**
   * 剥掉引擎层层包装的报错前缀，只留人话部分
   *
   * 典型形态：
   *   "子工作流 chat_dot_confirm_v1 执行失败（runId=1，status=FAILED）：[1001] INVALID_INPUT: 请填写数量"
   * 用户只需要最后那句。最多剥三层，防止异常串套娃。
   */
  private cleanWorkflowError(raw: string): string {
    let text = String(raw ?? '').trim();
    for (let i = 0; i < 3; i += 1) {
      const next = text
        .replace(/^子工作流[^：]*执行失败[^：]*：\s*/, '')
        .replace(/^\[\d+\]\s*[A-Z_]+:\s*/, '')
        .trim();
      if (next === text) break;
      text = next;
    }
    return text || '执行失败';
  }

  /** 从写 handler 结果生成确认后的简短文案 */
  private formatWriteResult(result: any): string {
    const detail: any = result ?? {};
    if (detail && typeof detail === 'object') {
      // 渠道商管理 / 关注事件写节点直接给出人话摘要
      if (typeof detail.message === 'string' && detail.message) return detail.message;
      if (detail.created !== undefined) {
        if (detail.duplicated) return `这批 ${detail.total ?? detail.created} 笔已存在，未重复登记`;
        return `已登记 ${detail.created} 笔做T 记录`;
      }
      if (detail.record) {
        const record = detail.record;
        return `已登记：${record.stockName ?? ''}（${record.stockCode ?? ''}）${record.openQty ?? ''} 股 @ ${record.openPrice ?? ''}`;
      }
    }
    return '已执行完成';
  }

  private safeParse(raw: any): any {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try {
      return JSON.parse(String(raw));
    } catch {
      return null;
    }
  }
}

/** 中文/阿拉伯数字 → 数字（只覆盖「第几笔」会用到的范围） */
function cnNumber(token: string): number {
  const map: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  if (/^\d+$/.test(token)) return Number(token);
  return map[token] ?? 0;
}

export const chatOrchestratorService = new ChatOrchestratorService();
