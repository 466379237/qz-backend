import { eq, and, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockPool } from '../db/schema.js';
import { weeklyPlanService } from './weeklyPlan.service.js';
import { watchlistService } from './watchlist.service.js';
import { strategyIndicatorService } from '../modules/data-analysis/providers/strategyIndicator.provider.js';

/**
 * 首页聚合数据服务
 * 聚合待办计划、持有中、来源占比、关注股票等数据，供 /home 首页一次请求展示
 */
export class HomeService {

  /**
   * 获取首页聚合数据
   */
  async getOverview(userId: number) {
    const [pendingPlans, holdingData, watchStocks] = await Promise.all([
      this.getPendingPlans(userId),
      this.getHoldingsData(userId),
      this.getWatchStocks(userId),
    ]);

    // 临近止损风险清单：首页 L1③「重点亏损/临近止损」模块数据源
    const riskStocks = await this.getRiskStocks(userId);

    return {
      pendingPlans,
      holdings: holdingData.holdings,
      sourceRatios: holdingData.sourceRatios,
      watchStocks,
      riskStocks,
    };
  }

  /**
   * 临近止损风险清单（亏损持仓中设置了止损价的股票）
   * 口径：quantity>0、未删、unrealizedPnl<0、stopLossPrice>0（未设止损价无法计算距离，不纳入）
   * 距止损% = (最新价 - 止损价) / 最新价 × 100，升序（越近越危险）
   */
  private async getRiskStocks(userId: number): Promise<any[]> {
    const db = getDb();

    const records = await db
      .select({
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
        securityType: stockPool.securityType,
        latestPrice: stockPool.latestPrice,
        stopLossPrice: stockPool.stopLossPrice,
        warningPrice: stockPool.warningPrice,
        withdrawalPrice: stockPool.withdrawalPrice,
        unrealizedPnl: stockPool.unrealizedPnl,
        pnlRatio: stockPool.pnlRatio,
        dangerLevel: stockPool.dangerLevel,
        trendType: stockPool.trendType,
        trendDays: stockPool.trendDays,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        sql`${stockPool.quantity} > 0`,
        sql`${stockPool.unrealizedPnl} < 0`,
        sql`${stockPool.stopLossPrice} > 0`,
        isNull(stockPool.deletedAt),
      ));

    return records
      .map((r) => {
        const latestPrice = Number(r.latestPrice) || 0;
        const stopLossPrice = Number(r.stopLossPrice) || 0;
        // latestPrice 异常为 0 时无法计算距离，按 0 处理（前端仍可见该股，距止损显示 0%）
        const distanceToStopLossPct = latestPrice > 0
          ? Math.round(((latestPrice - stopLossPrice) / latestPrice) * 10000) / 100
          : 0;
        return {
          stockCode: r.stockCode,
          stockName: r.stockName,
          securityType: r.securityType || 'STOCK',
          latestPrice,
          stopLossPrice,
          warningPrice: Number(r.warningPrice) || null,
          withdrawalPrice: Number(r.withdrawalPrice) || null,
          unrealizedPnl: Number(r.unrealizedPnl) || 0,
          pnlRatio: Number(r.pnlRatio) || 0,
          dangerLevel: r.dangerLevel || null,
          trendType: r.trendType || null,
          trendDays: r.trendDays ?? null,
          distanceToStopLossPct,
        };
      })
      .sort((a, b) => a.distanceToStopLossPct - b.distanceToStopLossPct);
  }

