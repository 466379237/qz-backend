import { holdingService } from './holding.service.js';
import { tradeService } from './trade.service.js';
import { watchlistService } from './watchlist.service.js';
import { weeklyPlanService } from './weeklyPlan.service.js';

/**
 * 首页聚合数据服务
 * 聚合多个Service的数据，减少前端请求次数
 */
export class DashboardService {

  /**
   * 获取首页持仓数据
   */
  async getDashboardHoldings() {
    return holdingService.calculateHoldings();
  }

  /**
   * 获取当天交易记录
   */
  async getTodayTrades() {
    return tradeService.getTodayTrades();
  }

  /**
   * 获取首页当前周计划
   */
  async getDashboardWeeklyPlans() {
    const now = new Date();
    const weekYear = now.getFullYear();
    const weekNumber = this.getWeekNumber(now);

    const result = await weeklyPlanService.getWeeklyPlans({
      weekYear,
      weekNumber,
      pageSize: 50,
    });

    return result.list;
  }

  /**
   * 获取频道分组数据
   */
  async getChannelGroups() {
    return watchlistService.getGroupedWatchlist();
  }

  /**
   * 获取仪表盘聚合数据
   */
  async getDashboardSummary() {
    const [holdings, todayTrades] = await Promise.all([
      this.getDashboardHoldings(),
      this.getTodayTrades(),
    ]);

    return {
      holdingCount: holdings.length,
      todayTradeCount: todayTrades.length,
      activeSignalCount: 0, // 后续对接SignalService补充
      watchlistCount: 0,    // 后续对接WatchlistService补充
      recentTrades: todayTrades.slice(0, 10),
      holdings: holdings.slice(0, 10),
    };
  }

  /**
   * 获取ISO周数
   */
  private getWeekNumber(date: Date): number {
    const oneJan = new Date(date.getFullYear(), 0, 1);
    const daysSinceJan1 = Math.floor((date.getTime() - oneJan.getTime()) / 86400000);
    return Math.ceil((daysSinceJan1 + oneJan.getDay() + 1) / 7);
  }
}

export const dashboardService = new DashboardService();
