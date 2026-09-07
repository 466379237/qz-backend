import { Hono } from 'hono';
import { holdingController } from '../controllers/holding.controller.js';
import { assessmentConditionController } from '../controllers/assessment-condition.controller.js';
import { snapshotController } from '../controllers/snapshot.controller.js';
import { stockKlineController } from '../controllers/stockKline.controller.js';
import { chipDistributionController } from '../controllers/chipDistribution.controller.js';

/**
 * 持仓查询路由（含快照路由，合并到同一 Hono 实例避免路由冲突）
 * 注意：snapshot-batches 必须注册在 :stockCode 路由之前，
 * 否则 Hono 的 SmartRouter 可能将 "/snapshot-batches" 当作 :stockCode 参数匹配
 */
export function registerHoldingRoutes(app: Hono) {
  const holding = new Hono();

  // 快照路由（先注册，避免被 :stockCode 吞掉）
  // POST /api/v1/holdings/upload-snapshot - 上传快照数据
  holding.post('/upload-snapshot', (c) => snapshotController.uploadSnapshot(c));
  // POST /api/v1/holdings/upload-snapshot/check - 上传快照同日预检（一个日期只能有一个快照）
  holding.post('/upload-snapshot/check', (c) => snapshotController.checkSnapshotDate(c));
  // GET /api/v1/holdings/snapshot-history/:stockCode - 获取单只股票历史快照
  holding.get('/snapshot-history/:stockCode', (c) => snapshotController.getSnapshotHistory(c));
  // GET /api/v1/holdings/snapshot-batches - 获取上传批次列表
  holding.get('/snapshot-batches', (c) => snapshotController.listBatches(c));
  // GET /api/v1/holdings/snapshot-batches/:batchId - 获取批次详情
  holding.get('/snapshot-batches/:batchId', (c) => snapshotController.getBatchDetail(c));
  // DELETE /api/v1/holdings/snapshot-batches/:batchId - 删除某批次所有记录
  holding.delete('/snapshot-batches/:batchId', (c) => snapshotController.deleteBatch(c));
  // GET /api/v1/holdings/kline/:stockCode - 获取股票历史K线（腾讯日K OHLC）
  holding.get('/kline/:stockCode', (c) => stockKlineController.getKline(c));
  // GET /api/v1/holdings/chip-distribution/history/:stockCode - 筹码快照历史（静态段须在参数路由前注册）
  holding.get('/chip-distribution/history/:stockCode', (c) => chipDistributionController.getChipHistory(c));
  // GET /api/v1/holdings/chip-distribution/:stockCode - 筹码分布估算 + 阶段判断
  // 注意：静态前缀路由须注册在 /:stockCode 兜底路由之前，避免被参数路由吞掉
  holding.get('/chip-distribution/:stockCode', (c) => chipDistributionController.getChipOverview(c));

  // GET /api/holdings - 查询当前持仓
  holding.get('/', (c) => holdingController.getHoldings(c));

  // GET /api/v1/holdings/source-stats - 按来源聚合统计「本轮+历史结束轮」盈亏
  // 必须注册在 :stockCode 之前，避免 source-stats 被当作 stockCode 参数
  holding.get('/source-stats', (c) => holdingController.getSourceStats(c));

  // POST /api/holdings/sync-price - 同步所有持仓股票实时价格
  holding.post('/sync-price', (c) => holdingController.syncPrices(c));

  // GET /api/holdings/:stockCode/detail - 查询持仓详情（含交易记录、轮次信息、最高盈利、跌落）
  holding.get('/:stockCode/detail', (c) => holdingController.getHoldingDetail(c));

  // GET /api/holdings/:stockCode - 查询单只股票持仓
  holding.get('/:stockCode', (c) => holdingController.getHoldingByStock(c));

  // PATCH /api/holdings/holding-status/:stockCode - 更新持股状态
  holding.patch('/holding-status/:stockCode', (c) => holdingController.updateHoldingStatus(c));

  // PATCH /api/v1/holdings/stock-source/:stockCode - 更新股票来源
  holding.patch('/stock-source/:stockCode', (c) => holdingController.updateStockSource(c));

  // PATCH /api/v1/holdings/stock-tags/:stockCode - 更新股票标签
  holding.patch('/stock-tags/:stockCode', (c) => holdingController.updateStockTags(c));

  // GET /api/v1/holdings/assessment-conditions/:stockCode - 获取评估条件
  holding.get('/assessment-conditions/:stockCode', (c) => assessmentConditionController.getConditions(c));

  // POST /api/v1/holdings/assessment-conditions/:stockCode - 保存评估条件
  holding.post('/assessment-conditions/:stockCode', (c) => assessmentConditionController.saveConditions(c));

  app.route('/api/v1/holdings', holding);
}
