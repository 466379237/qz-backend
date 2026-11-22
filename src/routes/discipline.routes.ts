/**
 * 违纪记录路由（P0：只提醒）
 */
import { Hono } from 'hono';
import { disciplineController } from '../controllers/discipline.controller.js';

export function registerDisciplineRoutes(app: Hono) {
  const op = new Hono();

  // GET /api/v1/discipline/list
  op.get('/list', (c) => disciplineController.list(c));

  // GET /api/v1/discipline/summary?days=30
  op.get('/summary', (c) => disciplineController.summary(c));

  // PATCH /api/v1/discipline/:id/status
  op.patch('/:id/status', (c) => disciplineController.updateStatus(c));

  app.route('/api/v1/discipline', op);
}
