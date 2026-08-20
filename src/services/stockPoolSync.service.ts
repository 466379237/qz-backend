import { eq, and, isNull, inArray } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { stockPool, users } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { dataDictService } from './dataDict.service.js';

/** 冲突策略：跳过已存在 / 覆盖元字段 / 按 updatedAt 选新者 */
export type ConflictStrategy = 'SKIP' | 'OVERWRITE' | 'NEWER';

export type SecurityType = 'STOCK' | 'CB' | 'ETF';

export interface StockPoolSyncParams {
  sourceUserId: number;
  targetUserIds: number[];
  securityTypes?: SecurityType[];
  stockCodes?: string[];
  conflictStrategy: ConflictStrategy;
}

export interface StockPoolSyncTargetResult {
  userId: number;
  username: string;
  created: number;
  overwritten: number;
  skipped: number;
  failed: number;
  errors: string[];
}

export interface StockPoolSyncResult {
  totals: {
    sourceCount: number;
    created: number;
    overwritten: number;
    skipped: number;
    failed: number;
  };
  perTarget: StockPoolSyncTargetResult[];
}

/**
 * ============================================================
 * 股池跨账户同步服务
 * 仅同步「元数据字段」，禁止同步持仓动态字段
 * ============================================================
 */
export class StockPoolSyncService {
  /**
   * 可同步元数据字段白名单（严格对照 db/schema.ts 的 stock_pool 表）
   * 新增表字段时，若属于跨账户共享元数据，需补充到此处；
   * 否则保持默认，避免污染目标账户的持仓数据。
   */
  private readonly META_FIELDS: Array<keyof typeof stockPool._.columns> = [
    'stockCode',
    'stockName',
    'securityType',
    'warningLine',
    'withdrawalLine',
    'stockStatus',
    'dkStatus',
    'bollStatus',
    'skdjStatus',
    'macdStatus',
    'volumeStatus',
    'industry',
    'note',
    'stockSource',
    'channelBuyRange',
    'channelStopLossRange',
    'channelPosition',
    'gridTrading',
    'stockTags',
    'tradingStrategy',
    'stockLock',
    'amountLock',
    'stopProfitLoss',
    'pullbackSellPeak',
    'pullbackSellCumulative',
    'bounceBuyLow',
    'bounceBuyCumulative',
    'remark',
    'trendType',
    'trendDays',
  ];

  /**
   * 显式排除的动态字段（用于代码自查 / 防止未来误添加）
   * userId / id / uuid 因属行标识，同步时必然重写，此处单独处理。
   */
  private readonly EXCLUDED_DYNAMIC_FIELDS = [
    'quantity',
    'costPrice',
    'latestPrice',
    'marketValue',
    'unrealizedPnl',
    'pnlRatio',
    'highestProfit',
    'currentDrawdown',
    'highestPrice',
    'warningPrice',
    'withdrawalPrice',
    'isProfit',
    'dangerLevel',
    'gridTier',
    'version',
    'roundHoldingCost',
    'createdAt',
    'updatedAt',
    'deletedAt',
    'deletedBy',
  ] as const;

  /**
   * 从源记录中提取元数据字段（用于 insert / update 的 set 数据）
   */
  private buildMetaPatch(source: any): Record<string, any> {
    const patch: Record<string, any> = {};
    for (const col of this.META_FIELDS) {
      if (col in source && source[col] !== undefined) {
        patch[col as string] = source[col];
      }
    }
    return patch;
  }

  /**
   * 校验用户存在性，返回 userId -> username 映射
   */
  private async validateUsers(userIds: number[]): Promise<Map<number, string>> {
    if (userIds.length === 0) return new Map();
    const db = getDb();
    const rows = await db
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(inArray(users.id, userIds));
    const map = new Map<number, string>();
    for (const r of rows) map.set(r.id, r.username);
    return map;
  }

