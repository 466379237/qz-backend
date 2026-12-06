import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { DoTError } from '../utils/doTCommon.js';
import { doTRecordService } from '../services/doTRecord.service.js';
import { doTQueryService } from '../services/doTQuery.service.js';
import { doTWatchService } from '../services/doTWatch.service.js';
import { doTEntryService } from '../services/doTEntry.service.js';
import { doTAlertService } from '../services/doTAlert.service.js';
import { doTChatService } from '../services/doTChat.service.js';
import { holdingReconcileService } from '../services/holdingReconcile.service.js';
import { chatService } from '../modules/data-analysis/providers/chat.provider.js';
import { getDoTSettings } from '../services/doTConfig.service.js';
import type { DoTListQuery } from '../services/doTQuery.service.js';

/**
 * 日内做T 控制器（P0）
 *
 * 统一响应：成功走 success()；业务拒绝走 DoTError 的 code/message（可直接展示给用户）；
 * 批量失败把 details.missingIds 放在 data 里，便于前端提示哪些行未处理。
 */

/** 统一异常收敛：业务错误原样返回，未知错误记日志并返回 5000 */
function handleError(c: Context, error: unknown, action: string) {
  if (error instanceof DoTError) {
    return c.json({ code: error.code, data: error.details ?? null, message: error.message });
  }
  const message = error instanceof Error ? error.message : String(error);
  logger.error(`${action} 失败:`, message);
  return c.json(fail(5000, '服务器内部错误'));
}

/** 解析路径参数中的记录 ID */
function parseId(value: string | undefined): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new DoTError(1001, '记录 ID 无效');
  return id;
}

/**
 * 记录删除后同步「对账 + 聊天询问」（股票 + 交易日粒度）
 *
 * 删掉的是一条「已经发生过的买卖」，两件事必须跟着回滚：
 *   1) 对账行重算——否则它还停在 RESOLVED，页面以为已对平，持股差额是假数字；
 *   2) 当天那条主动询问作废——否则差额回到旧值时会复用「已经回复过」的旧询问，
 *      结果既不重问也不提示（就是用户看到的「刷新也不会再问」）。
 */
async function syncAfterRecordsDeleted(
  userId: number,
  affected: Array<{ stockCode?: string; tradeDate?: string }> | undefined,
): Promise<void> {
  for (const item of affected ?? []) {
    const stockCode = String(item?.stockCode ?? '').trim();
    const tradeDate = String(item?.tradeDate ?? '').trim();
    if (!stockCode || !tradeDate) continue;
    await holdingReconcileService.refresh(userId, stockCode, tradeDate);
    await chatService.invalidateHoldingChangeInquiry(userId, stockCode, tradeDate).catch(() => 0);
  }
}

/** 读取 JSON 请求体（解析失败返回 null，由服务层统一报「参数不能为空」） */
async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

/** 从 query string 组装列表/统计参数 */
function readListQuery(c: Context): DoTListQuery {
  return {
    page: c.req.query('page') ? Number(c.req.query('page')) : undefined,
    pageSize: c.req.query('pageSize') ? Number(c.req.query('pageSize')) : undefined,
    direction: c.req.query('direction') || undefined,
    status: c.req.query('status') || undefined,
    stockCode: c.req.query('stockCode') || undefined,
    conditionOrderStatus: c.req.query('conditionOrderStatus') || undefined,
    keyword: c.req.query('keyword') || undefined,
    dateFrom: c.req.query('dateFrom') || undefined,
    dateTo: c.req.query('dateTo') || undefined,
    sortField: c.req.query('sortField') || undefined,
    sortOrder: c.req.query('sortOrder') === 'asc' ? 'asc' : (c.req.query('sortOrder') === 'desc' ? 'desc' : undefined),
  };
}

