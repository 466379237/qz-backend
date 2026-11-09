import axios from 'axios';
import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { chatConversations, chatMessages } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { sysConfigService } from './sysConfig.service.js';
import { chatCapabilityRegistry, type ChatCapabilityCatalog } from './chatCapabilityRegistry.service.js';
import { runWorkflow, resumeWorkflowRun } from '../modules/ai-workflow/engine.js';
import type { WorkflowRunOutcome } from '../modules/ai-workflow/types.js';
import { aiWorkflowApprovalService } from './aiWorkflowApproval.service.js';
import { doTChatService } from './doTChat.service.js';
import { chatService } from '../modules/data-analysis/providers/chat.provider.js';
import type { ChatAskResult, ChatStreamHandlers } from '../modules/data-analysis/providers/chat.provider.js';

/**
 * 聊天工作流编排服务
 *
 * 链路：上下文 → 路由大模型（JSON）→ 校验 → 调工作流/工具 → 校验结果 → 组织答复。
 * 开关：chat_orchestration_enabled；关闭时 chat.provider 走原 legacy 链路。
 * 灰度：chat_orchestration_rollout_user_ids 为空=全量，非空按逗号分隔的 userId 命中。
 */

interface ChatServiceLike {
  getConversationMeta(userId: number, uuid: string): Promise<any>;
  resolveAgent(): Promise<any>;
  resolveModel(): Promise<any>;
  loadAgentSkills(modeId: number): Promise<Array<{ skillName: string; skillKey: string; content: string }>>;
  loadHistory(conversationId: number): Promise<Array<{ role: string; content: string }>>;
  buildSystemContent(agent: any, skills: Array<{ skillName: string; skillKey: string; content: string }>): string;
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

const CHAT_TOOL_BRIDGE_WORKFLOW = 'chat_tool_call_v1';
const DOT_WORKFLOW_KEY = 'dot_register_v1';
/** 渠道商管理聊天工作流（新增/删除渠道商与其下股票） */
const CHANNEL_WORKFLOW_KEY = 'channel_manage_v1';
/** 支持「缺参追问 → 用户补一句继续」的挂起工作流集合 */
const PENDING_WORKFLOW_KEYS = new Set<string>([DOT_WORKFLOW_KEY, CHANNEL_WORKFLOW_KEY]);
const MAX_QUESTION_CHARS = 2000;
const ROUTER_MAX_CAPABILITIES = 40;
const ROUTER_PROMPT_BUDGET = 6000;
const MAX_TOOL_CALLS = 3;
const RESULT_JSON_LIMIT = 8000;

const ROUTER_SYSTEM_PROMPT = `你是聊天消息的意图路由器。
你只能输出一个 JSON 对象，不要输出 Markdown、代码块或任何解释。
可用 route：
- "chat"：闲聊、常识、创作、无法确定意图的问题；
- "tool"：需要实时行情、持仓、板块热度、K线、日历等只读数据；
- "workflow"：需要执行一条已发布工作流（如做T登记、复盘、热点、股票测评等）。
输出结构：
{"route":"chat|workflow|tool","targetKey":"目标 key 或 null","args":{},"calls":[{"toolKey":"key","args":{}}],"reason":"一句话理由","confidence":0.0}
规则：
1. tool 路由的 calls 最多 3 条；单条时也要写进 calls。
2. 只能使用清单中出现的 key，不得编造。
3. 参数用清单里的入参键；没有把握就留空。
4. 无法确定时输出 route="chat"。
5. 用户要登记做T（含股票名/代码 + 做T词或买卖价格数量）时优先 route="workflow"、targetKey="dot_register_v1"。
6. 用户要新增/删除渠道商，或给渠道商新增/删除推荐股票时，route="workflow"、targetKey="channel_manage_v1"，args 可留空（工作流会自行解析用户原话）。`;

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

    await this.persistUserMessage(conv, userId, question);
    const assistant = await chat.createAssistantMessage(userId, Number(conv.id), agent, model);

    handlers.onMeta?.({
      conversationUuid: conv.uuid,
      messageUuid: assistant.uuid,
      agentName: agent.modeName,
      modelName: model.modelName,
    });

