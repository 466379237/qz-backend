import { Hono } from 'hono';
import { mxSelfSelectController } from '../controllers/mxSelfSelect.controller.js';

/**
 * 东方财富自选管理路由（公共接口，与关注列表模块解耦）
 * 挂载路径：/api/v1/mx/self-select
 * - POST / - 批量添加股票到东方财富自选
 */
export function registerMxSelfSelectRoutes(app: Hono) {
  const mx = new Hono();
  mx.post('/', (c) => mxSelfSelectController.add(c));
  app.route('/api/v1/mx/self-select', mx);
}
