import { Hono } from 'hono';
import { doTController } from '../controllers/doT.controller.js';

/**
 * 日内做T 路由（基础路径 /api/v1/do-t）
 *
 * 注册顺序约定：静态路径（/settings、/stats、/records、/records/condition-order）
 * 必须排在参数路由 /records/:id 之前，否则 Hono 会把静态子路径当成 :id 吞掉
 * （项目已有此先例，见方案 4.3 的路由顺序说明）。
 */
export function registerDoTRoutes(app: Hono) {
  const router = new Hono();

  // 配置回显
  router.get('/settings', (c) => doTController.getSettings(c));
  // 统一列表（做T 记录 + 监听股票；静态路径，先于 /records/:id 注册）
  router.get('/entries', (c) => doTController.listEntries(c));
  router.post('/entries/batch-delete', (c) => doTController.batchRemoveEntries(c));
  // 监听名单（「准备做T」股票，P0 只落数据；与 /records/:id 无路径冲突）
  router.get('/watchlist', (c) => doTController.listWatchlist(c));
  router.post('/watchlist', (c) => doTController.addWatchStock(c));
  router.patch('/watchlist/:id', (c) => doTController.updateWatchStock(c));
  router.post('/watchlist/:id/renew', (c) => doTController.renewWatchStock(c));
  router.delete('/watchlist/:id', (c) => doTController.removeWatchStock(c));
  // 统计摘要（先于 /records/:id）
  router.get('/stats', (c) => doTController.getStats(c));
  // 提醒账本（P1：宿主 30s 轮询 unread=1；静态路径，先于 /records/:id 注册）
  router.get('/alerts', (c) => doTController.listAlerts(c));
  router.post('/alerts/:id/read', (c) => doTController.readAlert(c));
  router.post('/alerts/:id/mute', (c) => doTController.muteAlert(c));
  // 列表 / 创建
  router.get('/records', (c) => doTController.listRecords(c));
  router.post('/records', (c) => doTController.createRecord(c));
  // 批量登记（一句话多笔；静态路径，必须先于 /records/:id 注册）
  router.post('/records/batch', (c) => doTController.createRecordsBatch(c));
  // 聊天登记（P1：解析 + 预览；落库复用 POST /records；静态路径无 :id 冲突）
  router.post('/chat/parse', (c) => doTController.chatParse(c));
  router.post('/chat/preview', (c) => doTController.chatPreview(c));
  // 静态子路径必须先注册，避免被 /records/:id 吞掉
  router.patch('/records/condition-order', (c) => doTController.markConditionOrder(c));

  // 条件单延期（静态子路径先注册，避免被 /records/:id 吞掉）
  router.patch('/records/:id/extend-validity', (c) => doTController.extendValidity(c));

  // 详情 / 编辑 / 删除
  router.get('/records/:id', (c) => doTController.getRecordDetail(c));
  router.put('/records/:id', (c) => doTController.updateRecord(c));
  router.delete('/records/:id', (c) => doTController.deleteRecord(c));

  // 第二腿登记与删除
  router.post('/records/:id/fills', (c) => doTController.addFill(c));
  router.delete('/records/:id/fills/:fillId', (c) => doTController.removeFill(c));

  // 结束未完成记录
  router.post('/records/:id/close', (c) => doTController.closeRecord(c));

  app.route('/api/v1/do-t', router);
}
