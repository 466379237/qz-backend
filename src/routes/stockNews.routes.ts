import { Hono } from 'hono';
import { stockNewsController } from '../controllers/stockNews.controller.js';

/**
 * 股票近3天公告 / 重要资讯路由
 * 挂载路径：/api/v1/stocks/:stockCode/recent-news
 * 注意：本路由注册函数需在 registerStockLookupRoutes 之后调用，
 * 且 /:stockCode 参数路由不会与 /lookup、/resolve 静态路由冲突，
 * 因为 stockLookup 挂载在 /api/v1/stocks 的无参数子路由组，而本路由单独在 /api/v1/stocks 下注册。
 * Hono 的路由匹配会优先匹配具体路径段，但由于 /lookup 和 /:stockCode 在同一父前缀 /stocks 下，
 * 需要避免 /:stockCode 先吞掉 /lookup。因此此处使用独立的嵌套路由，仅匹配 exact 路径。
 * 实际 Hono 采用 "优先注册优先匹配" + "静态段优先于参数段"，因此只要 /lookup 路由注册在先即可。
 */
export function registerStockNewsRoutes(app: Hono) {
  // 静态子路由（数据源黑白名单管理）：须先于 /:stockCode 参数路由注册，
  // Hono 静态段优先于参数段，避免 /:stockCode 吞掉 /news-source
  const ns = new Hono();
  ns.post('/blacklist', (c) => stockNewsController.blacklistSource(c));
  app.route('/api/v1/stocks/news-source', ns);

  const sn = new Hono();
  sn.get('/recent-news', (c) => stockNewsController.getRecentNews(c));
  app.route('/api/v1/stocks/:stockCode', sn);
}
