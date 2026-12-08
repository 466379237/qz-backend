import { Hono } from 'hono';
import { reviewImageImportController } from '../controllers/reviewImageImport.controller.js';

/** 个人复盘创建页-图片识别（只识别，不写业务数据） */
export function registerReviewImageImportRoutes(app: Hono) {
  const router = new Hono();
  router.post('/recognize', (c) => reviewImageImportController.recognize(c));
  app.route('/api/v1/review-import', router);
}