  /**
   * 待办计划（status=PENDING，未来5天，最多 10 条）
   */
  private async getPendingPlans(userId: number): Promise<any[]> {
    const now = new Date();

    // 时间窗口：今天(含) ~ 今天+5天(含)；日期为 YYYY-MM-DD，字符串字典序即日期顺序
    const pad = (n: number) => String(n).padStart(2, '0');
    const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const end = new Date(now);
    end.setDate(end.getDate() + 5);
    const todayStr = fmt(now);
    const endStr = fmt(end);

    // 按日期范围查询（不再按"本周"圈定，避免下周7天内的计划被漏掉）
    const result = await weeklyPlanService.getWeeklyPlans(userId, {
      status: 'PENDING',
      startDate: todayStr,
      endDate: endStr,
      pageSize: 100,
    });

    // 兜底过滤：planDate 统一归一化为本地 YYYY-MM-DD 后再比较
    // （date 模式列返回 Date 对象，直接 String() 会变成 "Mon Aug 24..." 导致日期比较失真）
    const normalize = (v: unknown): string => {
      if (!v) return '';
      if (v instanceof Date) return fmt(v);
      const s = String(v);
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      const d = new Date(s);
      return isNaN(d.getTime()) ? s : fmt(d);
    };
    const upcoming = result.list.filter((p) => {
      const d = normalize(p.planDate);
      return d >= todayStr && d <= endStr;
    });

    // 排序：优先级从高到低（1高→2中→3低，缺失按中）；同优先级内日期升序（越近越靠前）
    upcoming.sort((a, b) => {
      const pa = a.priority == null ? 2 : Number(a.priority);
      const pb = b.priority == null ? 2 : Number(b.priority);
      if (pa !== pb) return pa - pb;
      return normalize(a.planDate) < normalize(b.planDate) ? -1 : 1;
    });

    return upcoming.slice(0, 10);
  }

