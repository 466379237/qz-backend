import { eq, and, isNull } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { stopLossConfigs, stockPool } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { StopLossConfig, SaveStopLossDto } from '../types/index.js';

/**
 * 止损配置服务
 * 管理每只持仓股票的止损线配置（固定价格/比例止损/追踪止损）
 */
export class StopLossService {
  /**
   * 创建或更新止损配置
   * @param data 止损配置数据
   */
  async saveConfig(data: SaveStopLossDto): Promise<StopLossConfig> {
    const db = getDb();
    
    // 查询是否已存在配置
    const existing = await db
      .select()
      .from(stopLossConfigs)
      .where(
        and(
          eq(stopLossConfigs.stockCode, data.stockCode),
          isNull(stopLossConfigs.deletedAt)
        )
      )
      .limit(1);
    
    if (existing.length > 0) {
      // 更新现有配置
      await db
        .update(stopLossConfigs)
        .set({
          stopLossPrice: data.stopLossPrice?.toString() || null,
          stopLossRatio: data.stopLossRatio?.toString() || null,
          trailingStopRatio: data.trailingStopRatio?.toString() || null,
          warningLine: data.warningLine?.toString() || '4.00',
          withdrawalLine: data.withdrawalLine?.toString() || '8.00',
          holdingStatus: data.holdingStatus || undefined,
          isActive: data.isActive !== undefined ? data.isActive : true,
          updatedAt: new Date(),
        })
        .where(eq(stopLossConfigs.id, existing[0].id));
      
      logger.info(`更新止损配置: ${data.stockCode}`);
      
      // 返回更新后的配置
      const updated = await db
        .select()
        .from(stopLossConfigs)
        .where(eq(stopLossConfigs.id, existing[0].id))
        .limit(1);
      
      // 同步更新股池
      await this.syncPool(data.stockCode, data);
      
      return this.formatConfig(updated[0]);
    } else {
      // 创建新配置
      const result = await db
        .insert(stopLossConfigs)
        .values({
          uuid: generateUuid(),
          stockCode: data.stockCode,
          stopLossPrice: data.stopLossPrice?.toString() || null,
          stopLossRatio: data.stopLossRatio?.toString() || null,
          trailingStopRatio: data.trailingStopRatio?.toString() || null,
          warningLine: data.warningLine?.toString() || null,
          withdrawalLine: data.withdrawalLine?.toString() || null,
          holdingStatus: data.holdingStatus || '持有',
          isActive: data.isActive !== undefined ? data.isActive : true,
        })
        .$returningId();
      
      const configId = result[0]?.id;
      logger.info(`创建止损配置: id=${configId}, ${data.stockCode}`);
      
      // 同步更新股池
      await this.syncPool(data.stockCode, data);
      
      // 返回新创建的配置
      const created = await db
        .select()
        .from(stopLossConfigs)
        .where(eq(stopLossConfigs.id, configId))
        .limit(1);
      
      return this.formatConfig(created[0]);
    }
  }
  
