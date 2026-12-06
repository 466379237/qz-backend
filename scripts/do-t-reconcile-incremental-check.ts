/**
 * 做T 分次登记 / 持股对账回归校验（可重复运行，断言失败即非 0 退出）
 *
 * 覆盖：
 *   1) 欠仓 600 → 先登记 300 → 再登记 400 的对账数值变化；
 *   2) 落库后回复文案：还差多少 / 多出多少 / 已对平；
 *   3) 多笔做T记录合并计算（400 + 800 = 1200），并排除已平仓/已删除记录。
 *
 * 运行：npm run test:dot:reconcile
 */
import { strict as assert } from 'node:assert';
import { eq } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { users, intradayTRecords } from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { computeReconcileNumbers } from '../src/modules/ai-workflow/handlers/holdingReconcile.handler.js';
import {
  buildVerifyMessage,
  type ReconcileVerification,
} from '../src/modules/ai-workflow/handlers/dotRecordWrite.handler.js';
import { buyPlanBaselineService } from '../src/services/buyPlanBaseline.service.js';

let passed = 0;

function check(label: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`✔ ${label}`);
}

console.log('=== 做T 分次登记 / 持股对账回归 ===');

// ---------------- 1) 对账数值：欠 600 → 300 → 400 ----------------
const baselineQty = 3400;
const currentQty = 1600;

check('初始欠仓 600：residual=-600 / shortfall=600', () => {
  const n = computeReconcileNumbers({ baselineQty, currentQty, openAdjust: -1200 });
  assert.equal(n.deltaQty, -1800);
  assert.equal(n.expectedQty, 2200);
  assert.equal(n.residualQty, -600);
  assert.equal(n.shortfallQty, 600);
  assert.equal(n.balanced, false);
});

check('第一次登记 300 后仍欠 300：residual=-300', () => {
  const n = computeReconcileNumbers({ baselineQty, currentQty, openAdjust: -1500 });
  assert.equal(n.expectedQty, 1900);
  assert.equal(n.residualQty, -300);
  assert.equal(n.shortfallQty, 300);
  assert.equal(n.balanced, false);
});

check('第二次登记 400 后转多仓 100：residual=+100 / balanced=true', () => {
  const n = computeReconcileNumbers({ baselineQty, currentQty, openAdjust: -1900 });
  assert.equal(n.expectedQty, 1500);
  assert.equal(n.residualQty, 100);
  assert.equal(n.shortfallQty, 0);
  assert.equal(n.balanced, true);
});

check('一次登记 600 后对平：residual=0', () => {
  const n = computeReconcileNumbers({ baselineQty, currentQty, openAdjust: -1800 });
  assert.equal(n.expectedQty, 1600);
  assert.equal(n.residualQty, 0);
  assert.equal(n.shortfallQty, 0);
  assert.equal(n.balanced, true);
});

// ---------------- 2) 落库后回复文案 ----------------
function verification(residualQty: number, expectedQty: number, stockCode = '000063'): ReconcileVerification {
  return {
    stockCode,
    tradeDate: '2026-12-01',
    balanced: residualQty <= 0,
    residualQty,
    expectedQty,
  };
}

check('第一次 300 的回复：提示还差 300 股', () => {
  const msg = buildVerifyMessage('已登记 1 笔做T 记录', [verification(-300, 1900)]);
  assert.ok(msg.includes('还差 300 股'), msg);
  assert.ok(msg.includes('可继续登记'), msg);
});

check('第二次 400 的回复：提示多出 100 股（按加仓处理）', () => {
  const msg = buildVerifyMessage('已登记 1 笔做T 记录', [verification(100, 1500)]);
  assert.ok(msg.includes('多出 100 股'), msg);
  assert.ok(msg.includes('按加仓处理'), msg);
});

check('刚好对平的回复：提示持股已对平', () => {
  const msg = buildVerifyMessage('已登记 1 笔做T 记录', [verification(0, 1600)]);
  assert.ok(msg.includes('已对平'), msg);
  assert.ok(msg.includes('1600'), msg);
});