  /**
   * 持有中汇总 + 来源占比（口径：stock_pool.quantity > 0，与 /holdings 一致）
   */
  private async getHoldingsData(userId: number) {
    const db = getDb();

    // 一次查询当前持仓，同时计算汇总与来源占比
    const records = await db
      .select({
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
        securityType: stockPool.securityType,
        quantity: stockPool.quantity,
        costPrice: stockPool.costPrice,
        latestPrice: stockPool.latestPrice,
        marketValue: stockPool.marketValue,
        unrealizedPnl: stockPool.unrealizedPnl,
        pnlRatio: stockPool.pnlRatio,
        stockSource: stockPool.stockSource,
        // 止损/趋势字段：首页风险相关展示复用（与 riskStocks 同口径）
        stopLossPrice: stockPool.stopLossPrice,
        warningPrice: stockPool.warningPrice,
        withdrawalPrice: stockPool.withdrawalPrice,
        dangerLevel: stockPool.dangerLevel,
        trendType: stockPool.trendType,
        trendDays: stockPool.trendDays,
        // 网格交易字段：供首页统计「冻结股票」只数（持仓量与冻结底仓比较），展示与刷新口径一致
        gridTrading: stockPool.gridTrading,
        gridBasePrice: stockPool.gridBasePrice,
        gridFrozenQty: stockPool.gridFrozenQty,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        sql`${stockPool.quantity} > 0`,
        isNull(stockPool.deletedAt),
      ));

    // ---- 持有中汇总 ----
    let count = 0;
    let totalMarketValue = 0;
    let totalPnl = 0;
    let totalCost = 0;
    // 冻结股票只数：持仓量 >0 且 冻结数量 >0 且 持仓量 <= 冻结数量（已全部冻结、无多余仓位可做 T）
    let frozenCount = 0;

    const list = records
      .map(r => {
        const marketValue = Number(r.marketValue) || 0;
        const pnl = Number(r.unrealizedPnl) || 0;
        const cost = (Number(r.quantity) || 0) * (Number(r.costPrice) || 0);
        return {
          stockCode: r.stockCode,
          stockName: r.stockName,
          securityType: r.securityType || 'STOCK',
          latestPrice: Number(r.latestPrice) || 0,
          unrealizedPnl: pnl,
          pnlRatio: Number(r.pnlRatio) || 0,
          stopLossPrice: Number(r.stopLossPrice) || null,
          warningPrice: Number(r.warningPrice) || null,
          withdrawalPrice: Number(r.withdrawalPrice) || null,
          dangerLevel: r.dangerLevel || null,
          trendType: r.trendType || null,
          trendDays: r.trendDays ?? null,
          _marketValue: marketValue,
          _totalCost: cost,
        };
      })
      .slice(0, 10);

    for (const r of records) {
      count += 1;
      totalMarketValue += Number(r.marketValue) || 0;
      totalPnl += Number(r.unrealizedPnl) || 0;
      totalCost += (Number(r.quantity) || 0) * (Number(r.costPrice) || 0);
      const qty = Number(r.quantity) || 0;
      const frozenQty = Number(r.gridFrozenQty) || 0;
      if (qty > 0 && frozenQty > 0 && qty <= frozenQty) frozenCount += 1;
    }

    const holdings = {
      count,
      totalMarketValue: Math.round(totalMarketValue * 100) / 100,
      totalPnl: Math.round(totalPnl * 100) / 100,
      totalPnlRatio: totalCost > 0 ? Math.round((totalPnl / totalCost) * 10000) / 100 : 0,
      list,
      frozenCount,
    };

    // ---- 战法方向：按股票拆分多空战法（首页「看涨/看跌」两个模块数据源） ----
    // 每只持仓股仅列出「看涨战法名」「看跌战法名」；排序与 top5 由前端模块负责
    const codeList = records.map((r) => r.stockCode).filter(Boolean);
    if (codeList.length) {
      // 自动回补：对缺方向明细的持仓股，用上一交易日K线确定性推导方向并落库（无需AI），
      // 使多空卡片在尚未跑 AI 测评/复盘时也能展示；仅补缺失，已有明细不覆盖，best-effort
      await strategyIndicatorService.backfillStrategyDirections(
        userId,
        records.map((r) => ({ stockCode: r.stockCode, stockName: r.stockName })),
      );
      const dirRows = await strategyIndicatorService.getLatestDirectionsByCodes(userId, codeList);
      const dirMap = new Map<string, { bullishStrategies: string[]; bearishStrategies: string[] }>();
      for (const code of codeList) dirMap.set(code, { bullishStrategies: [], bearishStrategies: [] });
      for (const r of dirRows) {
        const entry = dirMap.get(r.stockCode);
        if (!entry) continue;
        if (r.direction === '看涨' && r.strategyName) entry.bullishStrategies.push(r.strategyName);
        else if (r.direction === '看跌' && r.strategyName) entry.bearishStrategies.push(r.strategyName);
      }
      const directions = records
        .map((r) => {
          const e = dirMap.get(r.stockCode);
          return {
            stockCode: r.stockCode,
            stockName: r.stockName,
            bullishStrategies: e?.bullishStrategies || [],
            bearishStrategies: e?.bearishStrategies || [],
          };
        })
        .filter((d) => d.bullishStrategies.length || d.bearishStrategies.length);
      (holdings as any).directions = directions;
    } else {
      // 无持仓也固定返回空数组，保证前端字段恒存在
      (holdings as any).directions = [];
    }

    // ---- 来源占比（按持仓只数） ----
    const sourceCountMap = new Map<string, number>();
    for (const r of records) {
      const source = r.stockSource || 'UNKNOWN';
      sourceCountMap.set(source, (sourceCountMap.get(source) || 0) + 1);
    }

    const selfSelectCount = sourceCountMap.get('SELF_SELECT') || 0;
    const selfSelectRatio = count > 0 ? Math.round((selfSelectCount / count) * 10000) / 10000 : 0;
    const sourceStats = Array.from(sourceCountMap.entries()).map(([source, c]) => ({
      source,
      count: c,
    }));

    const sourceRatios = {
      selfSelectRatio,
      channelRatio: Math.round((1 - selfSelectRatio) * 10000) / 10000,
      sourceStats,
    };

    return { holdings, sourceRatios };
  }

  /**
   * 关注列表 WATCHING 状态的股票（最多 10 条）
   */
  private async getWatchStocks(userId: number): Promise<any[]> {
    const list = (await watchlistService.getList(userId, 'WATCHING')) as any[];
    return list.slice(0, 10).map((item: any) => ({
      id: item.id,
      stockCode: item.stockCode,
      stockName: item.stockName,
      status: item.status,
      dkStatus: item.dkStatus || null,
      bollStatus: item.bollStatus || null,
      aiSummary: item.aiSummary || '',
      evaluatedAt: item.evaluatedAt || null,
    }));
  }
}

export const homeService = new HomeService();
