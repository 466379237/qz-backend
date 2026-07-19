import { Hono } from 'hono';
import { weeklyPlanController } from '../controllers/weeklyPlan.controller.js';

/**
 * 周计划路由（v1.1）
 */
export function registerWeeklyPlanRoutes(app: Hono) {
  const wp = new Hono();

  // GET /api/weeklyPlans - 查询周计划列表
  wp.get('/', (c) => weeklyPlanController.getWeeklyPlans(c));

  // POST /api/weeklyPlans - 创建周计划
  wp.post('/', (c) => weeklyPlanController.createWeeklyPlan(c));

  // POST /api/weeklyPlans/generate-reminders - 生成交割日提醒计划（静态路由在前）
  wp.post('/generate-reminders', (c) => weeklyPlanController.generateReminderPlans(c));

  // POST /api/weeklyPlans/:id/review - 复盘计划
  wp.post('/:id/review', (c) => weeklyPlanController.reviewPlan(c));

  // PATCH /api/weeklyPlans/:id/status - 更新周计划状态
  wp.patch('/:id/status', (c) => weeklyPlanController.updatePlanStatus(c));

  // PUT /api/weeklyPlans/:id - 编辑周计划
  wp.put('/:id', (c) => weeklyPlanController.updateWeeklyPlan(c));

  // DELETE /api/weeklyPlans/:id - 删除周计划
  wp.delete('/:id', (c) => weeklyPlanController.deleteWeeklyPlan(c));

  app.route('/api/v1/weeklyPlans', wp);
}
