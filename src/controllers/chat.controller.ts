import { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { chatService } from '../modules/data-analysis/providers/chat.provider.js';
import { chatOrchestratorService } from '../services/chatOrchestrator.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { getCurrentUserId } from '../utils/auth.js';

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
      });
      return c.json(success(data));
    } catch (error: any) {
      logger.error('创建会话失败:', error.message);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '创建会话失败'));
    }
  },

  /** GET /api/v1/chat/conversations 会话列表 */
  async list(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const page = Math.max(1, parseInt(String(c.req.query('page') || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(String(c.req.query('pageSize') || '20'), 10) || 20));
      const list = await chatService.listConversations(userId, page, pageSize);
      return c.json(success({ list, page, pageSize }));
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

    // 前置校验走普通 JSON，避免客户端拿到一个只会报错的流
    if (!question) return c.json(fail(1001, '问题不能为空'));
    try {
      await chatService.getConversation(userId, uuid, 1);
    } catch (error: any) {
      return c.json(fail(bizCode(error?.message || ''), error?.message || '会话不存在'));
    }

    return streamSSE(c, async (stream) => {
      // 串行写队列：保证事件顺序与生成顺序一致
      let chain: Promise<void> = Promise.resolve();
      const send = (event: string, data: any) => {
        chain = chain.then(() => stream.writeSSE({ event, data: JSON.stringify(data) }));
      };

      const ac = new AbortController();
      stream.onAbort(() => ac.abort());

      try {
        const result = await chatService.askStream(userId, uuid, question, {
          onMeta: (m) => send('meta', m),
          onContext: (ctx) => send('context', ctx),
          onRoute: (route) => send('route', route),
          onStep: (step) => send('step', step),
          onConfirm: (payload) => send('confirm', payload),
          onDelta: (text) => send('delta', { text }),
          signal: ac.signal,
        });
        send('done', result);
      } catch (error: any) {
        logger.error('聊天流式提问失败:', error?.message || error);
        send('error', { message: error?.message || '生成失败，请重试' });
      }
      await chain;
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
      const reviewUuid = body?.reviewUuid ? String(body.reviewUuid).trim() : undefined;

      if (!conversationUuid) return c.json(fail(1001, '会话 uuid 不能为空'));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return c.json(fail(1001, 'tradeDate 格式应为 YYYY-MM-DD'));
      if (!/^\d{6}$/.test(stockCode)) return c.json(fail(1001, 'stockCode 需为 6 位数字'));

      const data = await chatOrchestratorService.promptHoldingChange({
        userId,
        conversationUuid,
        tradeDate,
        stockCode,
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

      if (!conversationUuid) return c.json(fail(1001, '会话 uuid 不能为空'));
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
      logger.error('聊天确认失败:', error?.message || error);
      return c.json(fail(bizCode(error?.message || ''), error?.message || '确认失败'));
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
