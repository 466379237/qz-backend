import { Hono } from 'hono';
import { ragController } from '../controllers/rag.controller.js';

/**
 * RAG 个人知识库路由（/api/v1/rag）
 * Hono 铁律：静态路径注册在 /:id 之前，避免 documents/text、documents/upload 被参数路由吞掉。
 */
export function registerRagRoutes(app: Hono) {
  const router = new Hono();

  router.get('/config', (c) => ragController.getConfig(c));
  router.put('/config', (c) => ragController.saveConfig(c));
  router.post('/config/test', (c) => ragController.testConfig(c));

  router.get('/documents', (c) => ragController.listDocuments(c));
  router.post('/documents/text', (c) => ragController.createFromText(c));
  router.post('/documents/upload', (c) => ragController.upload(c));
  router.get('/documents/:id/chunks', (c) => ragController.listChunks(c));
  router.delete('/documents/:id', (c) => ragController.deleteDocument(c));

  router.post('/search', (c) => ragController.search(c));

  app.route('/api/v1/rag', router);
}