  /**
   * 执行股池同步
   */
  async sync(params: StockPoolSyncParams): Promise<StockPoolSyncResult> {
    const { sourceUserId, targetUserIds, conflictStrategy } = params;
    const db = getDb();

    // ---------- 1. 参数/存在性校验 ----------
    const allUserIds = [sourceUserId, ...targetUserIds];
    const userMap = await this.validateUsers(allUserIds);
    if (!userMap.has(sourceUserId)) {
      throw new Error(`源账户不存在 (sourceUserId=${sourceUserId})`);
    }
    const missingTargets = targetUserIds.filter((id) => !userMap.has(id));
    if (missingTargets.length > 0) {
      throw new Error(`目标账户不存在: [${missingTargets.join(', ')}]`);
    }

    // ---------- 2. 取 pullback 默认值（用于 insert 新记录补齐 warningLine/withdrawalLine） ----------
    const pullbackDefaults = await dataDictService.getPullbackLineDefaults();

    // ---------- 3. 查询源股池数据 ----------
    const srcConditions: any[] = [eq(stockPool.userId, sourceUserId), isNull(stockPool.deletedAt)];
    const hasStockCodeFilter = Array.isArray(params.stockCodes) && params.stockCodes.length > 0;
    if (hasStockCodeFilter) {
      // 按代码过滤时忽略 securityTypes 过滤
      srcConditions.push(inArray(stockPool.stockCode, params.stockCodes!));
    } else if (Array.isArray(params.securityTypes) && params.securityTypes.length > 0) {
      srcConditions.push(inArray(stockPool.securityType, params.securityTypes));
    }
    const srcRecords = await db.select().from(stockPool).where(and(...srcConditions));
    const sourceCount = srcRecords.length;

    // ---------- 4. 对每个目标账户执行同步 ----------
    const perTarget: StockPoolSyncTargetResult[] = [];
    let totals = { sourceCount, created: 0, overwritten: 0, skipped: 0, failed: 0 };

    for (const targetUserId of targetUserIds) {
      const username = userMap.get(targetUserId) || String(targetUserId);
      const targetResult: StockPoolSyncTargetResult = {
        userId: targetUserId,
        username,
        created: 0,
        overwritten: 0,
        skipped: 0,
        failed: 0,
        errors: [],
      };

      try {
        // 每个目标账户一个事务，避免单账户失败影响其它
        await db.transaction(async (tx) => {
          const existingRows = await tx
            .select()
            .from(stockPool)
            .where(and(eq(stockPool.userId, targetUserId), isNull(stockPool.deletedAt)));
          const existingByCode = new Map<string, any>();
          for (const r of existingRows) existingByCode.set(r.stockCode, r);

          for (const src of srcRecords) {
            const code = src.stockCode as string;
            const exist = existingByCode.get(code);
            try {
              if (!exist) {
                // ----- 目标不存在：insert 元字段 + 补齐默认 -----
                const meta = this.buildMetaPatch(src);
                const insertRow: Record<string, any> = {
                  uuid: generateUuid(),
                  userId: targetUserId,
                  ...meta,
                  // 对 warningLine / withdrawalLine 缺省补齐（保持与 stockPoolService.create 一致）
                  warningLine: meta.warningLine !== undefined && meta.warningLine !== null
                    ? meta.warningLine
                    : pullbackDefaults.warningLine,
                  withdrawalLine: meta.withdrawalLine !== undefined && meta.withdrawalLine !== null
                    ? meta.withdrawalLine
                    : pullbackDefaults.withdrawalLine,
                  // 其它动态字段走 DB 默认值，此处不设置，避免带入源账户数值
                  // quantity 默认 0，costPrice / latestPrice / marketValue 等均保持 DB 默认
                };
                // 显式保证 EXCLUDED_DYNAMIC_FIELDS 中的字段不会被写入（二次兜底）
                for (const k of this.EXCLUDED_DYNAMIC_FIELDS) {
                  if (k in insertRow) delete (insertRow as any)[k];
                }
                await tx.insert(stockPool).values(insertRow as any);
                targetResult.created += 1;
              } else {
                // ----- 目标已存在：按冲突策略处理 -----
                if (conflictStrategy === 'SKIP') {
                  targetResult.skipped += 1;
                } else if (conflictStrategy === 'OVERWRITE') {
                  const meta = this.buildMetaPatch(src);
                  // 二次确认：绝对不触碰动态字段
                  for (const k of this.EXCLUDED_DYNAMIC_FIELDS) {
                    if (k in meta) delete (meta as any)[k];
                  }
                  meta.updatedAt = new Date();
                  await tx
                    .update(stockPool)
                    .set(meta as any)
                    .where(eq(stockPool.id, exist.id));
                  targetResult.overwritten += 1;
                } else if (conflictStrategy === 'NEWER') {
                  const srcUpdated = new Date(src.updatedAt).getTime();
                  const tgtUpdated = new Date(exist.updatedAt).getTime();
                  if (srcUpdated > tgtUpdated) {
                    const meta = this.buildMetaPatch(src);
                    for (const k of this.EXCLUDED_DYNAMIC_FIELDS) {
                      if (k in meta) delete (meta as any)[k];
                    }
                    meta.updatedAt = new Date();
                    await tx
                      .update(stockPool)
                      .set(meta as any)
                      .where(eq(stockPool.id, exist.id));
                    targetResult.overwritten += 1;
                  } else {
                    targetResult.skipped += 1;
                  }
                }
              }
            } catch (rowErr: any) {
              targetResult.failed += 1;
              targetResult.errors.push(
                `[${code}] ${rowErr?.message || String(rowErr)}`
              );
              logger.warn(
                `[StockPoolSync] 单条同步失败 source=${sourceUserId}->target=${targetUserId} code=${code}:`,
                rowErr?.message
              );
            }
          }
        });
      } catch (txErr: any) {
        targetResult.failed = Math.max(
          targetResult.failed,
          sourceCount - targetResult.created - targetResult.overwritten - targetResult.skipped,
          1
        );
        targetResult.errors.unshift(`事务失败：${txErr?.message || String(txErr)}`);
        logger.error(
          `[StockPoolSync] 目标账户事务失败 target=${targetUserId}:`,
          txErr?.message
        );
      }

      perTarget.push(targetResult);
      totals.created += targetResult.created;
      totals.overwritten += targetResult.overwritten;
      totals.skipped += targetResult.skipped;
      totals.failed += targetResult.failed;
    }

    logger.info(
      `[StockPoolSync] 完成 source=${sourceUserId} targets=[${targetUserIds.join(',')}] strategy=${conflictStrategy} totals=`,
      JSON.stringify(totals)
    );

    return { totals, perTarget };
  }
}

export const stockPoolSyncService = new StockPoolSyncService();
