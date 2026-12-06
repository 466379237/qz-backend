/**
 * 探针：验证关注股检查自动分批修复的两个关键点（plan2 AC-2 / AC-3）
 * 1) resolveWorkflowBatchMaxItems 能从发布版定义读到 watchBatch/chBatch 的生效项数上限（期望 48）
 * 2) 77 项按 48 分批的切片正确（期望 [48, 29]，下标 0..76 无重复无遗漏）
 * 运行：npx tsx .dev-run/verify-batch-max-items.ts
 */
import 'dotenv/config';
import { initDatabase } from '../src/config/database.js';
import { resolveWorkflowBatchMaxItems } from '../src/modules/ai-workflow/engine.js';

function chunkIndexes(indexes: number[], size: number): number[][] {
  const chunks: number[][] = [];
  for (let start = 0; start < indexes.length; start += size) {
    chunks.push(indexes.slice(start, start + size));
  }
  return chunks;
}

async function main() {
  await initDatabase();
  const watchMax = await resolveWorkflowBatchMaxItems('watchlist_purchase_v1', 'watchBatch');
  const channelMax = await resolveWorkflowBatchMaxItems('channel_holding_v1', 'chBatch');
  console.log(`watchlist_purchase_v1/watchBatch=${watchMax}`);
  console.log(`channel_holding_v1/chBatch=${channelMax}`);
  if (watchMax !== 48 || channelMax !== 48) {
    throw new Error(`期望均为 48，实际 watch=${watchMax}, channel=${channelMax}`);
  }

  // AC-3：与 review.provider.runWatchlistPurchaseViaWorkflow 相同的切片口径
  const indexes = Array.from({ length: 77 }, (_, i) => i);
  const chunks = chunkIndexes(indexes, watchMax as number);
  const sizes = chunks.map((c) => c.length);
  const flat = chunks.flat().sort((a, b) => a - b);
  const covered = flat.length === indexes.length && flat.every((v, i) => v === i);
  console.log(`chunk sizes=${JSON.stringify(sizes)} covered=${covered}`);
  if (JSON.stringify(sizes) !== '[48,29]' || !covered) {
    throw new Error('分批切片断言失败');
  }
  console.log('PASS');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('FAIL:', err?.message || err);
    process.exit(1);
  },
);
