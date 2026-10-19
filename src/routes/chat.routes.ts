import { Hono } from 'hono';
import { chatController } from '../controllers/chat.controller.js';

/**
 * AI 聊天路由
 * 会话 CRUD + 流式/非流式提问 + 标的预览 + 消息反馈
 */
export function registerChatRoutes(app: Hono) {
  const router = new Hono();

  // 会话
  router.post('/conversations', (c) => chatController.create(c));
  router.get('/conversations', (c) => chatController.list(c));
  router.get('/conversations/:uuid', (c) => chatController.detail(c));
  router.patch('/conversations/:uuid', (c) => chatController.update(c));
  router.delete('/conversations/:uuid', (c) => chatController.remove(c));

  // 消息（流式主路径 + 非流式兜底）
  router.post('/conversations/:uuid/messages', (c) => chatController.askStream(c));
  router.post('/conversations/:uuid/messages/sync', (c) => chatController.askSync(c));

  // 标的预览
  router.get('/stocks/:keyword/preview', (c) => chatController.previewStock(c));

  // 消息反馈
  router.post('/messages/:uuid/feedback', (c) => chatController.feedback(c));

  app.route('/api/v1/chat', router);
}
