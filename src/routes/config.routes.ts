import { Hono } from 'hono';
import { configController } from '../controllers/config.controller.js';

/**
 * 信号来源配置路由
 */
export function registerConfigRoutes(app: Hono) {
  const config = new Hono();

  // GET /api/signalSources - 来源列表
  config.get('/', (c) => configController.getSources(c));

  // POST /api/signalSources - 新增来源
  config.post('/', (c) => configController.createSource(c));

  // PUT /api/signalSources/:id - 修改来源
  config.put('/:id', (c) => configController.updateSource(c));

  // DELETE /api/signalSources/:id - 删除来源
  config.delete('/:id', (c) => configController.deleteSource(c));

  app.route('/api/v1/signalSources', config);
}
