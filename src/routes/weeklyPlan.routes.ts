import { Hono } from 'hono';
import { weeklyPlanController } from '../controllers/weeklyPlan.controller.js';

/**
 * 周计划路由（v1.1）
 *
 * 路由顺序约束（Hono 静态路由必须在参数化路由之前）：
 *   /                (GET/POST)
 *   /batch           (POST 批量创建 / DELETE 批量删除)
 *   /generate-reminders (POST)
 *   /group/:groupId  (GET 查询组计划 / PUT 同步更新组计划)
 *   /:id/review      (POST)
 *   /:id/status      (PATCH)
 *   /:id             (PUT / DELETE)
 */
export function registerWeeklyPlanRoutes(app: Hono) {
  const wp = new Hono();

  // GET /api/weeklyPlans - 查询周计划列表
  wp.get('/', (c) => weeklyPlanController.getWeeklyPlans(c));

  // POST /api/weeklyPlans - 创建周计划（单日）
  wp.post('/', (c) => weeklyPlanController.createWeeklyPlan(c));

  // POST /api/weeklyPlans/batch - 批量创建多天计划（静态路由必须在 /:id 之前）
  wp.post('/batch', (c) => weeklyPlanController.createBatchPlans(c));

  // DELETE /api/weeklyPlans/batch - 批量删除计划（按 groupId 或 ids）
  wp.delete('/batch', (c) => weeklyPlanController.deleteBatchPlans(c));

  // POST /api/v1/weeklyPlans/generate-reminders - 生成交割日提醒计划（静态路由在前）
  wp.post('/generate-reminders', (c) => weeklyPlanController.generateReminderPlans(c));

  // GET /api/v1/weeklyPlans/calendar-overview - 日历总览（计划+交割日+控制仓位计划）
  wp.get('/calendar-overview', (c) => weeklyPlanController.getCalendarOverview(c));

  // GET /api/weeklyPlans/group/:groupId - 查询组计划详情（静态路由必须在 /:id 之前）
  wp.get('/group/:groupId', (c) => weeklyPlanController.getPlansByGroup(c));

  // PUT /api/weeklyPlans/group/:groupId - 同步更新组计划
  wp.put('/group/:groupId', (c) => weeklyPlanController.updateBatchPlans(c));

  // POST /api/weeklyPlans/:id/review - 复盘计划
  wp.post('/:id/review', (c) => weeklyPlanController.reviewPlan(c));

  // PATCH /api/weeklyPlans/:id/status - 更新周计划状态
  wp.patch('/:id/status', (c) => weeklyPlanController.updatePlanStatus(c));

  // PUT /api/weeklyPlans/:id - 编辑周计划（单条）
  wp.put('/:id', (c) => weeklyPlanController.updateWeeklyPlan(c));

  // DELETE /api/weeklyPlans/:id - 删除周计划（单条）
  wp.delete('/:id', (c) => weeklyPlanController.deleteWeeklyPlan(c));

  app.route('/api/v1/weeklyPlans', wp);
}
