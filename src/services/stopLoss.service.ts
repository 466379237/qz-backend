import { eq, and, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockPool } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { StopLossConfig, SaveStopLossDto } from '../types/index.js';
import { dataDictService } from './dataDict.service.js';

/**
 * 止损配置服务
 * 数据源统一改为 stock_pool 表（stop_loss_configs 已废弃）
 */
export class StopLossService {
  /**
   * 创建或更新止损配置（直写 stock_pool）
   */
  async saveConfig(userId: number, data: SaveStopLossDto): Promise<StopLossConfig> {
    const db = getDb();
    const pullbackDefaults = await dataDictService.getPullbackLineDefaults();

    const existing = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, data.stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);

    if (existing.length > 0) {
      const updateData: Record<string, any> = { updatedAt: new Date() };
      if (data.warningLine !== undefined) updateData.warningLine = data.warningLine.toString();
      else updateData.warningLine = pullbackDefaults.warningLine;
      if (data.withdrawalLine !== undefined) updateData.withdrawalLine = data.withdrawalLine.toString();
      else updateData.withdrawalLine = pullbackDefaults.withdrawalLine;
      if (data.holdingStatus !== undefined) updateData.stockStatus = data.holdingStatus;

      await db
        .update(stockPool)
        .set(updateData)
        .where(and(eq(stockPool.id, existing[0].id), eq(stockPool.userId, userId)));

      logger.info(`止损配置已保存（stock_pool）: ${data.stockCode}`);

      const updated = await db
        .select()
        .from(stockPool)
        .where(and(eq(stockPool.id, existing[0].id), eq(stockPool.userId, userId)))
        .limit(1);

      return this.formatConfig(updated[0]);
    } else {
      const updateData: Record<string, any> = { updatedAt: new Date() };
      if (data.warningLine !== undefined) updateData.warningLine = data.warningLine.toString();
      if (data.withdrawalLine !== undefined) updateData.withdrawalLine = data.withdrawalLine.toString();
      if (data.holdingStatus !== undefined) updateData.stockStatus = data.holdingStatus;

      if (Object.keys(updateData).length <= 1) {
        return {
          stockCode: data.stockCode,
          isActive: false,
          warningLine: undefined,
          withdrawalLine: undefined,
          holdingStatus: undefined,
        };
      }

      await db
        .update(stockPool)
        .set(updateData)
        .where(and(eq(stockPool.stockCode, data.stockCode), eq(stockPool.userId, userId)));

      logger.info(`止损配置已保存（无股票记录，仅更新字段）: ${data.stockCode}`);

      return this.formatConfig({ stockCode: data.stockCode, ...updateData } as any);
    }
  }

  /**
   * 获取止损配置（从 stock_pool 读取）
   */
  async getConfig(userId: number, stockCode: string): Promise<StopLossConfig | null> {
    const db = getDb();

    const result = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);

    if (result.length === 0) {
      return null;
    }

    return this.formatConfig(result[0]);
  }

  /**
   * 清除止损配置（清空 stock_pool 中的相关字段）
   */
  async deleteConfig(userId: number, stockCode: string): Promise<void> {
    const db = getDb();

    await db
      .update(stockPool)
      .set({
        warningLine: null,
        withdrawalLine: null,
        stockStatus: '持有',
        updatedAt: new Date(),
      } as any)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));

    logger.info(`止损配置已清除: ${stockCode}`);
  }

  async checkStopLossTrigger(
    _stockCode: string,
    _currentPrice: number,
    _avgCostPrice: number,
    _highestPrice: number
  ): Promise<{ triggered: boolean; stopLossPrice?: number; trailingStopPrice?: number }> {
    return { triggered: false };
  }

  calculateTrailingStopPrice(_highestPrice: number, _trailingStopRatio: number): number {
    return 0;
  }

  private formatConfig(config: any): StopLossConfig {
    return {
      stockCode: config.stockCode,
      warningLine: config.warningLine ? parseFloat(config.warningLine) : undefined,
      withdrawalLine: config.withdrawalLine ? parseFloat(config.withdrawalLine) : undefined,
      holdingStatus: config.stockStatus || '持有',
      isActive: true,
      createdAt: config.createdAt?.toISOString?.() ?? undefined,
      updatedAt: config.updatedAt?.toISOString?.() ?? undefined,
    };
  }
}

export const stopLossService = new StopLossService();
