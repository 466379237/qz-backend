import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import axios from 'axios';
import { getDb } from '../../../config/database.js';
import {
  chatConversations,
  chatMessages,
  aiModes,
  aiSkills,
  aiModeSkills,
  aiModels,
  stockPool,
  sysConfigs,
} from '../../../db/schema.js';
import { generateUuid } from '../../../utils/uuid.js';
import { logger } from '../../../utils/logger.js';
import { startLlmCall } from '../../../services/llmCallLog.service.js';
import { stockEvalService } from './business/stockEval.provider.js';
import { marketBreadthService } from '../../data-fetch/providers/marketBreadth.provider.js';
import { stockCandidatesService } from '../../../services/stockCandidates.service.js';
import { stockLookupService } from '../../data-fetch/providers/stockLookup.provider.js';
import { extractStockHints } from '../../../utils/stockTextExtract.js';

/** 聊天智能体配置键（常用设置可改；空则回退股票智能体） */
const CHAT_AI_MODE_CONFIG_KEY = 'chat_ai_mode_id';
/** 聊天大模型配置键（空则跟随全局默认） */
const CHAT_AI_MODEL_CONFIG_KEY = 'chat_ai_model_id';
/** 回退用的股票智能体配置键 */
const FALLBACK_AI_MODE_CONFIG_KEY = 'stock_ai_mode_id';

/** 历史对话带入的最大轮数（一问一答算 1 轮） */
const MAX_HISTORY_ROUNDS = 10;
/** 单条提问 + 上下文的最大字符数（防 token 爆炸） */
const MAX_QUESTION_CHARS = 2000;
/** 聊天 LLM 调用超时（毫秒），聊天比一次性评估需要更长 */
const CHAT_LLM_TIMEOUT = 120000;

/** 聊天专用系统约束（叠加在智能体自身提示词之后） */
const CHAT_SYSTEM_RULES = `【聊天回答规则（最高优先级）】
1. 用大白话回答，先说结论、再给理由；出现专业术语要顺手用一句人话解释，不要堆术语。
2. 只能引用【本次数据】里给出的数值。数据里没有的（价格、成本、涨跌幅、资金流向、财务指标等），必须明确写「没有取到这项数据」，严禁编造或用记忆里的旧数据顶替。
3. 用户问「能不能买 / 要不要卖 / 该不该加仓」时，要给明确倾向（可以关注 / 再等等看 / 不建议 之类），但必须说明依据和风险；不要模棱两可地说车轱辘话。
4. 不要承诺收益，不要预测具体点位和涨跌幅，不要给出「必涨/必跌」这类判断。
5. 回答默认控制在 400 字以内；用户要求展开时再详细说。
6. 不要输出 JSON，直接输出正常的对话文字（可少量使用 Markdown 列表和加粗）。`;

/** 聊天结果 */
export interface ChatAskResult {
  conversationUuid: string;
  messageUuid: string;
  content: string;
  status: 'success' | 'error' | 'aborted' | 'waiting_approval' | 'cancelled';
  durationMs: number;
  agentId?: number;
  agentName?: string;
  modelName?: string;
  promptTokens?: number;
  completionTokens?: number;
  contextSummary?: Record<string, any>;
  errorMessage?: string;
}

/** 统一取消判定：调用方中止、Axios 中止和工作流取消都按正常结束处理 */
export function isChatCancelled(error: any, signal?: AbortSignal): boolean {
  return Boolean(
    signal?.aborted
    || error?.name === 'AbortError'
    || error?.name === 'CanceledError'
    || error?.code === 'ERR_CANCELED'
    || error?.errorCode === 'RUN_CANCELLED'
    || error?.cause?.code === 'ERR_CANCELED',
  );
}

export interface ChatTurnReplay {
  result: ChatAskResult;
  orchestration: Record<string, any> | null;
}

export interface ChatTurn {
  conv: any;
  userMessageUuid: string;
  assistant: { uuid: string; id: number };
  replay?: ChatTurnReplay;
}

/** 流式回调 */
export interface ChatStreamHandlers {
  /** 请求追踪标识（仅用于后端结构化日志，不写入 SSE） */
  requestId?: string;
  /** 客户端幂等键（随 meta 回传） */
  clientRequestId?: string;
  /** 会话与消息标识（第一时间发给前端，便于落位） */
  onMeta?: (meta: {
    conversationUuid: string;
    messageUuid: string;
    userMessageUuid: string;
    clientRequestId?: string;
    agentName?: string;
    modelName?: string;
  }) => void;
  /** 本次注入的数据摘要（前端可折叠展示「这次用了什么数据」） */
  onContext?: (summary: Record<string, any>) => void;
  /** 逐字增量 */
  onDelta?: (text: string) => void;
  /** 意图路由结果（工作流模式） */
  onRoute?: (route: Record<string, any>) => void;
  /** 执行进度（工作流/工具） */
  onStep?: (step: Record<string, any>) => void;
  /** 需要用户确认（approval 挂起） */
  onConfirm?: (payload: Record<string, any>) => void;
  /** 编排链路失败（控制器仍会统一兜底发送 error 事件） */
  onError?: (message: string) => void;
  /** 取消信号 */
  signal?: AbortSignal;
}

/** 本次上下文应注入的目标标的；ambiguous 非空表示提到了多只、无法确定 */
interface ContextTarget {
  keyword: string | null;
  /** true 表示从本次提问文本中识别 */
  fromQuestion: boolean;
  /** true 表示使用股票会话的默认标的，而非当轮文本 */
  fromConversation?: boolean;
  ambiguous: string[];
}

/** 明确讨论大盘/市场/板块时，不把个股会话的默认标的硬塞进上下文 */
const MARKET_LEVEL_QUESTION = /(大盘|指数|上证|深证|创业板|科创50|沪深|北证|市场行情|市场情绪|涨跌家数|涨停|跌停|板块热度|行业板块|概念板块)/;

/** 跨股提问预检结果：明确指向其他股票时，前端应切换到该股会话后重发 */
export interface StockTargetResolution {
  target: ContextTarget;
  otherStock?: { code: string; name: string | null };
}

/**
 * AI 聊天服务
 * 会话/消息持久化 + 股票上下文装配 + 智能体解析 + LLM 流式问答
 */
function isDuplicateKeyError(error: any): boolean {
  return error?.code === 'ER_DUP_ENTRY' || error?.cause?.code === 'ER_DUP_ENTRY';
}

