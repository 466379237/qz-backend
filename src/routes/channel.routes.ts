import { Hono } from 'hono';
import { channelController } from '../controllers/channel.controller.js';

/**
 * 渠道商管理路由
 * 渠道商 CRUD + 启停 + 渠道商股票 CRUD + 纳入关注股票
 */
export function registerChannelRoutes(app: Hono) {
  const router = new Hono();

  // 渠道商 CRUD + 启停
  router.get('/', (c) => channelController.getList(c));
  router.post('/', (c) => channelController.create(c));
  router.get('/:channelId', (c) => channelController.getById(c));
  router.put('/:channelId', (c) => channelController.update(c));
  router.delete('/:channelId', (c) => channelController.remove(c));
  router.patch('/:channelId/toggle', (c) => channelController.toggle(c));

  // 渠道商股票 CRUD
  router.get('/:channelId/stocks', (c) => channelController.getStocks(c));
  router.post('/:channelId/stocks', (c) => channelController.addStock(c));
  router.put('/:channelId/stocks/:stockId', (c) => channelController.updateStock(c));
  router.delete('/:channelId/stocks/:stockId', (c) => channelController.deleteStock(c));

  // 纳入关注股票（promote-batch 路径在前，避免与 :stockId 冲突；段数不同不冲突）
  router.post('/:channelId/stocks/:stockId/promote', (c) => channelController.promoteStock(c));
  router.post('/:channelId/stocks/promote-batch', (c) => channelController.promoteBatch(c));

  app.route('/api/v1/channels', router);
}