    const orchestration: Record<string, any> = {};
    try {
      const pending = await this.loadPendingState(Number(conv.id));
      const catalog = await chatCapabilityRegistry.list();
      const route = pending && PENDING_WORKFLOW_KEYS.has(String(pending.workflowKey))
        ? {
            type: 'workflow',
            targetKey: String(pending.workflowKey),
            args: { text: question, draft: pending.draft, records: pending.records },
            reason: `继续补全上一轮待确认的 ${pending.workflowKey}`,
            confidence: 1,
            calls: [],
          }
        : await this.route(question, history, catalog, model);
      orchestration.route = route;
      handlers.onRoute?.(route);

      const executions = await this.executeRoute(route, userId, question, conv.uuid, handlers);
      orchestration.executions = executions;

      const waiting = executions.find((item) => item.status === 'WAITING_APPROVAL');
      if (waiting) {
        const approval = waiting.runId ? await aiWorkflowApprovalService.findLatestByRun(waiting.runId) : null;
        const rawSummary = approval?.summaryJson ? this.safeParse(approval.summaryJson) : null;
        const summary = rawSummary?.value !== undefined ? rawSummary.value : rawSummary;
        const pendingState = this.buildPendingState(route.targetKey, summary);
        orchestration.confirmation = {
          approvalId: approval?.id ?? null,
          runId: waiting.runId,
          workflowKey: route.targetKey,
          expiresAt: approval?.expiresAt ?? null,
        };
        if (pendingState) orchestration.pending = pendingState;
        const content = approval?.promptText || '需要你确认后继续执行';
        handlers.onConfirm?.({
          approvalId: approval?.id ?? null,
          runId: waiting.runId,
          workflowKey: route.targetKey,
          summary,
          expiresAt: approval?.expiresAt ?? null,
          messageUuid: assistant.uuid,
        });
        handlers.onDelta?.(content);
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

      // 做T 缺参：直接返回追问文案并保存待补全状态，下一轮跳过路由
      const pendingState = this.extractPendingState(route, executions);
      if (pendingState) {
        orchestration.pending = pendingState;
        const content = pendingState.missing?.question || '请补充本次操作需要的信息';
        handlers.onDelta?.(content);
        const durationMs = Date.now() - started;
        await chat.finalize(assistant.uuid, Number(conv.id), {
          content,
          status: 'success',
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
          status: 'success',
          durationMs,
          agentName: agent.modeName,
          modelName: model.modelName,
          contextSummary: { route: route.type, targetKey: route.targetKey },
        };
      }

      const direct = this.extractDirectReply(executions);
      let content = '';
      let usage: { promptTokens?: number; completionTokens?: number } | undefined;
      if (direct) {
        content = direct;
        this.streamText(content, handlers);
      } else {
        const streamed = await this.streamAnswer({
          chat,
          agent,
          model,
          skills,
          history,
          question,
          route,
          executions,
          signal: handlers.signal,
          onDelta: (text) => handlers.onDelta?.(text),
        });
        content = streamed.content;
        usage = streamed.usage;
      }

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
      const message = error?.message || '生成失败，请重试';
      logger.warn(`[chat-orchestrator] 问答失败: ${message}`);
      orchestration.error = message;
      await chat.finalize(assistant.uuid, Number(conv.id), {
        content: '',
        status: 'error',
        durationMs,
        errorMessage: message,
        model,
        orchestrationJson: orchestration,
        routeType: orchestration.route?.type ?? null,
        routeKey: orchestration.route?.targetKey ?? null,
      });
      handlers.onError?.(message);
      throw new Error(message);
    }
  }

  /** 落用户消息 + 会话标题/计数 */
  private async persistUserMessage(conv: any, userId: number, question: string) {
    const db = getDb();
    const userMsgUuid = generateUuid();
    await db.insert(chatMessages).values({
      uuid: userMsgUuid,
      conversationId: Number(conv.id),
      userId,
      role: 'user',
      content: question,
      status: 'success',
    } as any);

    const patch: Record<string, any> = {
      messageCount: Number(conv.messageCount ?? 0) + 1,
      lastMessageAt: new Date(),
    };
    if (!conv.messageCount && (!conv.title || conv.title === '新对话')) {
      patch.title = question.replace(/\s+/g, ' ').slice(0, 20);
    }
    await db.update(chatConversations).set(patch).where(eq(chatConversations.id, Number(conv.id)));
    return userMsgUuid;
  }

  /**
   * 从最近一条助手消息里恢复待补全状态（做T / 渠道商管理）
   *
   * 只认最近一条：挂起状态应由紧随其后的用户发言来补全；
   * 若放大到最近 N 条，历史已处理完的挂起会把后续无关提问也劫持进同一工作流。
   */
  private async loadPendingState(conversationId: number): Promise<any | null> {
    const db = getDb();
    const rows = await db
      .select({ orchestrationJson: chatMessages.orchestrationJson })
      .from(chatMessages)
      .where(and(eq(chatMessages.conversationId, conversationId), eq(chatMessages.role, 'assistant')))
      .orderBy(desc(chatMessages.id))
      .limit(1);
    const parsed = this.safeParse(rows[0]?.orchestrationJson);
    return parsed?.pending?.workflowKey ? parsed.pending : null;
  }

  /** 调用路由大模型并校验结果 */
  private async route(
    question: string,
    history: Array<{ role: string; content: string }>,
    catalog: ChatCapabilityCatalog,
    model: any,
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
      ], 800);
      content = resp.content;
    } catch (error: any) {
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
      return { type: 'tool', targetKey: calls[0].toolKey, args, calls, reason, confidence };
    }
    if (routeType === 'workflow') {
      const key = String(parsed.targetKey ?? '').trim();
      const allowed = catalog.workflows.some((workflow) => workflow.key === key);
      if (!allowed) {
        return { type: 'chat', targetKey: null, args, calls: [], reason, confidence };
      }
      return { type: 'workflow', targetKey: key, args, calls: [], reason, confidence };
    }
    return { type: 'chat', targetKey: null, args, calls: [], reason, confidence };
  }

  /** 能力清单 Prompt（带预算：超限先丢工具 schema，再截断） */
  private buildCatalogText(catalog: ChatCapabilityCatalog): string {
    const limitedWorkflows = catalog.workflows.slice(0, ROUTER_MAX_CAPABILITIES);
    const limitedTools = catalog.tools.slice(0, Math.max(1, ROUTER_MAX_CAPABILITIES - limitedWorkflows.length));
    const build = (withSchema: boolean) => [
      '工作流：',
      ...limitedWorkflows.map((workflow) =>
        `- ${workflow.key} | ${workflow.name} | ${truncate(workflow.description || '无描述', 120)}`),
      '工具：',
      ...limitedTools.map((tool) => {
        const schema = withSchema ? ` | 入参:${truncate(JSON.stringify(tool.inputSchema ?? {}), 400)}` : '';
        return `- ${tool.key} | ${tool.name} | ${truncate(tool.description || '无描述', 120)}${schema}`;
      }),
    ].join('\n');

    let text = build(true);
    if (text.length > ROUTER_PROMPT_BUDGET) text = build(false);
    return truncate(text, ROUTER_PROMPT_BUDGET);
  }

  /** 执行路由结果：工具走通用桥接工作流，工作流直接执行 */
  private async executeRoute(
    route: Record<string, any>,
    userId: number,
    question: string,
    conversationUuid: string,
    handlers: ChatStreamHandlers,
  ): Promise<Array<{ targetKey: string; runId?: number; status: string; output?: any; error?: string }>> {
    if (route.type === 'chat') return [];

    if (route.type === 'tool') {
      const results = [];
      for (const call of route.calls ?? []) {
        const targetKey = String(call.toolKey);
        handlers.onStep?.({ phase: 'execute', targetKey, status: 'running' });
        try {
          const outcome = await runWorkflow({
            workflowKey: CHAT_TOOL_BRIDGE_WORKFLOW,
            userId,
            input: { toolKey: targetKey, params: call.args ?? {} },
            bizKey: conversationUuid,
            triggerType: 'API',
          });
          const status = outcome.status;
          if (status !== 'SUCCESS' && status !== 'PARTIAL') {
            throw new Error(outcome.errorMessage || `工具 ${targetKey} 执行失败`);
          }
          results.push({ targetKey, runId: outcome.runId, status, output: outcome.output });
          handlers.onStep?.({ phase: 'execute', targetKey, status: 'success', runId: outcome.runId, durationMs: outcome.durationMs });
        } catch (error: any) {
          const message = error?.message || `工具 ${targetKey} 执行失败`;
          handlers.onStep?.({ phase: 'execute', targetKey, status: 'failed', error: message });
          results.push({ targetKey, status: 'FAILED', error: message });
        }
      }
      return results;
    }

    const targetKey = String(route.targetKey);
    handlers.onStep?.({ phase: 'execute', targetKey, status: 'running' });
    try {
      const input: Record<string, any> = { question, text: question, ...(route.args ?? {}) };
      const outcome: WorkflowRunOutcome = await runWorkflow({
        workflowKey: targetKey,
        userId,
        input,
        bizKey: conversationUuid,
        triggerType: 'API',
      });
      const status = outcome.status;
      if (status === 'SUCCESS' || status === 'PARTIAL') {
        handlers.onStep?.({ phase: 'execute', targetKey, status: 'success', runId: outcome.runId, durationMs: outcome.durationMs });
      } else if (status !== 'WAITING_APPROVAL') {
        handlers.onStep?.({ phase: 'execute', targetKey, status: 'failed', runId: outcome.runId, error: outcome.errorMessage || '' });
      }
      return [{
        targetKey,
        runId: outcome.runId,
        status,
        output: outcome.output,
        error: status === 'FAILED' ? (outcome.errorMessage || '工作流执行失败') : undefined,
      }];
    } catch (error: any) {
      const message = error?.message || `工作流 ${targetKey} 执行失败`;
      handlers.onStep?.({ phase: 'execute', targetKey, status: 'failed', error: message });
      return [{ targetKey, status: 'FAILED', error: message }];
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
    );
    return resp;
  }

  /** 非流式调用（路由用） */
  private async callModelOnce(
    model: any,
    messages: Array<{ role: string; content: string }>,
    maxTokens: number,
  ): Promise<{ content: string; usage?: { promptTokens?: number; completionTokens?: number } }> {
    const timeout = Number(model.timeout) > 0 ? Math.min(Number(model.timeout), 60000) : 30000;
    const body: Record<string, any> = {
      model: model.model,
      messages,
      temperature: 0.1,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
    };
    let response;
    try {
      response = await axios.post(model.apiUrl, body, {
        headers: { Authorization: `Bearer ${model.apiKey}`, 'Content-Type': 'application/json' },
        timeout,
      });
    } catch (error: any) {
      // 部分网关不支持 response_format，去掉后再试一次
      delete body.response_format;
      response = await axios.post(model.apiUrl, body, {
        headers: { Authorization: `Bearer ${model.apiKey}`, 'Content-Type': 'application/json' },
        timeout,
      });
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
  ): Promise<{ content: string; usage?: { promptTokens?: number; completionTokens?: number } }> {
    const response = await axios.post(model.apiUrl, {
      model: model.model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    }, {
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
    return { content, usage };
  }

  /** 直接文本也按小块推给前端，保持流式观感 */
  private streamText(text: string, handlers: ChatStreamHandlers) {
    const chunkSize = 24;
    for (let index = 0; index < text.length; index += chunkSize) {
      handlers.onDelta?.(text.slice(index, index + chunkSize));
    }
  }

  /** 从工作流输出里提取待补全状态 */
  private buildPendingState(workflowKey: string, summary: any): any | null {
    if (!summary || workflowKey !== DOT_WORKFLOW_KEY) return null;
    const status = String(summary.status ?? summary.dotParse?.status ?? '');
    if (status !== 'need_more') return null;
    return {
      workflowKey,
      draft: summary.draft ?? summary.dotParse?.draft ?? null,
      records: summary.records ?? summary.dotParse?.records ?? [],
      missing: summary.missing ?? summary.dotParse?.missing ?? null,
      candidates: summary.candidates ?? summary.dotParse?.candidates ?? [],
    };
  }

  /** 执行结果里出现 need_more 时，保存待补全状态（做T / 渠道商管理） */
  private extractPendingState(route: Record<string, any>, executions: Array<{ output?: any }>): any | null {
    const workflowKey = String(route.targetKey ?? '');
    if (!PENDING_WORKFLOW_KEYS.has(workflowKey)) return null;
    for (const execution of executions) {
      const output = execution?.output ?? {};
      if (String(output?.status ?? '') !== 'need_more') continue;
      if (workflowKey === CHANNEL_WORKFLOW_KEY) {
        return {
          workflowKey,
          // 带上动作与已识别实体，下一句只补充缺失信息即可继续
          draft: { action: output.action ?? null, params: output.params ?? {} },
          records: [],
          missing: { question: String(output.reply ?? '请补充本次操作需要的信息') },
          candidates: [],
        };
      }
      return {
        workflowKey: DOT_WORKFLOW_KEY,
        draft: output.draft ?? null,
        records: output.records ?? [],
        missing: output.missing ?? null,
        candidates: output.candidates ?? [],
      };
    }
    return null;
  }

  /**
   * 确认/取消（做T 卡片或通用确认卡片）
   */
  async confirm(params: {
    userId: number;
    conversationUuid: string;
    messageUuid: string;
    approvalId: number;
    action: 'approve' | 'reject';
    comment?: string;
    payload?: any;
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

    const approval = await aiWorkflowApprovalService.getById(Number(approvalId));
    if (!approval) throw new Error('确认单不存在');
    if (approval.requestedBy !== Number(userId)) throw new Error('无权确认该操作');

    const orchestration = this.safeParse(message.orchestrationJson) ?? {};
    const actor = { id: Number(userId), role: '' };

    if (action === 'reject') {
      await aiWorkflowApprovalService.decide(approval.id, actor, 'REJECT', params.comment ?? null);
      try {
        await resumeWorkflowRun(approval.runId);
      } catch (error: any) {
        // 拒绝后 run 以 APPROVAL_REJECTED 结束属于预期
        if (String(error?.errorCode ?? '') !== 'APPROVAL_REJECTED') {
          logger.warn(`[chat-orchestrator] 拒绝后 resume 失败（按已取消处理）: ${error?.message || error}`);
        }
      }
      const content = '已取消，本次未写入任何记录';
      const nextOrchestration = {
        ...orchestration,
        confirmation: { ...(orchestration.confirmation ?? {}), status: 'cancelled' },
      };
      await chatService.updateMessageOrchestration(userId, messageUuid, {
        content,
        status: 'cancelled',
        orchestrationJson: nextOrchestration,
      });
      return { status: 'cancelled', content };
    }

    // approve：做T 允许带最终草稿，先按同一算价内核再校验一次
    if (params.payload && approval.workflowKey === DOT_WORKFLOW_KEY) {
      const preview = await doTChatService.previewDraft(Number(userId), params.payload);
      if (!preview?.feasible) {
        throw new Error(preview?.reason || '当前做T 方案不可行，请调整后再确认');
      }
      await aiWorkflowApprovalService.setDecisionPayload(approval.id, params.payload);
    }

    await aiWorkflowApprovalService.decide(approval.id, actor, 'APPROVE', params.comment ?? null);
    let outcome: WorkflowRunOutcome;
    try {
      outcome = await resumeWorkflowRun(approval.runId);
    } catch (error: any) {
      const messageText = error?.message || '执行失败';
      await chatService.updateMessageOrchestration(userId, messageUuid, {
        content: `确认后执行失败：${messageText}`,
        status: 'error',
        errorMessage: messageText,
      });
      throw new Error(messageText);
    }

    const content = this.formatOutcomeText(outcome);
    const nextOrchestration = {
      ...orchestration,
      confirmation: { ...(orchestration.confirmation ?? {}), status: 'approved' },
      result: { runId: outcome.runId, status: outcome.status, output: outcome.output },
      pending: undefined,
    };
    await chatService.updateMessageOrchestration(userId, messageUuid, {
      content,
      status: outcome.status === 'SUCCESS' || outcome.status === 'PARTIAL' ? 'success' : 'error',
      orchestrationJson: nextOrchestration,
    });
    return { status: outcome.status, content, output: outcome.output };
  }

  /** 从 run 结果生成做T/通用确认后的简短文案 */
  private formatOutcomeText(outcome: WorkflowRunOutcome): string {
    if (outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') {
      return `执行未成功：${outcome.errorMessage || outcome.errorCodeName || outcome.status}`;
    }
    const output: any = outcome.output ?? {};
    const detail = output.dotWrite ?? output.result ?? output;
    if (detail && typeof detail === 'object') {
      // 渠道商管理写节点直接给出人话摘要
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

export const chatOrchestratorService = new ChatOrchestratorService();
