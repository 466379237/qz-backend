import { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { getCurrentUserId } from '../utils/auth.js';
import { fail, success } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { strategyTestService } from '../services/strategyTest.service.js';

function parseId(value: string | undefined): number {
  const id = Number(value);
  if (!Number.isFinite(id) || id <= 0) {
    throw Object.assign(new Error('id 不合法'), { code: 1001 });
  }
  return id;
}

function handleError(c: Context, error: any, action: string) {
  const code = Number(error?.code) || 5000;
  const message = error?.message || '服务器内部错误';
  if (code >= 1000 && code < 5000) return c.json(fail(code, message));
  logger.error(`${action}失败:`, message);
  return c.json(fail(5000, message));
}

/**
 * 战法测试控制器：模版 CRUD + 单战法测试 + 多战法批量对比
 */
export const strategyTestController = {
  /** GET /strategies/:id/test-templates */
  async listTemplates(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const strategyId = parseId(c.req.param('id'));
      const list = await strategyTestService.listTemplates(userId, strategyId);
      return c.json(success(list));
    } catch (error: any) {
      return handleError(c, error, '查询测试模版');
    }
  },

  /** POST /strategies/:id/test-templates */
  async createTemplate(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const strategyId = parseId(c.req.param('id'));
      const body = await c.req.json();
      const row = await strategyTestService.createTemplate(userId, strategyId, body);
      return c.json(success(row, '创建成功'));
    } catch (error: any) {
      return handleError(c, error, '创建测试模版');
    }
  },

  /** PUT /strategies/:id/test-templates/:templateId */
  async updateTemplate(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const strategyId = parseId(c.req.param('id'));
      const templateId = parseId(c.req.param('templateId'));
      const body = await c.req.json();
      const row = await strategyTestService.updateTemplate(userId, strategyId, templateId, body);
      return c.json(success(row, '更新成功'));
    } catch (error: any) {
      return handleError(c, error, '更新测试模版');
    }
  },

  /** DELETE /strategies/:id/test-templates/:templateId */
  async removeTemplate(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const strategyId = parseId(c.req.param('id'));
      const templateId = parseId(c.req.param('templateId'));
      const result = await strategyTestService.removeTemplate(userId, strategyId, templateId);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      return handleError(c, error, '删除测试模版');
    }
  },

  /** POST /strategies/:id/test */
  async runTest(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const strategyId = parseId(c.req.param('id'));
      const body = await c.req.json();
      const result = await strategyTestService.runTest(userId, strategyId, body || {});
      return c.json(success(result));
    } catch (error: any) {
      return handleError(c, error, '运行战法测试');
    }
  },

  /** POST /strategies/test-compare */
  async runCompare(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const result = await strategyTestService.runCompare(userId, body || {});
      return c.json(success(result));
    } catch (error: any) {
      return handleError(c, error, '批量对比战法');
    }
  },

  /**
   * POST /strategies/test-compare-stream
   * SSE 逐策略执行：meta → strategy_start → strategy_done/strategy_error → done
   * 计算由后端代码完成；该接口只负责推送进度与结果。
   */
  async runCompareStream(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();

      return streamSSE(c, async (stream) => {
        let closed = false;
        stream.onAbort(() => { closed = true; });

        // 串行写队列，避免乱序/并发写
        let chain: Promise<void> = Promise.resolve();
        const emit = (event: string, data: any) => {
          if (closed || stream.aborted || stream.closed) return;
          chain = chain.then(async () => {
            if (closed || stream.aborted || stream.closed) return;
            try {
              await stream.writeSSE({ event, data: JSON.stringify(data) });
            } catch {
              closed = true;
            }
          });
        };

        try {
          await strategyTestService.runCompareStream(
            userId,
            body || {},
            emit,
            () => closed || stream.aborted || stream.closed,
          );
        } catch (error: any) {
          emit('error', { message: error?.message || '批量对比失败' });
        }
        await chain;
      });
    } catch (error: any) {
      return handleError(c, error, '批量对比战法(流式)');
    }
  },
};
