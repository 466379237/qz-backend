import { Hono } from 'hono';
import { scheduledPlanController } from '../controllers/scheduledPlan.controller.js';

/**
 * 定时计划路由
 */
export function registerScheduledPlanRoutes(app: Hono) {
  const sp = new Hono();

  sp.get('/', (c) => scheduledPlanController.list(c));
  // GET /ai-runs - AI盯盘分析结果（静态路由在 /:id 之前）
  sp.get('/ai-runs', (c) => scheduledPlanController.getAiRuns(c));
  sp.post('/', (c) => scheduledPlanController.create(c));
  sp.put('/:id', (c) => scheduledPlanController.update(c));
  sp.patch('/:id/enabled', (c) => scheduledPlanController.setEnabled(c));
  // DELETE /by-config - 批量删除同配置规则（静态路由在 /:id 之前）
  sp.delete('/by-config', (c) => scheduledPlanController.removeBatch(c));
  sp.delete('/:id', (c) => scheduledPlanController.remove(c));
  sp.post('/:id/run', (c) => scheduledPlanController.run(c));

  app.route('/api/v1/scheduledPlans', sp);
}
