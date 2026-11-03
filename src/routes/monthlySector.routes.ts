import { Hono } from 'hono';
import { monthlySectorController } from '../controllers/monthlySector.controller.js';

/**
 * 投资板块路由（用户级单一选择，不按月隔离）
 */
export function registerMonthlySectorRoutes(app: Hono) {
  const router = new Hono();

  // 查询用户已选投资板块
  router.get('/', (c) => monthlySectorController.getSelections(c));
  // 登录后板块38评分预热（受 sys_configs.ma38_auto_query 开关控制，静态路由置于参数化路由之前）
  router.post('/ma38-warmup', (c) => monthlySectorController.ma38Warmup(c));
  // 概念板块热度列表（静态路由，置于参数化路由之前）
  router.get('/heat', (c) => monthlySectorController.heat(c));
  // 全部概念板块38指标（个人复盘板块评分总览）
  router.get('/ma38-indicators', (c) => monthlySectorController.ma38Indicators(c));
  // 查询某板块已落库的K线序列（点击板块名弹窗渲染K线+MA3/MA8）
  router.get('/ma38-kline', (c) => monthlySectorController.ma38Kline(c));
  // 板块成分股名单（K线弹窗点击「成分 N 只」）
  router.get('/ma38-members', (c) => monthlySectorController.ma38Members(c));
  // 保存全部概念板块38评分（个人复盘完成后落库，幂等）
  router.post('/ma38-scores', (c) => monthlySectorController.ma38Scores(c));
  // 某板块的评分落库记录（按交易日倒序，含每日热度分值），供「加分项明细」弹窗列表
  router.get('/ma38-score-history', (c) => monthlySectorController.ma38ScoreHistory(c));
  // 删除某板块某交易日的38评分记录 + 热度分值记录
  router.post('/ma38-score-delete', (c) => monthlySectorController.ma38ScoreDelete(c));
  // 单/多板块手动重算（无法获取数据的板块手动重触发）
  router.post('/ma38-retry', (c) => monthlySectorController.ma38Retry(c));
  // 保存投资板块选择（替换式）
  router.put('/', (c) => monthlySectorController.save(c));

  app.route('/api/v1/monthly-sectors', router);
}