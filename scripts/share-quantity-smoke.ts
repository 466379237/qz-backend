/**
 * 持股数量管理（基数 / 做T数 / 实际持仓）接口验证脚本
 *
 * 覆盖：
 *   S1 无做T记录 → items=[]、dotQty=0、基数正常返回
 *   S2 正T/反T 混合 → dotBuyQty / dotSellQty / dotQty 分项正确
 *   S3 单条正T 转基数 → 基数 +remaining，记录 ABANDONED 且从列表移除
 *   S4 重复转换同一记录 → 2001，基数不变
 *   S5 批量正反T 混合转换 → 基数按 delta 净额更新
 *   S6 越权 → 1005
 *   S7 转换后基数 ≤0 → 2001 且事务回滚
 *   S8 未建立基数 → 2001
 *   S9 参数校验 → 1001
 *
 * 运行：npm run test:share-qty
 */
import { strict as assert } from 'node:assert';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import {
  users,
  stockPool,
  stockBaselines,
  intradayTRecords,
  intradayTFills,
} from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { latestTradingDay } from '../src/utils/tradingDays.js';

let passed = 0;
function check(label: string): void {
  passed += 1;
  console.log(`✔ ${label}`);
}

async function api(
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function expectOk(result: { json: any }, label: string): any {
  assert.equal(result.json?.code, 0, `${label}：期望 code=0，实际 ${result.json?.code} / ${result.json?.message}`);
  return result.json.data;
}

function expectFail(result: { json: any }, code: number, label: string): any {
  assert.equal(result.json?.code, code, `${label}：期望 code=${code}，实际 ${result.json?.code} / ${result.json?.message}`);
  return result.json;
}

async function main() {
  await initDatabase();
  const db = getDb();

  const username = `qa_share_qty_${Date.now()}`;
  const insertedUser = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA持股数量',
    role: 'ADMIN',
  }).$returningId();
  const userId = insertedUser[0]?.id as number;
  assert.ok(userId > 0);

  const F = { code: '600105', name: '混合做T股', qty: 1500 };
  const G = { code: '600106', name: '无做T股', qty: 500 };
  const H = { code: '600107', name: '反T超基数股', qty: 300 };
  const I = { code: '600108', name: '无基数股', qty: 400 };
  const ALL = [F, G, H, I];

  await db.insert(stockPool).values(ALL.map((item) => ({
    uuid: generateUuid(),
    userId,
    stockCode: item.code,
    stockName: item.name,
    securityType: 'STOCK',
    quantity: item.qty,
    costPrice: '10.000',
    latestPrice: '10.000',
  })));

  const token = jwt.sign({ userId, username, role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });
  const otherToken = jwt.sign(
    { userId: 987654322, username: 'qa_other_share_qty', role: 'ADMIN' },
    CONFIG.jwtSecret,
    { expiresIn: '1h' },
  );

  const tradeDate = latestTradingDay();

  /** 插入一条做T记录，返回自增 ID */
  async function addTRecord(input: {
    stockCode: string;
    stockName: string;
    direction: 'BUY_FIRST' | 'SELL_FIRST';
    openPrice: number;
    openQty: number;
    closeQty?: number;
    status?: 'OPEN' | 'PARTIAL' | 'FILLED';
    time: string;
  }): Promise<number> {
    const closeQty = input.closeQty ?? 0;
    const inserted = await db.insert(intradayTRecords).values({
      uuid: generateUuid(),
      userId,
      stockCode: input.stockCode,
      stockName: input.stockName,
      securityType: 'STOCK',
      tradeDate: new Date(`${tradeDate}T00:00:00`),
      direction: input.direction,
      openSide: input.direction === 'BUY_FIRST' ? 'BUY' : 'SELL',
      openPrice: String(input.openPrice.toFixed(3)),
      openQty: input.openQty,
      openAmount: String((input.openQty * input.openPrice).toFixed(2)),
      openTime: new Date(`${tradeDate}T${input.time}`),
      breakevenClosePrice: String(input.openPrice.toFixed(3)),
      targetClosePrice: String(input.openPrice.toFixed(3)),
      closeQty,
      closeAmount: String((closeQty * input.openPrice).toFixed(2)),
      status: input.status ?? 'OPEN',
      sourceChannel: 'FORM',
    }).$returningId();
    return inserted[0]?.id as number;
  }

  /** 手动建立基数 */
  async function setBaseline(code: string, name: string, qty: number) {
    expectOk(await api(token, 'POST', '/api/v1/buy-plans/baseline/reset', {
      stockCode: code,
      stockName: name,
      baselineQty: qty,
      baselineShareBalance: qty,
    }), `设置 ${code} 基数`);
  }

  try {
    // ---- 数据准备 ----
    await setBaseline(F.code, F.name, 1000);
    await setBaseline(G.code, G.name, 500);
    await setBaseline(H.code, H.name, 100);

    const r1 = await addTRecord({ stockCode: F.code, stockName: F.name, direction: 'BUY_FIRST', openPrice: 10, openQty: 300, time: '09:35:00' });
    const r2 = await addTRecord({ stockCode: F.code, stockName: F.name, direction: 'SELL_FIRST', openPrice: 10.2, openQty: 200, time: '10:00:00' });
    const r3 = await addTRecord({ stockCode: F.code, stockName: F.name, direction: 'BUY_FIRST', openPrice: 10.05, openQty: 500, closeQty: 200, status: 'PARTIAL', time: '10:30:00' });
    const r4 = await addTRecord({ stockCode: H.code, stockName: H.name, direction: 'SELL_FIRST', openPrice: 10.1, openQty: 200, time: '11:00:00' });
    const r5 = await addTRecord({ stockCode: I.code, stockName: I.name, direction: 'BUY_FIRST', openPrice: 10, openQty: 100, time: '13:30:00' });

    // ---- S1 无做T记录 ----
    const g = expectOk(await api(token, 'GET', `/api/v1/buy-plans/share-quantity?stockCode=${G.code}`), 'G 持股数量');
    assert.equal(g.items.length, 0, 'G 不应有做T条目');
    assert.equal(g.dotQty, 0, 'G 做T数应为 0');
    assert.equal(g.holdingQty, G.qty, 'G 实际持仓应等于股池数量');
    assert.equal(g.baseline.baselineQty, 500, 'G 基数应正常返回');
    check('S1：无做T记录 → items=[]、dotQty=0、基数/实际持仓正常');

    // ---- S2 正反T分项 ----
    const f1 = expectOk(await api(token, 'GET', `/api/v1/buy-plans/share-quantity?stockCode=${F.code}`), 'F 持股数量');
    assert.equal(f1.items.length, 3, `F 应有 3 条未完成做T，实际 ${f1.items.length}`);
    assert.equal(f1.dotBuyQty, 600, `正T剩余应为 300+300=600，实际 ${f1.dotBuyQty}`);
    assert.equal(f1.dotSellQty, 200, `反T待回买应为 200，实际 ${f1.dotSellQty}`);
    assert.equal(f1.dotQty, 400, `做T数净额应为 400，实际 ${f1.dotQty}`);
    assert.equal(f1.holdingQty, F.qty, '实际持仓应等于股池数量');
    check('S2：正T/反T 分项与净额正确（600 / 200 / 400）');

    // ---- S3 单条正T转基数 ----
    const conv1 = expectOk(await api(token, 'POST', '/api/v1/buy-plans/baseline/convert', {
      stockCode: F.code,
      recordIds: [r1],
    }), '单条正T转基数');
    assert.equal(conv1.delta, 300, `单条正T delta 应为 +300，实际 ${conv1.delta}`);
    assert.equal(conv1.baseline.baselineQty, 1300, `基数应为 1000+300=1300，实际 ${conv1.baseline.baselineQty}`);
    assert.equal(conv1.baseline.baselineShareBalance, 1300, '基数余额应同步 +300');
    assert.deepEqual(conv1.convertedIds, [r1]);
    assert.equal(conv1.dotQtyAfter, 100, `转换后做T数应为 100，实际 ${conv1.dotQtyAfter}`);

    const f2 = expectOk(await api(token, 'GET', `/api/v1/buy-plans/share-quantity?stockCode=${F.code}`), 'F 转换后持股数量');
    assert.equal(f2.items.length, 2, '转换后做T列表应移除该条');
    assert.equal(f2.items.some((item: any) => item.id === r1), false, '已转记录不应再次出现在做T列表');
    assert.equal(f2.baseline.baselineQty, 1300);
    check('S3：单条正T转基数 → 基数 +300、记录移出做T列表');

    // ---- S4 重复转换 ----
    expectFail(await api(token, 'POST', '/api/v1/buy-plans/baseline/convert', {
      stockCode: F.code,
      recordIds: [r1],
    }), 2001, '重复转换');
    const f3 = expectOk(await api(token, 'GET', `/api/v1/buy-plans/share-quantity?stockCode=${F.code}`), 'F 重复转换后查询');
    assert.equal(f3.baseline.baselineQty, 1300, '重复转换失败后基数不应变化');
    check('S4：重复转换 → 2001，基数不变');

    // ---- S5 批量正反T混合 ----
    const conv2 = expectOk(await api(token, 'POST', '/api/v1/buy-plans/baseline/convert', {
      stockCode: F.code,
      recordIds: [r2, r3],
    }), '批量正反T转基数');
    assert.equal(conv2.delta, 100, `批量 delta 应为 -200+300=100，实际 ${conv2.delta}`);
    assert.equal(conv2.baseline.baselineQty, 1400, `基数应为 1300+100=1400，实际 ${conv2.baseline.baselineQty}`);
    assert.equal(conv2.dotQtyAfter, 0, `全部转换后做T数应为 0，实际 ${conv2.dotQtyAfter}`);

    const f4 = expectOk(await api(token, 'GET', `/api/v1/buy-plans/share-quantity?stockCode=${F.code}`), 'F 批量转换后查询');
    assert.equal(f4.items.length, 0, '批量转换后做T列表应为空');
    check('S5：批量正反T混合转换 → 基数按净额更新，做T列表清空');

    // ---- 数据库侧确认终态与审计 ----
    const convertedRows = await db
      .select({
        id: intradayTRecords.id,
        status: intradayTRecords.status,
        convertedAt: intradayTRecords.baselineConvertedAt,
        convertedBy: intradayTRecords.baselineConvertedBy,
      })
      .from(intradayTRecords)
      .where(eq(intradayTRecords.userId, userId));
    const convertedMap = new Map(convertedRows.map((row) => [Number(row.id), row]));
    for (const id of [r1, r2, r3]) {
      const row = convertedMap.get(id) as any;
      assert.equal(row.status, 'ABANDONED', `记录 ${id} 应置为 ABANDONED`);
      assert.ok(row.convertedAt, `记录 ${id} 应写入 baseline_converted_at`);
      assert.equal(Number(row.convertedBy), userId, `记录 ${id} 应写入 baseline_converted_by`);
    }
    check('转换终态：status=ABANDONED + baseline_converted_at/by');

    // ---- S6 越权 ----
    expectFail(await api(otherToken, 'POST', '/api/v1/buy-plans/baseline/convert', {
      stockCode: F.code,
      recordIds: [r2],
    }), 1005, '越权转换');
    check('S6：越权转换 → 1005');

    // ---- S7 转换后基数 ≤0 ----
    const beforeH = expectOk(await api(token, 'GET', `/api/v1/buy-plans/share-quantity?stockCode=${H.code}`), 'H 转换前');
    assert.equal(beforeH.baseline.baselineQty, 100);
    expectFail(await api(token, 'POST', '/api/v1/buy-plans/baseline/convert', {
      stockCode: H.code,
      recordIds: [r4],
    }), 2001, '反T超基数转换');
    const afterH = expectOk(await api(token, 'GET', `/api/v1/buy-plans/share-quantity?stockCode=${H.code}`), 'H 转换后');
    assert.equal(afterH.baseline.baselineQty, 100, '转换失败后基数不应变化');
    assert.equal(afterH.items.length, 1, '转换失败后做T记录应保留');
    check('S7：反T导致基数 ≤0 → 2001 且整批回滚');

    // ---- S8 未建立基数 ----
    expectFail(await api(token, 'POST', '/api/v1/buy-plans/baseline/convert', {
      stockCode: I.code,
      recordIds: [r5],
    }), 2001, '无基数转换');
    check('S8：未建立基数 → 2001');

    // ---- S9 参数校验 ----
    expectFail(await api(token, 'GET', '/api/v1/buy-plans/share-quantity?stockCode=abc'), 1001, '非法股票代码');
    expectFail(await api(token, 'POST', '/api/v1/buy-plans/baseline/convert', {
      stockCode: F.code,
      recordIds: [],
    }), 1001, '空记录列表');
    check('S9：参数校验 → 1001');

    console.log(`\n全部通过：${passed} 组用例，0 失败`);
  } finally {
    // 按测试用户清理（绝不影响真实数据）
    await db.delete(stockBaselines).where(eq(stockBaselines.userId, userId));
    await db.delete(intradayTFills).where(eq(intradayTFills.userId, userId));
    await db.delete(intradayTRecords).where(eq(intradayTRecords.userId, userId));
    await db.delete(stockPool).where(eq(stockPool.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }
}

// rateLimiter 中间件内部的 setInterval 会挂住事件循环，脚本结束必须显式退出
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('持股数量接口验证失败：', err?.message || err);
    process.exit(1);
  });
