/** 只读探针：触发 review 123 的关注股检查自愈（CONFIRMED 且有失败项 → AI_DONE），不跑 AI。 */
import 'dotenv/config';
import { initDatabase } from '../src/config/database.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';

(async () => {
  await initDatabase();
  const check: any = await reviewService.getWatchlistPurchaseCheck(2, 123);
  const items = Array.isArray(check?.items) ? check.items : [];
  const retry = items.filter((item: any) => !String(item.aiSuggest || '').trim() || item.aiOutcome?.status === 'FAILED');
  console.log(JSON.stringify({
    status: check?.status,
    items: items.length,
    retryItems: retry.length,
    scoredWatchlistIds: Array.isArray(check?.scoredWatchlistIds) ? check.scoredWatchlistIds.length : null,
    scoreApplied: check?.scoreApplied === true,
  }, null, 2));
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
