import { Hono } from 'hono';
import { reviewController } from '../controllers/review.controller.js';

/**
 * 复盘管理路由
 */
export function registerReviewRoutes(app: Hono) {
  const review = new Hono();

  review.get('/', (c) => reviewController.getReviewList(c));
  review.post('/', (c) => reviewController.createReview(c));
  review.get('/previous-holding-review', (c) => reviewController.getPreviousHoldingReview(c));
  review.get('/previous-holding-review-list', (c) => reviewController.getPreviousHoldingReviewList(c));
  review.get('/ma-diff-history', (c) => reviewController.getMaDiffHistory(c));
  // 持仓做T对账：进入个股页触发（纯规则工作流，异步不阻塞）
  review.post('/personal/reconcile-check', (c) => reviewController.runReconcileCheck(c));
  review.get('/personal/reconcile-check', (c) => reviewController.getReconcileCheck(c));
  // 三号战法 v9：进入个股页 / 切股时按最新日K推进信号（纯规则，只读建议，同一信号日幂等）
  review.post('/personal/strategy-v9/run', (c) => reviewController.runStrategyV9(c));
  review.get('/personal/strategy-v9/latest', (c) => reviewController.getStrategyV9(c));
  // 主力行为（洗盘/破位）：进入个股页按需计算；当天 15:00 后成功过则复用
  review.post('/personal/tech-pattern/run', (c) => reviewController.runTechPattern(c));
  review.post('/:id/complete', (c) => reviewController.completeReview(c));
  review.post('/:id/holdings/:holdingId/run-ai', (c) => reviewController.runHoldingAi(c));
  review.post('/:id/holdings/:holdingId/save-ai-result', (c) => reviewController.saveHoldingAiResult(c));
  review.post('/:id/personal-complete', (c) => reviewController.completePersonalReview(c));
  review.get('/:id/watchlist-purchase-check', (c) => reviewController.getWatchlistPurchaseCheck(c));
  review.get('/:id/stop-loss-watch', (c) => reviewController.getStopLossWatchAnalysis(c));
  review.post('/:id/watchlist-purchase-check/run-ai', (c) => reviewController.runWatchlistPurchaseCheckAi(c));
  review.put('/:id/watchlist-purchase-check', (c) => reviewController.saveWatchlistPurchaseCheck(c));
  review.get('/:id/channel-holding-check', (c) => reviewController.getChannelHoldingCheck(c));
  review.post('/:id/channel-holding-check/run-ai', (c) => reviewController.runChannelHoldingCheckAi(c));
  review.put('/:id/channel-holding-check', (c) => reviewController.saveChannelHoldingCheck(c));
  // 主动ETF（个人复盘第5环节）：读取结果 / 手动重新采集
  review.get('/:id/active-etf-check', (c) => reviewController.getActiveEtfCheck(c));
  review.post('/:id/active-etf-check/run', (c) => reviewController.runActiveEtfCheck(c));
  // 复盘关联事件上下文（AS_OF/LATEST 筛选、手动范围、重新语义筛选）
  review.get('/:id/event-context', (c) => reviewController.getEventContext(c));
  review.put('/:id/event-scope', (c) => reviewController.saveEventScope(c));
  review.post('/:id/event-context/screen', (c) => reviewController.screenEventContext(c));
  review.get('/:id', (c) => reviewController.getReviewDetail(c));
  review.put('/:id', (c) => reviewController.updateReview(c));
  review.delete('/:id', (c) => reviewController.deleteReview(c));
  review.put('/holdings/:holdingId/note', (c) => reviewController.updateHoldingNote(c));
  review.post('/holdings/:holdingId/save-personal-review', (c) => reviewController.saveHoldingReview(c));
  review.put('/:id/batch-complete-holdings', (c) => reviewController.batchCompleteHoldings(c));

  app.route('/api/v1/reviews', review);
}
