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
   * @param data 止损配置数据
   */
  async saveConfig(data: SaveStopLossDto): Promise<StopLossConfig> {
    const db = getDb();
    const pullbackDefaults = await dataDictService.getPullbackLineDefaults();

    // 查询 stock_pool 是否已存在该股票
    const existing = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, data.stockCode), isNull(stockPool.deletedAt)))
      .limit(1);

    if (existing.length > 0) {
      // 更新
      const updateData: Record<string, any> = { updatedAt: new Date() };
      if (data.warningLine !== undefined) updateData.warningLine = data.warningLine.toString();
      else updateData.warningLine = pullbackDefaults.warningLine;
      if (data.withdrawalLine !== undefined) updateData.withdrawalLine = data.withdrawalLine.toString();
      else updateData.withdrawalLine = pullbackDefaults.withdrawalLine;
      if (data.holdingStatus !== undefined) updateData.stockStatus = data.holdingStatus;

      await db
        .update(stockPool)
        .set(updateData)
        .where(eq(stockPool.id, existing[0].id));

      logger.info(`止损配置已保存（stock_pool）: ${data.stockCode}`);

      const updated = await db
        .select()
        .from(stockPool)
        .where(eq(stockPool.id, existing[0].id))
        .limit(1);

      return this.formatConfig(updated[0]);
    } else {
      // stock_pool 没有该股票记录 → 只写入有值字段
      const updateData: Record<string, any> = { updatedAt: new Date() };
      if (data.warningLine !== undefined) updateData.warningLine = data.warningLine.toString();
      if (data.withdrawalLine !== undefined) updateData.withdrawalLine = data.withdrawalLine.toString();
      if (data.holdingStatus !== undefined) updateData.stockStatus = data.holdingStatus;

      // 如果没有任何字段可写，直接返回空配置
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
        .where(eq(stockPool.stockCode, data.stockCode));

      logger.info(`止损配置已保存（无股票记录，仅更新字段）: ${data.stockCode}`);

      return this.formatConfig({ stockCode: data.stockCode, ...updateData } as any);
    }
  }

  /**
   * 获取止损配置（从 stock_pool 读取）
   * @param stockCode 股票代码
   */
  async getConfig(stockCode: string): Promise<StopLossConfig | null> {
    const db = getDb();

    const result = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), isNull(stockPool.deletedAt)))
      .limit(1);

    if (result.length === 0) {
      return null;
    }

    return this.formatConfig(result[0]);
  }

  /**
   * 清除止损配置（清空 stock_pool 中的相关字段）
   * @param stockCode 股票代码
   */
  async deleteConfig(stockCode: string): Promise<void> {
    const db = getDb();

    await db
      .update(stockPool)
      .set({
        warningLine: null,
        withdrawalLine: null,
        stockStatus: '持有',
        updatedAt: new Date(),
      } as any)
      .where(and(eq(stockPool.stockCode, stockCode), isNull(stockPool.deletedAt)));

    logger.info(`止损配置已清除: ${stockCode}`);
  }

  /**
   * 检查是否触发止损（已废弃，始终返回 false）
   * 固定止损/比例止损/追踪止损功能已移除
   */
  async checkStopLossTrigger(
    _stockCode: string,
    _currentPrice: number,
    _avgCostPrice: number,
    _highestPrice: number
  ): Promise<{ triggered: boolean; stopLossPrice?: number; trailingStopPrice?: number }> {
    return { triggered: false };
  }

  /**
   * 计算追踪止损价（已废弃，保留方法签名）
   */
  calculateTrailingStopPrice(_highestPrice: number, _trailingStopRatio: number): number {
    return 0;
  }

  /**
   * 格式化止损配置数据
   */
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
