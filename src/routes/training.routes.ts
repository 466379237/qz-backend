import { Hono } from 'hono';
import { trainingController } from '../controllers/training.controller.js';

/**
 * 股感训练路由
 * 全部接口按用户隔离，鉴权由 routes/index.ts 的全局 authMiddleware 负责
 */
export function registerTrainingRoutes(app: Hono) {
  const router = new Hono();

  // 训练开始前的行情准备（只返回交易日列表与最新收盘价）
  router.get('/market', (c) => trainingController.getMarket(c));

  router.post('/sessions', (c) => trainingController.createSession(c));
  router.get('/sessions', (c) => trainingController.listSessions(c));
  router.get('/sessions/:uuid', (c) => trainingController.getSession(c));
  // 单日 5 分钟分时（服务端校验 date <= cursor_date，防止未来行情泄露）
  router.get('/sessions/:uuid/minutes', (c) => trainingController.getMinutes(c));
  router.post('/sessions/:uuid/advance', (c) => trainingController.advance(c));
  router.post('/sessions/:uuid/trades', (c) => trainingController.manualTrade(c));
  router.post('/sessions/:uuid/orders', (c) => trainingController.createOrder(c));
  router.post('/sessions/:uuid/orders/:orderId/extend', (c) => trainingController.extendOrder(c));
  // 网格买入因资金不足暂停后，由用户手动恢复
  router.post('/sessions/:uuid/orders/:orderId/resume-buy', (c) => trainingController.resumeBuy(c));
  router.delete('/sessions/:uuid/orders/:orderId', (c) => trainingController.cancelOrder(c));
  router.delete('/sessions/:uuid', (c) => trainingController.abandonSession(c));

  app.route('/api/v1/training', router);
}
