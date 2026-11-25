import { Hono } from 'hono';
import { stockPoolController } from '../controllers/stockPool.controller.js';

/**
 * 股池路由
 */
export function registerStockPoolRoutes(app: Hono) {
  const sp = new Hono();

  // 具体路径优先注册，避免与 /:id /:stockCode 冲突

  // ---------- 交易轮次历史（具体路径优先，需在 /:stockCode 之前） ----------
  // GET /api/stockPool/:stockCode/round-history - 交易轮次历史列表
  sp.get('/:stockCode/round-history', (c) => stockPoolController.getRoundHistory(c));
  // GET /api/stockPool/:stockCode/rounds/:roundId/detail - 轮次详情（交易+复盘数据）
  sp.get('/:stockCode/rounds/:roundId/detail', (c) => stockPoolController.getRoundDetail(c));

  // ---------- 轮次记录（具体路径优先） ----------
  // GET /api/stockPool/:stockCode/roundRecords/latest - 当前轮次记录
  sp.get('/:stockCode/roundRecords/latest', (c) => stockPoolController.getLatestRoundRecords(c));
  // GET /api/stockPool/:stockCode/roundRecords - 所有轮次记录
  sp.get('/:stockCode/roundRecords', (c) => stockPoolController.getRoundRecords(c));
  // POST /api/stockPool/:stockCode/roundRecords - 新增轮次记录
  sp.post('/:stockCode/roundRecords', (c) => stockPoolController.createRoundRecord(c));
  // POST /api/stockPool/:stockCode/adjust-highest-profit - 手动调整最高盈利（重算警戒/撤离价格等）
  sp.post('/:stockCode/adjust-highest-profit', (c) => stockPoolController.adjustHighestProfit(c));

  // PUT /api/stockPool/roundRecords/:id - 更新轮次记录
  sp.put('/roundRecords/:id', (c) => stockPoolController.updateRoundRecord(c));
  // DELETE /api/stockPool/roundRecords/:id - 删除轮次记录
  sp.delete('/roundRecords/:id', (c) => stockPoolController.deleteRoundRecord(c));

  // ---------- 股池 CRUD ----------
  // GET /api/stockPool - 查询股池列表（分页）
  sp.get('/', (c) => stockPoolController.getList(c));
  // POST /api/stockPool - 创建股池记录
  sp.post('/', (c) => stockPoolController.create(c));
  // POST /api/stockPool/backfill-sectors - 批量补齐板块（静态路径，需在 /:stockCode 之前）
  sp.post('/backfill-sectors', (c) => stockPoolController.backfillSectors(c));
  // GET /api/stockPool/etf-types - 股池 ETF 主动/被动分类（只读，静态路径需在 /:stockCode 之前）
  sp.get('/etf-types', (c) => stockPoolController.getEtfTypes(c));

  // GET /api/stockPool/:stockCode - 按股票代码查询（放后面避免吞掉 roundRecords）
  sp.get('/:stockCode', (c) => stockPoolController.getByStockCode(c));

  // PUT /api/stockPool/:id - 更新股池记录
  sp.put('/:id', (c) => stockPoolController.update(c));
  // DELETE /api/stockPool/:id - 删除股池记录
  sp.delete('/:id', (c) => stockPoolController.delete(c));

  app.route('/api/v1/stockPool', sp);
}
