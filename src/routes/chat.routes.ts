import { Hono } from 'hono';
import { chatController } from '../controllers/chat.controller.js';

/**
 * AI 聊天路由
 * 会话 CRUD + 流式/非流式提问 + 消息反馈
 * （标的绑定已废弃：标的一律从消息文本解析，见 chat.provider.resolveContextTarget）
 */
export function registerChatRoutes(app: Hono) {
  const router = new Hono();

  // 会话
  router.post('/conversations', (c) => chatController.create(c));
  // 股票专属会话（静态路径必须排在 /conversations/:uuid 之前）
  router.post('/conversations/ensure-stock', (c) => chatController.ensureStock(c));
  router.get('/conversations/by-stock/:stockCode', (c) => chatController.latestByStock(c));
  // 持股变动主动提示（个人复盘进入个股页时调用；静态路径无 :uuid 冲突）
  router.post('/proactive/holding-change', (c) => chatController.promptHoldingChange(c));
  // 切股时作废上一只股票的待确认做T卡（避免串单 + 让切回时重新询问）
  router.post('/proactive/invalidate-pending', (c) => chatController.invalidatePendingForStock(c));
  router.get('/conversations', (c) => chatController.list(c));
  router.get('/conversations/:uuid', (c) => chatController.detail(c));
  router.patch('/conversations/:uuid', (c) => chatController.update(c));
  router.delete('/conversations/:uuid', (c) => chatController.remove(c));

  // 消息（流式主路径 + 非流式兜底）
  router.post('/conversations/:uuid/messages', (c) => chatController.askStream(c));
  router.post('/conversations/:uuid/messages/sync', (c) => chatController.askSync(c));
  // 挂起的工作流确认/取消（做T 卡片与通用确认卡片共用）
  router.post('/conversations/:uuid/confirmations/:approvalId', (c) => chatController.confirm(c));

  // 消息反馈
  router.post('/messages/:uuid/feedback', (c) => chatController.feedback(c));

  app.route('/api/v1/chat', router);
}
