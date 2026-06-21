import { Hono } from 'hono';
import { watchlistController } from '../controllers/watchlist.controller.js';

/**
 * 关注列表路由（v1.1）
 */
export function registerWatchlistRoutes(app: Hono) {
  const wl = new Hono();

  // GET /api/watchlist - 查询关注列表
  wl.get('/', (c) => watchlistController.getWatchlist(c));

  // POST /api/watchlist - 添加关注
  wl.post('/', (c) => watchlistController.createWatchlistItem(c));

  // PUT /api/watchlist/:id - 编辑关注
  wl.put('/:id', (c) => watchlistController.updateWatchlistItem(c));

  // DELETE /api/watchlist/:id - 删除关注
  wl.delete('/:id', (c) => watchlistController.deleteWatchlistItem(c));

  // POST /api/watchlist/:id/promote - 关注转持有
  wl.post('/:id/promote', (c) => watchlistController.promoteToHolding(c));

  app.route('/api/v1/watchlist', wl);
}