export class ChatService {
  /** 同一用户、同一股票的并发建会话合并，避免页面初始化和主动提示各建一条 */
  private stockConversationInflight = new Map<string, Promise<any>>();

  // ============================================================
  // 会话
  // ============================================================

  /** 新建会话；stockCode/stockName 仅由股票入口传入，普通综合会话保持为空 */
  async createConversation(userId: number, dto: { title?: string; stockCode?: string; stockName?: string } = {}) {
    const db = getDb();
    const uuid = generateUuid();
    const stockCode = String(dto.stockCode || '').trim();
    const validStockCode = /^\d{6}$/.test(stockCode) ? stockCode : null;
    const stockName = String(dto.stockName || '').trim().slice(0, 64) || null;
    const fallbackTitle = validStockCode
      ? `${stockName || validStockCode}（${validStockCode}）`
      : '新对话';
    await db.insert(chatConversations).values({
      uuid,
      userId,
      title: (dto.title || fallbackTitle).slice(0, 128),
      stockCode: validStockCode,
      stockName: validStockCode ? stockName : null,
      messageCount: 0,
    });
    return this.getConversationMeta(userId, uuid);
  }

  /** 取该股票最近使用的会话；手动新建过同股票会话时，自动进入最近的一条 */
  async findLatestStockConversation(userId: number, stockCode: string) {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) return null;
    const db = getDb();
    const [row] = await db
      .select()
      .from(chatConversations)
      .where(and(
        eq(chatConversations.userId, userId),
        eq(chatConversations.stockCode, code),
        isNull(chatConversations.deletedAt),
      ))
      .orderBy(desc(chatConversations.lastMessageAt), desc(chatConversations.id))
      .limit(1);
    return row ? this.toConversationDto(row) : null;
  }

  /** 获取或创建股票专属会话（不做数据库唯一约束，允许用户手动另开） */
  async ensureStockConversation(userId: number, stockCode: string, stockName?: string) {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) throw new Error('stockCode 需为 6 位数字');
    const existing = await this.findLatestStockConversation(userId, code);
    if (existing) {
      // 旧会话可能只有代码没有名称；只补展示字段，不改标题与历史消息
      const name = String(stockName || '').trim().slice(0, 64);
      if (name && !existing.stockName) {
        const db = getDb();
        await db.update(chatConversations)
          .set({ stockName: name })
          .where(eq(chatConversations.id, existing.id));
        existing.stockName = name;
      }
      return existing;
    }

    const key = `${userId}:${code}`;
    const inflight = this.stockConversationInflight.get(key);
    if (inflight) return inflight;
    const promise = (async () => {
      // 拿到合并锁后再查一次，覆盖等待期间另一个请求已创建的情况
      const again = await this.findLatestStockConversation(userId, code);
      if (again) return again;
      return this.createConversation(userId, { stockCode: code, stockName });
    })().finally(() => {
      this.stockConversationInflight.delete(key);
    });
    this.stockConversationInflight.set(key, promise);
    return promise;
  }

  /** 会话列表（按最后消息时间倒序） */
  async listConversations(userId: number, page = 1, pageSize = 20) {
    const db = getDb();
    const rows = await db
      .select()
      .from(chatConversations)
      .where(and(eq(chatConversations.userId, userId), isNull(chatConversations.deletedAt)))
      .orderBy(desc(chatConversations.lastMessageAt), desc(chatConversations.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    return rows.map((r) => this.toConversationDto(r));
  }

  /** 会话总数（与列表使用相同归属/软删除条件） */
  async countConversations(userId: number) {
    const db = getDb();
    const [row] = await db
      .select({ total: sql<number>`count(*)` })
      .from(chatConversations)
      .where(and(eq(chatConversations.userId, userId), isNull(chatConversations.deletedAt)));
    return Number(row?.total ?? 0);
  }

  /** 收尾超过 30 分钟的遗留流式消息，避免正常长任务被误伤 */
  async cleanupStaleStreamingMessages(userId: number, uuid: string) {
    const conv = await this.getConversationMeta(userId, uuid);
    if (!conv) throw new Error('会话不存在或已删除');
    const db = getDb();
    const cutoff = new Date(Date.now() - 30 * 60 * 1000);
    return db.transaction(async (tx) => {
      const result = await tx
        .update(chatMessages)
        .set({ status: 'aborted', errorMessage: '服务中断，生成已停止' })
        .where(and(
          eq(chatMessages.conversationId, Number(conv.id)),
          eq(chatMessages.role, 'assistant'),
          eq(chatMessages.status, 'streaming'),
          lt(chatMessages.createdAt, cutoff),
        ));
      const header = Array.isArray(result) ? result[0] : result;
      const affectedRows = Number((header as any)?.affectedRows ?? 0);
      if (affectedRows > 0) {
        await tx
          .update(chatConversations)
          .set({ messageCount: sql`${chatConversations.messageCount} + ${affectedRows}` })
          .where(eq(chatConversations.id, Number(conv.id)));
      }
      return affectedRows;
    });
  }

  /** 会话详情（含消息） */
  async getConversation(userId: number, uuid: string, limit = 50) {
    const conv = await this.getConversationMeta(userId, uuid);
    if (!conv) throw new Error('会话不存在或已删除');
    const db = getDb();
    const rows = await db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.conversationId, conv.id))
      .orderBy(desc(chatMessages.id))
      .limit(limit);
    const messages = rows
      .reverse()
      // 空白 streaming 与空白 aborted 气泡不返回；错误消息即使无正文也要保留，供前端展示重试
      .filter((r) => !(r.role === 'assistant' && !r.content && (r.status === 'streaming' || r.status === 'aborted')))
      .map((r) => this.toMessageDto(r));
    let previousUser: { uuid: string; clientRequestId?: string | null } | null = null;
    for (const message of messages) {
      if (message.role === 'user') {
        previousUser = { uuid: message.uuid, clientRequestId: message.clientRequestId };
        continue;
      }
      if (message.role === 'assistant' && previousUser) {
        message.userMessageUuid = previousUser.uuid;
        message.clientRequestId = previousUser.clientRequestId ?? null;
        previousUser = null;
      }
    }
    return { conversation: conv, messages };
  }

  /** 修改会话（标题；标的绑定已废弃，不接受 stockCode/stockName 写入） */
  async updateConversation(userId: number, uuid: string, dto: { title?: string }) {
    const conv = await this.getConversationMeta(userId, uuid);
    if (!conv) throw new Error('会话不存在或已删除');
    const db = getDb();
    const patch: Record<string, any> = {};
    if (dto.title !== undefined) patch.title = String(dto.title).slice(0, 128);
    if (Object.keys(patch).length) {
      await db.update(chatConversations).set(patch).where(eq(chatConversations.id, conv.id));
    }
    return this.getConversationMeta(userId, uuid);
  }

  /** 删除会话（软删除，消息保留） */
  async deleteConversation(userId: number, uuid: string) {
    const conv = await this.getConversationMeta(userId, uuid);
    if (!conv) throw new Error('会话不存在或已删除');
    const db = getDb();
    await db
      .update(chatConversations)
      .set({ deletedAt: new Date() })
      .where(eq(chatConversations.id, conv.id));
    return { uuid };
  }

  /** 按 uuid 取会话（带归属校验） */
  async getConversationMeta(userId: number, uuid: string) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.uuid, uuid),
          eq(chatConversations.userId, userId),
          isNull(chatConversations.deletedAt),
        ),
      )
      .limit(1);
    return row ? this.toConversationDto(row) : null;
  }

  private toConversationDto(row: any) {
    return {
      id: Number(row.id),
      uuid: row.uuid,
      title: row.title,
      stockCode: row.stockCode,
      stockName: row.stockName,
      messageCount: row.messageCount,
      lastMessageAt: row.lastMessageAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private toMessageDto(row: any) {
    return {
      id: Number(row.id),
      uuid: row.uuid,
      userMessageUuid: null as string | null,
      clientRequestId: row.clientRequestId ?? null,
      role: row.role,
      content: row.content,
      status: row.status,
      errorMessage: row.errorMessage ?? null,
      contextSummary: this.safeParseJson(row.contextJson),
      orchestration: this.safeParseJson(row.orchestrationJson),
      routeType: row.routeType ?? null,
      routeKey: row.routeKey ?? null,
      agentName: row.modeName,
      modelName: row.modelName,
      durationMs: row.durationMs,
      feedback: row.feedback,
      createdAt: row.createdAt,
    };
  }

  private safeParseJson(raw: string | null): any {
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  // ============================================================
  // 智能体 / 模型解析
  // ============================================================

  private async getConfigValue(configKey: string): Promise<string | null> {
    const db = getDb();
    const [cfg] = await db
      .select()
      .from(sysConfigs)
      .where(eq(sysConfigs.configKey, configKey))
      .limit(1);
    if (!cfg || cfg.deletedAt || cfg.enabled === false) return null;
    const v = String(cfg.configValue ?? '').trim();
    return v || null;
  }

  /** 按配置键解析智能体；id 无效返回 null，已停用抛错（要给用户明确提示） */
  private async resolveAgentByConfigKey(configKey: string) {
    const raw = await this.getConfigValue(configKey);
    if (!raw) return null;
    const modeId = parseInt(raw, 10);
    if (!Number.isFinite(modeId) || modeId <= 0) return null;
    const db = getDb();
    const [mode] = await db
      .select()
      .from(aiModes)
      .where(and(eq(aiModes.id, modeId), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!mode) return null;
    if (!mode.enabled) {
      throw new Error(`聊天智能体「${mode.modeName}」已停用，请到常用设置中切换为启用中的智能体`);
    }
    return mode;
  }

  /**
   * 解析聊天使用的智能体
   * 优先级：chat_ai_mode_id（常用设置） → stock_ai_mode_id（股票智能体） → 报错
   */
  async resolveAgent() {
    const chatAgent = await this.resolveAgentByConfigKey(CHAT_AI_MODE_CONFIG_KEY);
    if (chatAgent) return chatAgent;
    const fallback = await this.resolveAgentByConfigKey(FALLBACK_AI_MODE_CONFIG_KEY);
    if (fallback) return fallback;
    throw new Error('未配置聊天智能体，请到「常用设置」中选择一个智能体');
  }

  /** 解析聊天使用的模型：chat_ai_model_id → 全局默认 */
  async resolveModel() {
    const db = getDb();
    const raw = await this.getConfigValue(CHAT_AI_MODEL_CONFIG_KEY);
    if (raw) {
      const modelId = parseInt(raw, 10);
      if (Number.isFinite(modelId) && modelId > 0) {
        const [model] = await db
          .select()
          .from(aiModels)
          .where(
            and(
              eq(aiModels.id, modelId),
              isNull(aiModels.deletedAt),
              eq(aiModels.enabled, true),
            ),
          )
          .limit(1);
        if (model) return model;
      }
    }
    const list = await db
      .select()
      .from(aiModels)
      .where(and(isNull(aiModels.deletedAt), eq(aiModels.enabled, true)))
      .orderBy(aiModels.createdAt);
    const model = list.find((m) => m.isDefault) || list[0] || null;
    if (!model) throw new Error('未配置可用的大模型，请先在「AI 大模型」中添加并启用');
    return model;
  }

  /** 读取智能体绑定的技能内容（拼进 system） */
  async loadAgentSkills(modeId: number) {
    const db = getDb();
    const links = await db
      .select({ skillId: aiModeSkills.skillId })
      .from(aiModeSkills)
      .where(eq(aiModeSkills.modeId, modeId))
      .orderBy(aiModeSkills.sort);
    if (!links.length) return [];
    const ids = links.map((l) => Number(l.skillId));
    const rows = await db.select().from(aiSkills).where(inArray(aiSkills.id, ids));
    // 按绑定顺序输出，保证提示词稳定
    return ids
      .map((id) => rows.find((r) => Number(r.id) === id))
      .filter(Boolean)
      .map((s: any) => ({ skillName: s.skillName, skillKey: s.skillKey, content: s.content || '' }));
  }

  // ============================================================
  // 上下文装配
  // ============================================================

  /**
   * 决定本次问答注入哪个标的的数据（每条消息独立解析，不继承上一条）。
   * 确定性顺序：文本 6 位代码 → 持仓/自选/监听名单名称（全名+前两字）→ 名称块搜索 → 无。
   * 硬规则：任一注入数据必须与用户本次提到的股票一致——
   *   1) 文本里有 6 位代码 → 直接用代码；
   *   2) 文本命中名单名称（全名或前两字）→ 用命中的那只；
   *   3) 命中多只 → 不注入任何行情/持仓，让 AI 先向用户确认是哪只；
   *   4) 文本没有任何股票线索 → 「未指定标的」语境（大盘广度），绝不拿历史绑定标的或其他持仓兜底
   *      （标的绑定输入框已废弃；串标缺陷 512630 的根因就是这里的隐式兜底）。
   */
  private async resolveContextTarget(
    question: string,
    userId: number,
    fallbackStock?: { code: string; name?: string | null } | null,
  ): Promise<ContextTarget> {
    const hints = extractStockHints(question);

    // 1) 文本中的 6 位代码最可信
    if (hints.codes.length === 1) {
      return { keyword: hints.codes[0], fromQuestion: true, ambiguous: [] };
    }
    if (hints.codes.length > 1) {
      return { keyword: null, fromQuestion: true, ambiguous: hints.codes };
    }

    // 2) 本地名称匹配（零网络开销）：持仓 / 自选 / 做T 监听名单（共享服务，带缓存与上限）
    const candidates = await stockCandidatesService.listForUser(userId);
    const matched = candidates.filter((c) => {
      if (!c.name) return false;
      if (question.includes(c.name)) return true;
      // 前两字兜底（如持仓「闻泰科技」、用户只说「闻泰」）
      const prefix = c.name.slice(0, 2);
      return prefix.length >= 2 && question.includes(prefix);
    });
    if (matched.length === 1) {
      return { keyword: matched[0].code, fromQuestion: true, ambiguous: [] };
    }
    if (matched.length > 1) {
      return {
        keyword: null,
        fromQuestion: true,
        ambiguous: matched.map((m) => `${m.name}(${m.code})`),
      };
    }

    // 2.5) 本地没命中、但文本带交易特征（价格/数量/做T词）时，用名称块搜一次
    //      覆盖「提到一只不在名单里的股票」的场景；共享服务带缓存避免重复外呼。
    //      只有名称块与搜索结果完全一致才算“明确指向另一只股票”，
    //      防止「做2笔」等指令被剥离出的普通中文词误当成股票名而切走。
    const tradeLike = /(\d+(\.\d+)?\s*(元|块|股|手))/.test(question) || hints.hasDoTIntent;
    if (tradeLike && hints.nameChunks.length) {
      for (const chunk of hints.nameChunks.slice(0, 2)) {
        const items = await stockCandidatesService.searchByName(chunk);
        const exact = items.filter((it) => String(it.name || '').trim() === chunk);
        if (exact.length === 1) {
          return { keyword: exact[0].code, fromQuestion: true, ambiguous: [] };
        }
        if (exact.length > 1) {
          return {
            keyword: null,
            fromQuestion: true,
            ambiguous: exact.slice(0, 5).map((it) => `${it.name}(${it.code})`),
          };
        }
      }
    }

    // 3) 股票会话中的省略追问：仅在当轮没有明确标的、且不是大盘/板块问题时使用会话标的。
    //    普通综合会话 fallbackStock 为空，仍保持“无线索=大盘语境”，不会拿历史持仓兜底。
    const fallbackCode = String(fallbackStock?.code || '').trim();
    if (/^\d{6}$/.test(fallbackCode) && !MARKET_LEVEL_QUESTION.test(question)) {
      return { keyword: fallbackCode, fromQuestion: false, fromConversation: true, ambiguous: [] };
    }

    // 4) 无可用默认标的：无标的语境（由 buildChatContext 注入大盘广度）
    return { keyword: null, fromQuestion: false, ambiguous: [] };
  }

  /**
   * 提问前的股票归属预检。
   *
   * 只在“当前是股票会话、当轮明确指向另一只股票”时返回 otherStock；
   * 无法识别、多股歧义、讨论大盘或仍指向当前股票时都返回可继续执行的 target。
   */
  async resolveQuestionStockTarget(
    userId: number,
    question: string,
    conversation: { stockCode?: string | null; stockName?: string | null },
  ): Promise<StockTargetResolution> {
    const fallback = conversation.stockCode
      ? { code: conversation.stockCode, name: conversation.stockName }
      : null;
    const target = await this.resolveContextTarget(question, userId, fallback);
    const currentCode = fallback?.code;
    if (!currentCode || target.fromConversation || target.ambiguous.length || !target.keyword) {
      return { target };
    }
    // 当轮明确提到的代码/名称与当前会话一致：正常继续
    if (target.keyword === currentCode) return { target };

    const code = target.keyword;
    let name: string | null = null;
    try {
      name = await stockLookupService.resolveNameByCode(code);
    } catch {
      // 名称只用于前端展示与新会话标题，解析失败时仍可按代码切换
    }
    return { target, otherStock: { code, name } };
  }

  /** 提到多只股票时的上下文：不给任何标的行情，让 AI 先确认 */
  private buildAmbiguousContext(names: string[]) {
    const lines = [
      `【标的识别】用户本次提问同时提到了多只股票（${names.join('、')}），无法确定在问哪一只。`,
      '请先向用户确认具体标的，再回答；禁止把其中任何一只的行情或持仓数据安到另一只上。',
    ];
    return { lines, summary: { stock: { ambiguous: names, resolved: false } } };
  }


  /**
   * 装配「本次数据」块
   * 只放权威数据；取不到就明确写取不到，避免模型编造
   */
  private async buildChatContext(stockKeyword: string | null, userId: number) {
    const lines: string[] = [];
    const summary: Record<string, any> = {};

    if (!stockKeyword) {
      // 「未指定标的」语境：只给大盘/板块公共数据，绝不兜底注入任何个股的行情/持仓
      lines.push(
        '【本次未指定标的】用户这次没有提到具体股票。请基于下方大盘/板块数据回答；如果问题涉及具体个股，请引导用户在消息里直接说明股票名称或代码（不要猜测是哪只）。',
      );
      try {
        const snap = marketBreadthService.read();
        const b = snap?.breadth;
        if (snap && b) {
          lines.push(
            `【大盘广度】上涨 ${b.up ?? '?'} 家 / 下跌 ${b.down ?? '?'} 家 / 平盘 ${b.flat ?? '?'} 家，`
            + `涨停 ${b.limitUp ?? '?'} 家、跌停 ${b.limitDown ?? '?'} 家`
            + `${snap.dataDate ? `，数据日期 ${snap.dataDate} ${snap.dataTime || ''}` : ''}。`,
          );
          summary.marketBreadth = {
            up: b.up ?? null,
            down: b.down ?? null,
            flat: b.flat ?? null,
            limitUp: b.limitUp ?? null,
            limitDown: b.limitDown ?? null,
            dataDate: snap.dataDate ?? null,
            dataTime: snap.dataTime ?? null,
          };
        } else {
          lines.push('【大盘广度】本次没有取到大盘广度数据，涉及大盘的内容请明确说明「暂无数据」。');
          summary.marketBreadth = null;
        }
      } catch (e: any) {
        logger.warn(`聊天装配大盘广度失败: ${e?.message || e}`);
        lines.push('【大盘广度】本次没有取到大盘广度数据，涉及大盘的内容请明确说明「暂无数据」。');
        summary.marketBreadth = null;
      }
      return { lines, summary };
    }

    const market = await stockEvalService.resolveMarketSnapshot(stockKeyword);
    if (!market.identity?.code) {
      lines.push(`【标的识别】未能识别「${stockKeyword}」，请提醒用户确认股票代码或名称是否正确。`);
      summary.stock = { keyword: stockKeyword, resolved: false };
      return { lines, summary };
    }

    const { code, name } = market.identity;
    summary.stock = { code, name };
    lines.push(`【标的】${name}（${code}）`);

    if (market.quote) {
      const q = market.quote;
      lines.push(
        `【实时行情】现价 ${q.price} 元，涨跌幅 ${q.changePct}%，成交量 ${q.volumeText || q.volume}，数据时间 ${q.dataDate} ${q.dataTime}`,
      );
      summary.quote = {
        price: q.price,
        changePct: q.changePct,
        volume: q.volumeText || String(q.volume),
        dataDate: q.dataDate,
        dataTime: q.dataTime,
      };
    } else {
      lines.push(
        '【实时行情】本次没有取到行情数据（行情接口异常或无此标的）。凡是涉及价格、涨跌幅的地方，都必须明确告诉用户「没有取到行情」，禁止编造数字。',
      );
      summary.quote = null;
    }

    // 持仓：来自股池，quantity>0 才算持有
    try {
      const db = getDb();
      const [pos] = await db
        .select()
        .from(stockPool)
        .where(
          and(
            eq(stockPool.userId, userId),
            eq(stockPool.stockCode, code),
            isNull(stockPool.deletedAt),
          ),
        )
        .limit(1);
      if (pos && (pos.quantity ?? 0) > 0) {
        lines.push(
          `【我的持仓】持有 ${pos.quantity} 股，成本价 ${pos.costPrice} 元，浮动盈亏 ${pos.unrealizedPnl ?? '未知'} 元（${pos.pnlRatio ?? '未知'}%），库内最新价 ${pos.latestPrice ?? '未知'} 元。`,
        );
        summary.holding = {
          quantity: pos.quantity,
          costPrice: Number(pos.costPrice),
          unrealizedPnl: pos.unrealizedPnl != null ? Number(pos.unrealizedPnl) : null,
          pnlRatio: pos.pnlRatio != null ? Number(pos.pnlRatio) : null,
        };
      } else {
        lines.push('【我的持仓】当前未持有该标的。');
        summary.holding = null;
      }
    } catch (e: any) {
      logger.warn(`聊天装配持仓失败: ${e?.message || e}`);
      lines.push('【我的持仓】读取持仓失败，本次无法判断是否已持有。');
    }

    // 三维增强：量能 / 均线38战法 / 板块热度（复用关注股购入检查的口径）
    try {
      const enhanced = await stockEvalService.buildEnhancedThreeDimContext(stockKeyword, 'chat');
      lines.push(...enhanced);
      summary.dimensions = '量能/战法/板块热度已注入';
    } catch (e: any) {
      logger.warn(`聊天装配三维数据失败: ${e?.message || e}`);
      lines.push('【增强维度】本次没有取到量能/战法/板块热度数据，相关判断须标注「暂无法获取」。');
      summary.dimensions = '取数失败';
    }

    return { lines, summary };
  }

  /** 取最近若干轮对话（用于多轮上下文） */
  async loadHistory(conversationId: number) {
    const db = getDb();
    const rows = await db
      .select({
        role: chatMessages.role,
        content: chatMessages.content,
        status: chatMessages.status,
      })
      .from(chatMessages)
      .where(and(
        eq(chatMessages.conversationId, conversationId),
        inArray(chatMessages.role, ['user', 'assistant']),
        sql`length(trim(${chatMessages.content})) > 0`,
        or(
          eq(chatMessages.status, 'success'),
          and(eq(chatMessages.role, 'assistant'), eq(chatMessages.status, 'aborted')),
        ),
      ))
      .orderBy(desc(chatMessages.id))
      .limit(MAX_HISTORY_ROUNDS * 2);
    return rows
      .reverse()
      .map((r) => ({ role: r.role, content: r.content }));
  }

  /** 组装 system 提示词 */
  buildSystemContent(agent: any, skills: { skillName: string; skillKey: string; content: string }[]) {
    const parts: string[] = [];
    if (agent.systemPrompt) parts.push(agent.systemPrompt);
    if (skills.length) {
      parts.push(
        skills
          .map((s) => `=== ${s.skillName}（${s.skillKey}）===\n${s.content}`)
          .join('\n\n'),
      );
    }
    parts.push(CHAT_SYSTEM_RULES);
    return parts.join('\n\n');
  }

  /** 组装 messages */
  private buildMessages(
    systemContent: string,
    history: { role: string; content: string }[],
    contextLines: string[],
    question: string,
  ) {
    const messages: { role: string; content: string }[] = [{ role: 'system', content: systemContent }];
    for (const h of history) {
      if (h.role === 'user' || h.role === 'assistant') messages.push({ role: h.role, content: h.content });
    }
    const contextBlock = contextLines.length
      ? `【本次数据（由系统实时注入，只能引用这里面的数值）】\n${contextLines.join('\n')}`
      : '【本次数据】无（未指定标的）。';
    messages.push({ role: 'user', content: `${contextBlock}\n\n【用户问题】${question}` });
    return messages;
  }

  // ============================================================
  // 问答
  // ============================================================

  /**
   * 开启一轮问答：用户消息幂等落库，并创建/复位 assistant 占位消息。
   * 同一请求的并发重试通过用户消息行锁串行化，streaming 状态下直接拒绝。
   */
  async beginTurn(params: {
    userId: number;
    conversationUuid: string;
    question: string;
    agent: any;
    model: any;
    clientRequestId?: string;
  }): Promise<ChatTurn> {
    const { userId, conversationUuid, agent, model } = params;
    const question = String(params.question ?? '').trim();
    if (!question) throw new Error('请输入问题');
    if (question.length > MAX_QUESTION_CHARS) {
      throw new Error(`问题太长了，请控制在 ${MAX_QUESTION_CHARS} 字以内`);
    }
    const conv = await this.getConversationMeta(userId, conversationUuid);
    if (!conv) throw new Error('会话不存在或已删除');
    const clientRequestId = String(params.clientRequestId ?? '').trim().slice(0, 36) || undefined;
    const db = getDb();

    return db.transaction(async (tx) => {
      let userMsg: any;
      let insertedUser = false;
      if (clientRequestId) {
        [userMsg] = await tx.select().from(chatMessages)
          .where(and(
            eq(chatMessages.userId, userId),
            eq(chatMessages.clientRequestId, clientRequestId),
            eq(chatMessages.role, 'user'),
          ))
          .limit(1)
          .for('update');
      }

      if (!userMsg) {
        const uuid = generateUuid();
        try {
          const result = await tx.insert(chatMessages).values({
            uuid,
            conversationId: Number(conv.id),
            userId,
            clientRequestId,
            role: 'user',
            content: question,
            status: 'success',
          });
          userMsg = { id: Number((result as any)?.[0]?.insertId ?? 0), uuid, conversationId: Number(conv.id) };
          insertedUser = true;
        } catch (error: any) {
          if (!clientRequestId || !isDuplicateKeyError(error)) throw error;
          [userMsg] = await tx.select().from(chatMessages)
            .where(and(
              eq(chatMessages.userId, userId),
              eq(chatMessages.clientRequestId, clientRequestId),
              eq(chatMessages.role, 'user'),
            ))
            .limit(1)
            .for('update');
          if (!userMsg) throw error;
        }
      }

      if (Number(userMsg.conversationId) !== Number(conv.id)) {
        throw new Error('clientRequestId 已用于其他会话');
      }

      const [assistant] = await tx.select().from(chatMessages)
        .where(and(
          eq(chatMessages.conversationId, Number(conv.id)),
          eq(chatMessages.role, 'assistant'),
          gt(chatMessages.id, Number(userMsg.id)),
        ))
        .orderBy(asc(chatMessages.id))
        .limit(1)
        .for('update');

      if (assistant?.status === 'streaming') {
        throw new Error('该请求正在处理中');
      }
      if (assistant?.status === 'success' || assistant?.status === 'waiting_approval') {
        const orchestration = this.safeParseJson(assistant.orchestrationJson);
        return {
          conv,
          userMessageUuid: userMsg.uuid,
          assistant: { uuid: assistant.uuid, id: Number(assistant.id) },
          replay: {
            orchestration,
            result: {
              conversationUuid: conv.uuid,
              messageUuid: assistant.uuid,
              content: assistant.content,
              status: assistant.status,
              durationMs: Number(assistant.durationMs ?? 0),
              agentId: assistant.modeId ?? undefined,
              agentName: assistant.modeName ?? undefined,
              modelName: assistant.modelName ?? undefined,
              promptTokens: assistant.promptTokens ?? undefined,
              completionTokens: assistant.completionTokens ?? undefined,
              contextSummary: this.safeParseJson(assistant.contextJson) || undefined,
              errorMessage: assistant.errorMessage ?? undefined,
            },
          },
        };
      }

      let assistantRef: { uuid: string; id: number };
      if (assistant) {
        await tx.update(chatMessages).set({
          content: '',
          status: 'streaming',
          durationMs: null,
          promptTokens: null,
          completionTokens: null,
          costYuan: null,
          contextJson: null,
          orchestrationJson: null,
          routeType: null,
          routeKey: null,
          errorMessage: null,
          modeId: Number(agent.id),
          modeName: agent.modeName,
          modelId: Number(model.id),
          modelName: model.modelName,
        }).where(eq(chatMessages.id, Number(assistant.id)));
        // 同一行消息重试不新增条数：先撤回上次完成计数，finalize 成功更新时再加回。
        await tx.update(chatConversations)
          .set({ messageCount: sql`greatest(0, ${chatConversations.messageCount} - 1)`, lastMessageAt: new Date() })
          .where(eq(chatConversations.id, Number(conv.id)));
        assistantRef = { uuid: assistant.uuid, id: Number(assistant.id) };
      } else {
        const uuid = generateUuid();
        const result = await tx.insert(chatMessages).values({
          uuid,
          conversationId: Number(conv.id),
          userId,
          role: 'assistant',
          content: '',
          status: 'streaming',
          modeId: Number(agent.id),
          modeName: agent.modeName,
          modelId: Number(model.id),
          modelName: model.modelName,
        });
        assistantRef = { uuid, id: Number((result as any)?.[0]?.insertId ?? 0) };
      }

      if (insertedUser) {
        const patch: Record<string, any> = {
          messageCount: sql`${chatConversations.messageCount} + 1`,
          lastMessageAt: new Date(),
        };
        if (!conv.messageCount && (!conv.title || conv.title === '新对话')) {
          patch.title = question.replace(/\s+/g, ' ').slice(0, 20);
        }
        await tx.update(chatConversations).set(patch).where(eq(chatConversations.id, Number(conv.id)));
      }

      return { conv, userMessageUuid: userMsg.uuid, assistant: assistantRef };
    });
  }

  /** 准备阶段：校验会话、解析智能体/模型、装配上下文，并幂等开启本轮 */
  private async prepare(
    userId: number,
    conversationUuid: string,
    question: string,
    clientRequestId?: string,
  ) {
    const q = String(question || '').trim();
    if (!q) throw new Error('请输入问题');
    if (q.length > MAX_QUESTION_CHARS) {
      throw new Error(`问题太长了，请控制在 ${MAX_QUESTION_CHARS} 字以内`);
    }
    const conv = await this.getConversationMeta(userId, conversationUuid);
    if (!conv) throw new Error('会话不存在或已删除');

    const agent = await this.resolveAgent();
    const model = await this.resolveModel();
    const skills = await this.loadAgentSkills(Number(agent.id));

    // 先取历史（不含本次提问）
    const history = await this.loadHistory(conv.id);

    // 装配上下文（可能拉行情，耗时 1-3 秒）
    // 当轮文本优先；股票会话里的省略追问才使用会话标的，综合会话仍不做持仓兜底。
    const contextTarget = await this.resolveContextTarget(q, userId, conv.stockCode
      ? { code: conv.stockCode, name: conv.stockName }
      : null);
    let lines: string[];
    let summary: Record<string, any>;
    if (contextTarget.ambiguous.length) {
      ({ lines, summary } = this.buildAmbiguousContext(contextTarget.ambiguous));
    } else {
      ({ lines, summary } = await this.buildChatContext(contextTarget.keyword, userId));
      if (contextTarget.fromQuestion && summary.stock) {
        summary.stock.fromQuestion = true;
      }
    }

    const systemContent = this.buildSystemContent(agent, skills);
    const messages = this.buildMessages(systemContent, history, lines, q);
    const turn = await this.beginTurn({
      userId,
      conversationUuid,
      question: q,
      agent,
      model,
      clientRequestId,
    });

    return {
      conv,
      agent,
      model,
      messages,
      contextSummary: summary,
      userMsgUuid: turn.userMessageUuid,
      assistant: turn.assistant,
      replay: turn.replay,
    };
  }

  /** 幂等命中时只回放已有结果，不再次调用模型 */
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

  /** 插入一条 assistant 占位消息，返回 uuid 与 id */
  async createAssistantMessage(userId: number, conversationId: number, agent: any, model: any) {
    const db = getDb();
    const uuid = generateUuid();
    const res = await db.insert(chatMessages).values({
      uuid,
      conversationId,
      userId,
      role: 'assistant',
      content: '',
      status: 'streaming',
      modeId: Number(agent.id),
      modeName: agent.modeName,
      modelId: Number(model.id),
      modelName: model.modelName,
    });
    const insertId = Number((res as any)?.[0]?.insertId ?? 0);
    return { uuid, id: insertId };
  }

  /** 完成落库（更新 assistant 消息 + 会话计数） */
  async finalize(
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
  ) {
    const db = getDb();
    const cost = this.estimateCost(data.model, data.usage);
    await db.transaction(async (tx) => {
      const result = await tx
        .update(chatMessages)
        .set({
          content: data.content,
          status: data.status,
          durationMs: data.durationMs,
          promptTokens: data.usage?.promptTokens ?? null,
          completionTokens: data.usage?.completionTokens ?? null,
          costYuan: cost != null ? String(cost) : null,
          contextJson: data.contextSummary ? JSON.stringify(data.contextSummary) : null,
          orchestrationJson: data.orchestrationJson ? JSON.stringify(data.orchestrationJson) : null,
          routeType: data.routeType ?? null,
          routeKey: data.routeKey ?? null,
          errorMessage: data.errorMessage?.slice(0, 500) ?? null,
        })
        .where(and(
          eq(chatMessages.uuid, messageUuid),
          eq(chatMessages.role, 'assistant'),
          eq(chatMessages.status, 'streaming'),
        ));
      const header = Array.isArray(result) ? result[0] : result;
      if (Number((header as any)?.affectedRows ?? 0) <= 0) return;

      // 只有本次确实把 streaming 消息收尾，才增加一次会话条数。
      await tx
        .update(chatConversations)
        .set({ messageCount: sql`${chatConversations.messageCount} + 1`, lastMessageAt: new Date() })
        .where(eq(chatConversations.id, conversationId));
    });
  }

  /** 估算成本（元）；模型未配单价返回 null */
  private estimateCost(model: any, usage?: { promptTokens?: number; completionTokens?: number }) {
    if (!model || !usage) return null;
    const priceIn = model.priceInput != null ? Number(model.priceInput) : null;
    const priceOut = model.priceOutput != null ? Number(model.priceOutput) : null;
    if (priceIn == null && priceOut == null) return null;
    const inCost = ((usage.promptTokens || 0) / 1_000_000) * (priceIn || 0);
    const outCost = ((usage.completionTokens || 0) / 1_000_000) * (priceOut || 0);
    return Number((inCost + outCost).toFixed(6));
  }

  /** 更新消息的编排信息（确认/取消后回写） */
  async updateMessageOrchestration(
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
  ) {
    const db = getDb();
    const data: Record<string, any> = {};
    if (patch.content !== undefined) data.content = patch.content;
    if (patch.status !== undefined) data.status = patch.status;
    if (patch.orchestrationJson !== undefined) {
      data.orchestrationJson = patch.orchestrationJson ? JSON.stringify(patch.orchestrationJson) : null;
    }
    if (patch.routeType !== undefined) data.routeType = patch.routeType;
    if (patch.routeKey !== undefined) data.routeKey = patch.routeKey;
    if (patch.errorMessage !== undefined) data.errorMessage = patch.errorMessage;
    if (Object.keys(data).length) {
      await db.update(chatMessages).set(data).where(and(eq(chatMessages.uuid, messageUuid), eq(chatMessages.userId, userId)));
    }
  }

  /**
   * 作废某只股票某日的「持股变动」主动询问（打 invalidated 标记，不删消息）
   *
   * 谁会用：做T 记录被删除后。删除会让持股差额回到旧值，如果只按差额去重，
   * 会命中那条「已经回复过」的旧询问，于是既不重问也不提示，用户只能干瞪眼。
   * 打上失效标记后，下一次进页面会按最新差额重新发一条询问。
   */
  async invalidateHoldingChangeInquiry(
    userId: number,
    stockCode: string,
    tradeDate: string,
  ): Promise<number> {
    const code = String(stockCode ?? '').trim();
    const day = String(tradeDate ?? '').trim();
    if (!/^\d{6}$/.test(code) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return 0;

    const db = getDb();
    const rows = await db
      .select({ uuid: chatMessages.uuid, orchestrationJson: chatMessages.orchestrationJson })
      .from(chatMessages)
      .where(and(eq(chatMessages.userId, userId), isNotNull(chatMessages.orchestrationJson)))
      .orderBy(desc(chatMessages.id))
      .limit(200);

    let invalidated = 0;
    for (const row of rows) {
      let orchestration: any = null;
      try {
        orchestration = row.orchestrationJson ? JSON.parse(String(row.orchestrationJson)) : null;
      } catch {
        continue;
      }
      const proactive = orchestration?.proactive;
      if (proactive?.kind !== 'holdingChange') continue;
      if (proactive?.invalidated) continue;
      if (String(proactive?.stockCode ?? '') !== code) continue;
      if (String(proactive?.tradeDate ?? '') !== day) continue;

      await db.update(chatMessages)
        .set({ orchestrationJson: JSON.stringify({ ...orchestration, proactive: { ...proactive, invalidated: true } }) })
        .where(and(eq(chatMessages.uuid, row.uuid), eq(chatMessages.userId, userId)));
      invalidated += 1;
    }
    return invalidated;
  }

  /** 非流式问答（兜底 / 调试用） */
  async ask(userId: number, conversationUuid: string, question: string): Promise<ChatAskResult> {
    const started = Date.now();
    const { conv, agent, model, messages, contextSummary, assistant } = await this.prepare(
      userId,
      conversationUuid,
      question,
    );

    const body: Record<string, any> = {
      model: model.model,
      messages,
      temperature: agent.temperature != null ? Number(agent.temperature) : 0.3,
      max_tokens: agent.maxTokens && Number(agent.maxTokens) > 0 ? Number(agent.maxTokens) : 2000,
    };
    const log = startLlmCall({
      scene: 'CHAT',
      userId,
      model: model.modelName || model.model,
      apiUrl: model.apiUrl,
      request: body,
    });

    try {
      const response = await axios.post(model.apiUrl, body, {
        headers: {
          Authorization: `Bearer ${model.apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: Number(model.timeout) > 0 ? Math.max(Number(model.timeout), CHAT_LLM_TIMEOUT) : CHAT_LLM_TIMEOUT,
      });
      const content = String(response.data?.choices?.[0]?.message?.content || '').trim();
      if (!content) throw new Error('模型没有返回有效内容，请重试');
      const usage = response.data?.usage
        ? {
            promptTokens: response.data.usage.prompt_tokens,
            completionTokens: response.data.usage.completion_tokens,
          }
        : undefined;
      log.success({ httpStatus: response.status, usage, response: response.data });
      const durationMs = Date.now() - started;
      await this.finalize(assistant.uuid, conv.id, {
        content,
        status: 'success',
        durationMs,
        usage,
        contextSummary,
        model,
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
      log.failure(error);
      const durationMs = Date.now() - started;
      const msg = error?.message || '调用大模型失败';
      await this.finalize(assistant.uuid, conv.id, {
        content: '',
        status: 'error',
        durationMs,
        contextSummary,
        model,
        errorMessage: msg,
      });
      throw new Error(msg);
    }
  }

  /** 流式问答（SSE 主路径） */
  async askStream(
    userId: number,
    conversationUuid: string,
    question: string,
    handlers: ChatStreamHandlers = {},
  ): Promise<ChatAskResult> {
    // 工作流编排开关：打开后走「意图路由 → 工作流/工具 → 校验 → 答复」新链路
    const { chatOrchestratorService } = await import('../../../services/chatOrchestrator.service.js');
    if (await chatOrchestratorService.isEnabled(userId)) {
      return chatOrchestratorService.askStream({
        chat: this,
        userId,
        conversationUuid,
        question,
        handlers,
      });
    }

    const started = Date.now();
    const { conv, agent, model, messages, contextSummary, assistant, userMsgUuid, replay } = await this.prepare(
      userId,
      conversationUuid,
      question,
      handlers.clientRequestId,
    );
    if (replay) {
      return this.replayTurn({
        conv,
        userMessageUuid: userMsgUuid,
        assistant,
        replay,
      }, handlers);
    }

    // 先把标识和数据摘要发给前端，用户能立刻看到「正在思考」以及这次用了什么数据
    handlers.onMeta?.({
      conversationUuid: conv.uuid,
      messageUuid: assistant.uuid,
      userMessageUuid: userMsgUuid,
      clientRequestId: handlers.clientRequestId,
      agentName: agent.modeName,
      modelName: model.modelName,
    });
    handlers.onContext?.(contextSummary);

    let content = '';
    let usage: { promptTokens?: number; completionTokens?: number } | undefined;
    const body: Record<string, any> = {
      model: model.model,
      messages,
      temperature: agent.temperature != null ? Number(agent.temperature) : 0.3,
      max_tokens: agent.maxTokens && Number(agent.maxTokens) > 0 ? Number(agent.maxTokens) : 2000,
      stream: true,
      // 部分网关支持在流末尾返回 usage，不支持时会忽略该字段
      stream_options: { include_usage: true },
    };
    const log = startLlmCall({
      scene: 'CHAT',
      userId,
      model: model.modelName || model.model,
      apiUrl: model.apiUrl,
      request: body,
    });

    try {
      const response = await axios.post(model.apiUrl, body, {
        headers: {
          Authorization: `Bearer ${model.apiKey}`,
          'Content-Type': 'application/json',
        },
        responseType: 'stream',
        timeout: CHAT_LLM_TIMEOUT,
        signal: handlers.signal,
      });

      const stream = response.data as NodeJS.ReadableStream;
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
              handlers.onDelta?.(delta);
            }
            if (json?.usage) {
              usage = {
                promptTokens: json.usage.prompt_tokens,
                completionTokens: json.usage.completion_tokens,
              };
            }
          } catch {
            // 单个分片解析失败不影响整体输出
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
        stream.on('error', (err: any) => reject(err));
      });

      const durationMs = Date.now() - started;
      if (!content.trim()) throw new Error('模型没有返回有效内容，请重试');
      log.success({ httpStatus: 200, usage, response: content });
      await this.finalize(assistant.uuid, conv.id, {
        content,
        status: 'success',
        durationMs,
        usage,
        contextSummary,
        model,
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
      const aborted = isChatCancelled(error, handlers.signal);
      if (aborted) log.cancelled(error);
      else log.failure(error);
      const msg = aborted ? '已停止生成' : error?.message || '调用大模型失败';
      // 已生成的部分要保留下来，用户能看到「半截答案」而不是空白
      await this.finalize(assistant.uuid, conv.id, {
        content,
        status: aborted ? 'aborted' : 'error',
        durationMs,
        contextSummary,
        model,
        errorMessage: msg,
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
        };
      }
      throw new Error(msg);
    }
  }

  /** 反馈（赞/踩），P2 预留 */
  async feedback(userId: number, messageUuid: string, value: number) {
    const db = getDb();
    const [row] = await db
      .select({ id: chatMessages.id })
      .from(chatMessages)
      .where(and(eq(chatMessages.uuid, messageUuid), eq(chatMessages.userId, userId)))
      .limit(1);
    if (!row) throw new Error('消息不存在');
    const v = value > 0 ? 1 : value < 0 ? -1 : 0;
    await db.update(chatMessages).set({ feedback: v }).where(eq(chatMessages.id, row.id));
    return { uuid: messageUuid, feedback: v };
  }
}

export const chatService = new ChatService();
