import { holdingService } from './holding.service.js';
import { tradeService } from './trade.service.js';
import { weeklyPlanService } from './weeklyPlan.service.js';

/**
 * 首页聚合数据服务
 * 聚合多个Service的数据，减少前端请求次数
 */
export class DashboardService {

  /**
   * 获取首页持仓数据
   */
  async getDashboardHoldings(userId: number) {
    return holdingService.calculateHoldings(userId);
  }

  /**
   * 获取当天交易记录
   */
  async getTodayTrades(userId: number) {
    return tradeService.getTodayTrades(userId);
  }

  /**
   * 获取首页当前周计划
   */
  async getDashboardWeeklyPlans(userId: number) {
    const now = new Date();
    const weekYear = now.getFullYear();
    const weekNumber = this.getWeekNumber(now);

    const result = await weeklyPlanService.getWeeklyPlans(userId, {
      weekYear,
      weekNumber,
      pageSize: 50,
    });

    return result.list;
  }

  /**
   * 获取仪表盘聚合数据
   */
  async getDashboardSummary(userId: number) {
    const [holdings, todayTrades] = await Promise.all([
      this.getDashboardHoldings(userId),
      this.getTodayTrades(userId),
    ]);

    return {
      holdingCount: holdings.length,
      todayTradeCount: todayTrades.length,
      recentTrades: todayTrades.slice(0, 10),
      holdings: holdings.slice(0, 10),
    };
  }

  private getWeekNumber(date: Date): number {
    const oneJan = new Date(date.getFullYear(), 0, 1);
    const daysSinceJan1 = Math.floor((date.getTime() - oneJan.getTime()) / 86400000);
    return Math.ceil((daysSinceJan1 + oneJan.getDay() + 1) / 7);
  }
}

export const dashboardService = new DashboardService();