  /**
   * 同步更新股池的警戒线/撤离线/持股状态
   */
  private async syncPool(stockCode: string, data: SaveStopLossDto): Promise<void> {
    const db = getDb();
    const poolRecord = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), isNull(stockPool.deletedAt)))
      .limit(1);

    if (poolRecord.length > 0) {
      const poolUpdate: Record<string, any> = { updatedAt: new Date() };
      if (data.warningLine !== undefined) poolUpdate.warningLine = data.warningLine.toString();
      if (data.withdrawalLine !== undefined) poolUpdate.withdrawalLine = data.withdrawalLine.toString();
      if (data.holdingStatus !== undefined) poolUpdate.stockStatus = data.holdingStatus;
      await db.update(stockPool).set(poolUpdate).where(eq(stockPool.id, poolRecord[0].id));
      logger.info(`股池同步: ${stockCode} 警戒线/撤离线/持股状态已更新`);
    }
  }

  /**
   * 获取止损配置
   * @param stockCode 股票代码
   */
  async getConfig(stockCode: string): Promise<StopLossConfig | null> {
    const db = getDb();
    
    const result = await db
      .select()
      .from(stopLossConfigs)
      .where(
        and(
          eq(stopLossConfigs.stockCode, stockCode),
          isNull(stopLossConfigs.deletedAt)
        )
      )
      .limit(1);
    
    if (result.length === 0) {
      return null;
    }
    
    return this.formatConfig(result[0]);
  }
  
  /**
   * 删除止损配置（逻辑删除）
   * @param stockCode 股票代码
   */
  async deleteConfig(stockCode: string): Promise<void> {
    const db = getDb();
    
    await db
      .update(stopLossConfigs)
      .set({
        deletedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(stopLossConfigs.stockCode, stockCode));
    
    logger.info(`删除止损配置: ${stockCode}`);
  }
  
  /**
   * 检查是否触发止损
   * 根据配置的止损方式判断是否触发止损
   * @param stockCode 股票代码
   * @param currentPrice 当前价格
   * @param avgCostPrice 成本均价
   * @param highestPrice 本轮次最高价
   */
  async checkStopLossTrigger(
    stockCode: string,
    currentPrice: number,
    avgCostPrice: number,
    highestPrice: number
  ): Promise<{ triggered: boolean; stopLossPrice?: number; trailingStopPrice?: number }> {
    const config = await this.getConfig(stockCode);
    
    if (!config || !config.isActive) {
      return { triggered: false };
    }
    
    // 1. 固定价格止损：当前价 <= 止损价
    if (config.stopLossPrice !== undefined && config.stopLossPrice !== null) {
      if (currentPrice <= config.stopLossPrice) {
        logger.info(`触发固定价格止损: ${stockCode}, 当前价=${currentPrice}, 止损价=${config.stopLossPrice}`);
        return { triggered: true, stopLossPrice: config.stopLossPrice };
      }
    }
    
    // 2. 比例止损：盈亏比例 <= 止损比例
    if (config.stopLossRatio !== undefined && config.stopLossRatio !== null) {
      const pnlRatio = ((currentPrice - avgCostPrice) / avgCostPrice) * 100;
      if (pnlRatio <= config.stopLossRatio) {
        logger.info(`触发比例止损: ${stockCode}, 盈亏比例=${pnlRatio}%, 止损比例=${config.stopLossRatio}%`);
        return { triggered: true, stopLossPrice: avgCostPrice * (1 + config.stopLossRatio / 100) };
      }
    }
    
    // 3. 追踪止损：从最高价回落比例 >= 追踪止损比例
    if (config.trailingStopRatio !== undefined && config.trailingStopRatio !== null && highestPrice > 0) {
      const dropRatio = ((highestPrice - currentPrice) / highestPrice) * 100;
      if (dropRatio >= config.trailingStopRatio) {
        const trailingStopPrice = highestPrice * (1 - config.trailingStopRatio / 100);
        logger.info(`触发追踪止损: ${stockCode}, 回落比例=${dropRatio}%, 追踪止损比例=${config.trailingStopRatio}%`);
        return { triggered: true, trailingStopPrice };
      }
    }
    
    return { triggered: false };
  }
  
  /**
   * 计算追踪止损价
   * @param highestPrice 最高价
   * @param trailingStopRatio 追踪止损比例
   */
  calculateTrailingStopPrice(highestPrice: number, trailingStopRatio: number): number {
    return highestPrice * (1 - trailingStopRatio / 100);
  }
  
  /**
   * 格式化止损配置数据
   */
  private formatConfig(config: any): StopLossConfig {
    return {
      id: config.id,
      stockCode: config.stockCode,
      stopLossPrice: config.stopLossPrice ? parseFloat(config.stopLossPrice) : undefined,
      stopLossRatio: config.stopLossRatio ? parseFloat(config.stopLossRatio) : undefined,
      trailingStopRatio: config.trailingStopRatio ? parseFloat(config.trailingStopRatio) : undefined,
      warningLine: config.warningLine ? parseFloat(config.warningLine) : undefined,
      withdrawalLine: config.withdrawalLine ? parseFloat(config.withdrawalLine) : undefined,
      holdingStatus: config.holdingStatus || '持有',
      isActive: config.isActive,
      createdAt: config.createdAt.toISOString(),
      updatedAt: config.updatedAt.toISOString(),
    };
  }
}

export const stopLossService = new StopLossService();