export const doTController = {
  /** GET /api/v1/do-t/settings —— 费率/阈值配置（区分 DB 值与默认值） */
  async getSettings(c: Context) {
    try {
      const data = await getDoTSettings();
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '查询做T 配置');
    }
  },

  /** GET /api/v1/do-t/records —— 分页列表（瘦投影） */
  async listRecords(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTQueryService.listRecords(userId, readListQuery(c));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '查询做T 列表');
    }
  },

  /** GET /api/v1/do-t/stats —— 统计摘要 */
  async getStats(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTQueryService.getStats(userId, readListQuery(c));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '查询做T 统计');
    }
  },

  /** PATCH /api/v1/do-t/records/condition-order —— 单条/批量标记条件单（整批事务） */
  async markConditionOrder(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTQueryService.markConditionOrder(userId, await readJson(c));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '标记做T 条件单');
    }
  },

  /** POST /api/v1/do-t/records —— 创建首腿记录 */
  async createRecord(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.createRecord(userId, await readJson(c));
      return c.json(success(data, data.duplicated ? '重复提交：已返回原记录' : '创建成功'));
    } catch (error) {
      return handleError(c, error, '创建做T 记录');
    }
  },

  /** POST /api/v1/do-t/records/batch —— 一句话多笔批量登记（整批一个事务，任一笔失败全回滚） */
  async createRecordsBatch(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.createBatch(userId, await readJson(c));
      return c.json(success(
        data,
        data.duplicated ? '重复提交：这批记录已全部存在' : `已登记 ${data.created} 笔`,
      ));
    } catch (error) {
      return handleError(c, error, '批量创建做T 记录');
    }
  },

  /** POST /api/v1/do-t/chat/parse —— 做T 一句话解析（意图 + 抽参 + 标的识别，含歧义候选） */
  async chatParse(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTChatService.parseDraft(userId, (await readJson(c)) as any);
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '解析做T 指令');
    }
  },

  /** POST /api/v1/do-t/chat/preview —— 做T 方案预览（与落库同一算价内核，不落库） */
  async chatPreview(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTChatService.previewDraft(userId, await readJson(c));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '预览做T 方案');
    }
  },

  /** GET /api/v1/do-t/records/:id —— 详情（首腿 + 成交明细 + 条件单流水） */
  async getRecordDetail(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.getRecordDetail(userId, parseId(c.req.param('id')));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '查询做T 详情');
    }
  },

  /** PUT /api/v1/do-t/records/:id —— 编辑首腿 */
  async updateRecord(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.updateRecord(userId, parseId(c.req.param('id')), await readJson(c));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '编辑做T 记录');
    }
  },

  /** DELETE /api/v1/do-t/records/:id —— 软删除 */
  async deleteRecord(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.deleteRecord(userId, parseId(c.req.param('id')));
      await syncAfterRecordsDeleted(userId, (data as any).affected);
      const { affected: _affected, ...payload } = data as any;
      return c.json(success(payload));
    } catch (error) {
      return handleError(c, error, '删除做T 记录');
    }
  },

  /** POST /api/v1/do-t/records/:id/fills —— 登记第二腿 */
  async addFill(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.addFill(userId, parseId(c.req.param('id')), await readJson(c));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '登记做T 第二腿');
    }
  },

  /** DELETE /api/v1/do-t/records/:id/fills/:fillId —— 删除某笔第二腿 */
  async removeFill(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.removeFill(
        userId,
        parseId(c.req.param('id')),
        parseId(c.req.param('fillId')),
      );
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '删除做T 成交明细');
    }
  },

  /** POST /api/v1/do-t/records/:id/close —— 结束未完成记录 */
  async closeRecord(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.closeRecord(userId, parseId(c.req.param('id')), await readJson(c));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '结束做T 记录');
    }
  },

  /** PATCH /api/v1/do-t/records/:id/extend-validity —— 条件单延期（只改有效天数） */
  async extendValidity(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTRecordService.extendValidity(
        userId,
        parseId(c.req.param('id')),
        await readJson(c),
      );
      return c.json(success(data, `已延期 ${data.extraDays} 天`));
    } catch (error) {
      return handleError(c, error, '条件单延期');
    }
  },

  /* ==================== 做T 监听名单（P1 候选集合，P0 只落数据） ==================== */

  /** GET /api/v1/do-t/entries —— 统一列表（做T 记录 + 监听股票，服务端分页） */
  async listEntries(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTEntryService.listEntries(userId, {
        entryType: c.req.query('entryType'),
        status: c.req.query('status'),
        dateFrom: c.req.query('dateFrom'),
        dateTo: c.req.query('dateTo'),
        stockCode: c.req.query('stockCode'),
        keyword: c.req.query('keyword'),
        conditionOrderStatus: c.req.query('conditionOrderStatus'),
        sortField: c.req.query('sortField'),
        sortOrder: c.req.query('sortOrder') === 'asc' ? 'asc' : 'desc',
        page: c.req.query('page') ? Number(c.req.query('page')) : undefined,
        pageSize: c.req.query('pageSize') ? Number(c.req.query('pageSize')) : undefined,
      });
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '查询做T 统一列表');
    }
  },

  /** POST /api/v1/do-t/entries/batch-delete —— 统一列表批量软删（两类混合，整批事务） */
  async batchRemoveEntries(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTEntryService.batchRemove(userId, await readJson(c));
      await syncAfterRecordsDeleted(userId, (data as any).affected);
      const { affected: _affected, ...payload } = data as any;
      return c.json(success(payload, `已删除 ${payload.total} 条（做T记录 ${payload.deleted.records} / 监听股票 ${payload.deleted.watches}）`));
    } catch (error) {
      return handleError(c, error, '批量删除做T 列表条目');
    }
  },

  /** GET /api/v1/do-t/watchlist —— 监听名单（含上限与过期统计，前端展示 n/50） */
  async listWatchlist(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTWatchService.list(
        userId,
        c.req.query('status'),
        c.req.query('withQuote') === '1',
      );
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '查询做T 监听名单');
    }
  },

  /** POST /api/v1/do-t/watchlist —— 添加（重复代码幂等返回） */
  async addWatchStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTWatchService.add(userId, await readJson(c));
      return c.json(success(data, data.duplicated ? '该股票已在监听名单中' : '已加入监听名单'));
    } catch (error) {
      return handleError(c, error, '添加做T 监听股票');
    }
  },

  /** PATCH /api/v1/do-t/watchlist/:id —— 改备注 / 目标买入价 */
  async updateWatchStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTWatchService.update(userId, parseId(c.req.param('id')), await readJson(c));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '编辑做T 监听股票');
    }
  },

  /** POST /api/v1/do-t/watchlist/:id/renew —— 续期（重置 start/end，状态回 ACTIVE） */
  async renewWatchStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTWatchService.renew(userId, parseId(c.req.param('id')), await readJson(c));
      return c.json(success(data, '已续期监听'));
    } catch (error) {
      return handleError(c, error, '续期做T 监听股票');
    }
  },

  /** DELETE /api/v1/do-t/watchlist/:id —— 软删除 */
  async removeWatchStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTWatchService.remove(userId, parseId(c.req.param('id')));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '移除做T 监听股票');
    }
  },

  /** GET /api/v1/do-t/alerts —— 提醒列表（since/unread/limit；宿主 30s 轮询用 unread=1） */
  async listAlerts(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTAlertService.list(userId, {
        since: c.req.query('since') || undefined,
        unread: c.req.query('unread') === '1',
        limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
      });
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '查询做T 提醒');
    }
  },

  /** POST /api/v1/do-t/alerts/:id/read —— 标记已读（点击通知/卡片即已读，幂等） */
  async readAlert(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const data = await doTAlertService.markRead(userId, String(c.req.param('id')));
      return c.json(success(data));
    } catch (error) {
      return handleError(c, error, '已读作T 提醒');
    }
  },

  /** POST /api/v1/do-t/alerts/:id/mute —— 静音该股该条件（body: { minutes? }，默认配置 30 分钟） */
  async muteAlert(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await readJson(c) as { minutes?: number } | null;
      const data = await doTAlertService.mute(userId, String(c.req.param('id')), body?.minutes);
      return c.json(success(data, '已静音该提醒'));
    } catch (error) {
      return handleError(c, error, '静音做T 提醒');
    }
  },
};
