import { Hono } from 'hono';
import { aiMonitorController } from '../controllers/aiMonitor.controller.js';

/**
 * AI 执行监控路由（只读，登录可见）
 *   - GET /overview      总览统计（工作流 + 智能体两来源聚合）
 *   - GET /workflow-runs 全局工作流执行列表（带工作流名称）
 *   - GET /mode-runs     全局智能体执行列表（带智能体名称）
 *   - GET /skill-usage   技能使用统计（绑定智能体运行次数间接推导）
 */
export function registerAiMonitorRoutes(app: Hono) {
  const router = new Hono();

  router.get('/overview', (c) => aiMonitorController.getOverview(c));
  router.get('/workflow-runs', (c) => aiMonitorController.listWorkflowRuns(c));
  router.get('/mode-runs', (c) => aiMonitorController.listModeRuns(c));
  router.get('/skill-usage', (c) => aiMonitorController.getSkillUsage(c));
  router.get('/alerts', (c) => aiMonitorController.listAlerts(c));

  app.route('/api/v1/ai-monitor', router);
}