check('多股票混合：欠仓与多仓分别说明', () => {
  const msg = buildVerifyMessage('已登记 2 笔做T 记录', [
    verification(-300, 1900, '000063'),
    verification(100, 1500, '600745'),
  ]);
  assert.ok(msg.includes('000063 还差 300 股'), msg);
});

check('对账未成功（balanced=null）：不追加对账结论', () => {
  const msg = buildVerifyMessage('已登记 1 笔做T 记录', [{
    stockCode: '000063',
    tradeDate: '2026-12-01',
    balanced: null,
    residualQty: null,
    expectedQty: null,
    error: '对账未启用',
  }]);
  assert.equal(msg, '已登记 1 笔做T 记录');
});

// ---------------- 3) 多笔记录合并计算（真实 DB） ----------------
async function main() {
  await initDatabase();
  const db = getDb();

  const username = `qa_dot_reconcile_${Date.now()}`;
  const [insertedUser] = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA做T对账',
    role: 'ADMIN',
  }).$returningId();
  const userId = Number(insertedUser?.id);
  assert.ok(userId > 0);

  const tradeDate = '2026-12-01';
  const dayValue = new Date(`${tradeDate}T00:00:00`);

  const insertRecord = async (params: {
    direction: 'BUY_FIRST' | 'SELL_FIRST';
    openQty: number;
    status?: string;
    deletedAt?: Date | null;
  }) => {
    const isBuy = params.direction === 'BUY_FIRST';
    await db.insert(intradayTRecords).values({
      uuid: generateUuid(),
      userId,
      stockCode: '000063',
      stockName: '中兴通讯',
      securityType: 'STOCK',
      tradeDate: dayValue,
      direction: params.direction,
      openSide: isBuy ? 'BUY' : 'SELL',
      openPrice: '27.850',
      openQty: params.openQty,
      openAmount: (27.85 * params.openQty).toFixed(2),
      openTime: new Date(`${tradeDate}T09:30:00`),
      breakevenClosePrice: isBuy ? '28.100' : '27.600',
      targetClosePrice: isBuy ? '28.500' : '27.300',
      status: params.status ?? 'OPEN',
      sourceChannel: 'CHAT',
      deletedAt: params.deletedAt ?? null,
    } as any);
  };

  try {
    await insertRecord({ direction: 'SELL_FIRST', openQty: 400 });
    await insertRecord({ direction: 'SELL_FIRST', openQty: 800 });
    const adjust1 = await buyPlanBaselineService.computeOpenTAdjust(userId, '000063', tradeDate);
    check(`多笔合并：400 + 800 → openAdjust=${adjust1}（期望 -1200）`, () => {
      assert.equal(adjust1, -1200);
    });

    await insertRecord({ direction: 'SELL_FIRST', openQty: 300 });
    const adjust2 = await buyPlanBaselineService.computeOpenTAdjust(userId, '000063', tradeDate);
    check(`分次累计：再登记 300 → openAdjust=${adjust2}（期望 -1500）`, () => {
      assert.equal(adjust2, -1500);
    });

    await insertRecord({ direction: 'BUY_FIRST', openQty: 200 });
    const adjust3 = await buyPlanBaselineService.computeOpenTAdjust(userId, '000063', tradeDate);
    check(`混合方向：再登记正T 200 → openAdjust=${adjust3}（期望 -1300）`, () => {
      assert.equal(adjust3, -1300);
    });

    // 已平仓、已删除的记录不能重复影响差额
    await insertRecord({ direction: 'SELL_FIRST', openQty: 100, status: 'FILLED' });
    await insertRecord({ direction: 'SELL_FIRST', openQty: 50, deletedAt: new Date() });
    const adjust4 = await buyPlanBaselineService.computeOpenTAdjust(userId, '000063', tradeDate);
    check(`排除已平仓/已删除：openAdjust=${adjust4}（期望仍为 -1300）`, () => {
      assert.equal(adjust4, -1300);
    });
  } finally {
    await db.delete(intradayTRecords).where(eq(intradayTRecords.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }

  console.log(`\n全部通过：${passed} 项`);
}

// 数据库连接/定时器会挂住事件循环，脚本结束必须显式退出
main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n测试失败：', error?.message || error);
    process.exit(1);
  });
