import { Hono } from 'hono';
import { signalController } from '../controllers/signal.controller.js';

/**
 * 信号记录路由
 */
export function registerSignalRoutes(app: Hono) {
  const signal = new Hono();

  // GET /api/signals - 信号列表
  signal.get('/', (c) => signalController.getSignals(c));

  // PUT /api/signals/:id/trigger - 触发信号
  signal.put('/:id/trigger', (c) => signalController.triggerSignal(c));

  app.route('/api/v1/signals', signal);
}
