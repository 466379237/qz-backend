import { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { chatService, isChatCancelled } from '../modules/data-analysis/providers/chat.provider.js';
import { chatOrchestratorService } from '../services/chatOrchestrator.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { getCurrentUserId } from '../utils/auth.js';
import { generateUuid } from '../utils/uuid.js';

/** 业务错误码归类：配置/状态类 → 4001，参数类 → 1001，其余 → 5000 */
function bizCode(msg: string): number {
  if (/未配置|已停用|不存在|请在常用|请先|已删除/.test(msg)) return 4001;
  if (/请输入|不能为空|太长/.test(msg)) return 1001;
  return 5000;
}

/**
 * AI 聊天控制器
 */
export const chatController = {
  /** POST /api/v1/chat/conversations 新建会话 */
  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const data = await chatService.createConversation(userId, {
        title: body?.title,
        stockCode: body?.stockCode,
        stockName: body?.stockName,
      });
      return c.json(success(data));
    } catch (error: any) {
      logger.error('创建会话失败:', error.message);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '创建会话失败'));
    }
  },

  /**
   * GET /api/v1/chat/conversations/by-stock/:stockCode
   * 取该股票最近会话；找不到时不自动创建，避免切股/作废产生大量空会话。
   */
  async latestByStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = String(c.req.param('stockCode') || '').trim();
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, 'stockCode 需为 6 位数字'));
      const data = await chatService.findLatestStockConversation(userId, stockCode);
      return c.json(success(data));
    } catch (error: any) {
      logger.error('查询股票会话失败:', error.message);
      return c.json(fail(5000, error?.message || '查询股票会话失败'));
    }
  },

  /** POST /api/v1/chat/conversations/ensure-stock 获取或创建股票专属会话 */
  async ensureStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const stockCode = String(body?.stockCode || '').trim();
      const stockName = body?.stockName ? String(body.stockName).trim() : undefined;
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, 'stockCode 需为 6 位数字'));
      const data = await chatService.ensureStockConversation(userId, stockCode, stockName);
      return c.json(success(data));
    } catch (error: any) {
      logger.error('获取股票会话失败:', error.message);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '获取股票会话失败'));
    }
  },

  /** GET /api/v1/chat/conversations 会话列表 */
  async list(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const page = Math.max(1, parseInt(String(c.req.query('page') || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(String(c.req.query('pageSize') || '20'), 10) || 20));
      const [list, total] = await Promise.all([
        chatService.listConversations(userId, page, pageSize),
        chatService.countConversations(userId),
      ]);
      return c.json(success({ list, total, page, pageSize }));
    } catch (error: any) {
      logger.error('查询会话列表失败:', error.message);
      return c.json(fail(5000, error?.message || '查询会话列表失败'));
    }
  },

  /** GET /api/v1/chat/conversations/:uuid 会话详情 + 消息 */
  async detail(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuid = c.req.param('uuid');
      const limit = Math.min(200, Math.max(1, parseInt(String(c.req.query('limit') || '50'), 10) || 50));
      await chatService.cleanupStaleStreamingMessages(userId, uuid);
      const data = await chatService.getConversation(userId, uuid, limit);
      return c.json(success(data));
    } catch (error: any) {
      logger.error('查询会话详情失败:', error.message);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '查询会话详情失败'));
    }
  },

  /** PATCH /api/v1/chat/conversations/:uuid 改标题 */
  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuid = c.req.param('uuid');
      const body = await c.req.json().catch(() => ({}));
      const data = await chatService.updateConversation(userId, uuid, {
        title: body?.title,
      });
      return c.json(success(data));
    } catch (error: any) {
      logger.error('更新会话失败:', error.message);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '更新会话失败'));
    }
  },

  /** DELETE /api/v1/chat/conversations/:uuid 软删除会话 */
  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuid = c.req.param('uuid');
      const data = await chatService.deleteConversation(userId, uuid);
      return c.json(success(data));
    } catch (error: any) {
      logger.error('删除会话失败:', error.message);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '删除会话失败'));
    }
  },

  /** POST /api/v1/chat/conversations/:uuid/messages/sync 非流式提问（兜底/调试） */
  async askSync(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuid = c.req.param('uuid');
      const body = await c.req.json().catch(() => ({}));
      const question = String(body?.question || '');
      const data = await chatService.ask(userId, uuid, question);
      return c.json(success(data));
    } catch (error: any) {
      logger.error('聊天提问失败:', error.message);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '聊天提问失败'));
    }
  },

  /**
   * POST /api/v1/chat/conversations/:uuid/messages 流式提问（SSE）
   * 事件：meta / context / delta / done / error
   */
  async askStream(c: Context) {
    const userId = getCurrentUserId(c);
    const uuid = c.req.param('uuid');
    const body = await c.req.json().catch(() => ({}));
    const question = String(body?.question || '').trim();
    const clientRequestId = String(body?.clientRequestId ?? '').trim().slice(0, 36) || undefined;
    const requestId = generateUuid();

    // 前置校验走普通 JSON，避免客户端拿到一个只会报错的流
    if (!question) return c.json(fail(1001, '问题不能为空'));
    let conversation: any;
    try {
      await chatService.cleanupStaleStreamingMessages(userId, uuid);
      conversation = await chatService.getConversationMeta(userId, uuid);
      if (!conversation) throw new Error('会话不存在或已删除');
    } catch (error: any) {
      return c.json(fail(bizCode(error?.message || ''), error?.message || '会话不存在'));
    }

    // 股票会话中明确询问另一只股票：在用户消息落库前交给前端切换，避免把跨股问题记进原会话。
    try {
      const resolution = await chatService.resolveQuestionStockTarget(userId, question, conversation);
      if (resolution.otherStock) {
        const target = await chatService.ensureStockConversation(
          userId,
          resolution.otherStock.code,
          resolution.otherStock.name || undefined,
        );
        return c.json(fail(2001, '该问题属于另一只股票，已为你切换到对应对话', {
          reason: 'STOCK_CONVERSATION_MISMATCH',
          fromConversationUuid: uuid,
          targetConversation: target,
          stock: resolution.otherStock,
        }));
      }
    } catch (error: any) {
      // 预检是增强隔离，不应因名称查询等辅助故障阻断正常提问；后续原有解析仍有防串标兜底。
      logger.warn(`[chat] 股票归属预检失败，继续原流程: ${error?.message || error}`);
    }

    return streamSSE(c, async (stream) => {
      const startedAt = Date.now();
      const ac = new AbortController();
      let streamClosed = false;
      let messageUuid: string | undefined;
      let routeType: string | undefined;
      let chain: Promise<void> = Promise.resolve();

      const closeStream = () => {
        streamClosed = true;
        ac.abort();
      };
      stream.onAbort(closeStream);

      // 串行写队列：客户端断开后不再排队，写失败也只收尾本次流。
      const send = (event: string, data: any) => {
        if (streamClosed || stream.aborted || stream.closed) return;
        chain = chain.then(async () => {
          if (streamClosed || stream.aborted || stream.closed) return;
          try {
            await stream.writeSSE({ event, data: JSON.stringify(data) });
          } catch (error: any) {
            closeStream();
            logger.warn(`[chat-stream] SSE 写入失败 requestId=${requestId} errorType=${error?.name ?? 'Error'}`);
          }
        });
      };

      const logResult = (status: string, result?: any, error?: any) => {
        logger.info(`[chat-stream] ${JSON.stringify({
          requestId,
          clientRequestId: clientRequestId ?? null,
          conversationUuid: uuid,
          messageUuid: messageUuid ?? null,
          route: routeType ?? null,
          status,
          duration: Date.now() - startedAt,
          token: {
            prompt: result?.promptTokens ?? null,
            completion: result?.completionTokens ?? null,
          },
          errorType: error ? (error?.name ?? 'Error') : undefined,
        })}`);
      };

      try {
        const result = await chatService.askStream(userId, uuid, question, {
          requestId,
          clientRequestId,
          onMeta: (meta) => {
            messageUuid = meta.messageUuid;
            send('meta', meta);
          },
          onContext: (ctx) => send('context', ctx),
          onRoute: (route) => {
            routeType = String(route?.type ?? route?.route ?? '') || undefined;
            send('route', route);
          },
          onStep: (step) => send('step', step),
          onConfirm: (payload) => send('confirm', payload),
          onDelta: (text) => send('delta', { text }),
          signal: ac.signal,
        });
        send('done', result);
        logResult(result.status, result);
      } catch (error: any) {
        const aborted = isChatCancelled(error, ac.signal);
        logResult(aborted ? 'aborted' : 'error', undefined, error);
        if (!aborted) {
          send('error', { message: error?.message || '生成失败，请重试' });
        }
      } finally {
        await chain;
      }
    });
  },

  /** POST /api/v1/chat/proactive/holding-change 持股变动 → 聊天窗主动提问（正T/反T） */
  async promptHoldingChange(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const conversationUuid = String(body?.conversationUuid ?? '').trim();
      const tradeDate = String(body?.tradeDate ?? '').trim();
      const stockCode = String(body?.stockCode ?? '').trim();
      const stockName = body?.stockName ? String(body.stockName).trim() : undefined;
      const reviewUuid = body?.reviewUuid ? String(body.reviewUuid).trim() : undefined;

      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return c.json(fail(1001, 'tradeDate 格式应为 YYYY-MM-DD'));
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, 'stockCode 需为 6 位数字'));

      const data = await chatOrchestratorService.promptHoldingChange({
        userId,
        conversationUuid: conversationUuid || undefined,
        tradeDate,
        stockCode,
        stockName,
        reviewUuid,
      });
      return c.json(success(data));
    } catch (error: any) {
      logger.error('持股变动聊天提示失败:', error?.message || error);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '持股变动聊天提示失败'));
    }
  },

  /** POST /api/v1/chat/proactive/invalidate-pending 切股时作废上一只股票的待确认做T卡 */
  async invalidatePendingForStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const conversationUuid = String(body?.conversationUuid ?? '').trim();
      const stockCode = String(body?.stockCode ?? '').trim();

      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, 'stockCode 需为 6 位数字'));

      const data = await chatOrchestratorService.invalidatePendingForStock({
        userId,
        conversationUuid,
        stockCode,
      });
      return c.json(success(data));
    } catch (error: any) {
      logger.error('切股作废待确认卡失败:', error?.message || error);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '切股作废失败'));
    }
  },

  /** POST /api/v1/chat/conversations/:uuid/confirmations/:approvalId 确认/取消挂起的工作流 */
  async confirm(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuid = c.req.param('uuid');
      const approvalId = parseInt(c.req.param('approvalId'), 10);
      if (!Number.isFinite(approvalId) || approvalId <= 0) {
        return c.json(fail(1001, '确认单 id 不合法'));
      }
      const body = await c.req.json().catch(() => ({}));
      const action = String(body?.action ?? '').trim();
      if (action !== 'approve' && action !== 'reject') {
        return c.json(fail(1001, 'action 只能是 approve 或 reject'));
      }
      const data = await chatOrchestratorService.confirm({
        userId,
        conversationUuid: uuid,
        messageUuid: String(body?.messageUuid ?? '').trim(),
        approvalId,
        action,
        comment: body?.comment ? String(body.comment) : undefined,
        payload: body?.payload,
        kind: body?.kind === 'workflow' ? 'workflow' : (body?.kind === 'chat' ? 'chat' : undefined),
      });
      return c.json(success(data));
    } catch (error: any) {
      const message = error?.message || '确认失败';
      logger.error('聊天确认失败:', message);
      // 优先透传业务码（DoTError / WorkflowError）：字段/底仓等可修正问题返回 1001/2001，
      // 不再统一落 5000，避免用户把校验提示误认为系统故障。
      const code = typeof error?.code === 'number' && error.code > 0 ? error.code : bizCode(message);
      return c.json(fail(code, message));
    }
  },

  /** POST /api/v1/chat/messages/:uuid/feedback 赞/踩 */
  async feedback(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const uuid = c.req.param('uuid');
      const body = await c.req.json().catch(() => ({}));
      const data = await chatService.feedback(userId, uuid, Number(body?.value || 0));
      return c.json(success(data));
    } catch (error: any) {
      logger.error('消息反馈失败:', error.message);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '消息反馈失败'));
    }
  },
};
