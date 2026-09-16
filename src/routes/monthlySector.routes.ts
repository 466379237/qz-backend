import { Hono } from 'hono';
import { monthlySectorController } from '../controllers/monthlySector.controller.js';

/**
 * 本月投资板块路由
 */
export function registerMonthlySectorRoutes(app: Hono) {
  const router = new Hono();

  // 查询某年月的已选板块
  router.get('/', (c) => monthlySectorController.getByMonth(c));
  // 概念板块热度列表（静态路由，置于参数化路由之前）
  router.get('/heat', (c) => monthlySectorController.heat(c));
  // 全部概念板块38指标（个人复盘板块评分总览）
  router.get('/ma38-indicators', (c) => monthlySectorController.ma38Indicators(c));
  // 查询某板块已落库的K线序列（点击板块名弹窗渲染K线+MA3/MA8）
  router.get('/ma38-kline', (c) => monthlySectorController.ma38Kline(c));
  // 保存全部概念板块38评分（个人复盘完成后落库，幂等）
  router.post('/ma38-scores', (c) => monthlySectorController.ma38Scores(c));
  // 单/多板块手动重算（无法获取数据的板块手动重触发）
  router.post('/ma38-retry', (c) => monthlySectorController.ma38Retry(c));
  // 保存某年月的板块选择（替换式）
  router.put('/', (c) => monthlySectorController.save(c));

  app.route('/api/v1/monthly-sectors', router);
}