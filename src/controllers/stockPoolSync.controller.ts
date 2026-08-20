import { Context } from 'hono';
import { stockPoolSyncService, type ConflictStrategy, type SecurityType } from '../services/stockPoolSync.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

const VALID_STRATEGIES: ConflictStrategy[] = ['SKIP', 'OVERWRITE', 'NEWER'];
const VALID_SECURITY_TYPES: SecurityType[] = ['STOCK', 'CB', 'ETF'];

/**
 * 股池跨账户同步控制器（仅 SUPER_ADMIN）
 */
export const stockPoolSyncController = {
  /**
   * POST /api/v1/stock-pool-sync/sync
   * body: { sourceUserId, targetUserIds, securityTypes?, stockCodes?, conflictStrategy }
   */
  async sync(c: Context) {
    try {
      let body: any;
      try {
        body = await c.req.json();
      } catch {
        return c.json(fail(1001, '请求体必须为合法 JSON'));
      }

      // ---------- 参数校验 ----------
      const errors: string[] = [];

      const sourceUserId = Number(body.sourceUserId);
      if (!Number.isFinite(sourceUserId) || sourceUserId <= 0) {
        errors.push('sourceUserId 必须为正整数');
      }

      const targetUserIdsRaw = body.targetUserIds;
      if (!Array.isArray(targetUserIdsRaw) || targetUserIdsRaw.length === 0) {
        errors.push('targetUserIds 必须为非空数组');
      }
      const targetUserIds: number[] = [];
      if (Array.isArray(targetUserIdsRaw)) {
        for (const v of targetUserIdsRaw) {
          const n = Number(v);
          if (!Number.isFinite(n) || n <= 0) {
            errors.push('targetUserIds 中每项必须为正整数');
            break;
          }
          targetUserIds.push(n);
        }
        if (targetUserIds.includes(sourceUserId)) {
          errors.push('targetUserIds 不能包含源账户自身');
        }
        if (new Set(targetUserIds).size !== targetUserIds.length) {
          errors.push('targetUserIds 存在重复项');
        }
      }

      const conflictStrategy = body.conflictStrategy as ConflictStrategy | undefined;
      if (!conflictStrategy || !VALID_STRATEGIES.includes(conflictStrategy)) {
        errors.push(`conflictStrategy 必须为: ${VALID_STRATEGIES.join(' / ')}`);
      }

      let securityTypes: SecurityType[] | undefined;
      if (body.securityTypes !== undefined && body.securityTypes !== null) {
        if (!Array.isArray(body.securityTypes)) {
          errors.push('securityTypes 必须为数组');
        } else {
          const bad = (body.securityTypes as any[]).filter(
            (t) => !VALID_SECURITY_TYPES.includes(t as SecurityType)
          );
          if (bad.length > 0) {
            errors.push(`securityTypes 只允许: ${VALID_SECURITY_TYPES.join(' / ')}`);
          } else {
            securityTypes = body.securityTypes as SecurityType[];
          }
        }
      }

      let stockCodes: string[] | undefined;
      if (body.stockCodes !== undefined && body.stockCodes !== null) {
        if (!Array.isArray(body.stockCodes)) {
          errors.push('stockCodes 必须为字符串数组');
        } else {
          const bad = (body.stockCodes as any[]).filter(
            (s) => typeof s !== 'string' || s.trim().length === 0
          );
          if (bad.length > 0) {
            errors.push('stockCodes 中每项必须为非空字符串');
          } else {
            stockCodes = (body.stockCodes as string[]).map((s) => s.trim());
          }
        }
      }

      if (errors.length > 0) {
        return c.json(fail(1001, errors.join('；')));
      }

      const result = await stockPoolSyncService.sync({
        sourceUserId,
        targetUserIds,
        securityTypes,
        stockCodes,
        conflictStrategy,
      });

      return c.json(success(result, '同步完成'));
    } catch (error: any) {
      logger.error('股池跨账户同步失败:', error?.message || error);
      return c.json(fail(5000, error?.message || '服务器内部错误'));
    }
  },
};
