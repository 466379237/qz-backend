import { Hono } from 'hono';
import { weeklyReviewController } from '../controllers/weeklyReview.controller.js';

/**
 * 周复盘路由
 * 静态路由（/week-data、/list）先于根路径与参数化路由注册，避免被误匹配
 */
export function registerWeeklyReviewRoutes(app: Hono) {
  const router = new Hono();
  router.get('/week-data', (c) => weeklyReviewController.getWeekData(c));
  router.get('/list', (c) => weeklyReviewController.getList(c));
  router.get('/', (c) => weeklyReviewController.getByWeek(c));
  router.post('/', (c) => weeklyReviewController.save(c));
  router.delete('/:id', (c) => weeklyReviewController.remove(c));
  app.route('/api/v1/weekly-reviews', router);
}