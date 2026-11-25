/**
 * 股感训练接口烟测（可重复运行，断言失败即非零退出）
 *
 * 为什么不用 /training/market：外部行情源在 CI/本机可能不可用，本脚本改为直接注入
 * 一段合成日K到 training_session（等价于建会话时的 bars_json 快照），
 * 从而稳定验证：控制器 → 服务 → 引擎 → 五张表 的完整链路与「只下发已揭晓行情」约束。
 * 测试数据在 finally 中按 session 级联清理。
 *
 * 运行：npm run test:training:api
 */
import { strict as assert } from 'node:assert';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import {
  trainingFill,
  trainingOrder,
  trainingSession,
  trainingSnapshot,
  trainingTrade,
  users,
} from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import type { TrainingBar } from '../src/types/training.js';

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
): Promise<{ json: any }> {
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
  return { json };
}

function expectOk(result: { json: any }, label: string): any {
  assert.equal(result.json?.code, 0, `${label}：期望 code=0，实际 ${result.json?.code} / ${result.json?.message}`);
  return result.json.data;
}

function expectFail(result: { json: any }, code: number, hint: string, label: string): void {
  assert.equal(result.json?.code, code, `${label}：期望 code=${code}，实际 ${result.json?.code}`);
  assert.ok(
    String(result.json?.message ?? '').includes(hint),
    `${label}：错误文案应包含「${hint}」，实际「${result.json?.message}」`,
  );
}

/** 造一段按交易日递增的合成日K（20 根，跳周末） */
function buildBars(count = 20): TrainingBar[] {
  const dates: string[] = [];
  const cursor = new Date(Date.UTC(2025, 0, 2));
  while (dates.length < count) {
    const weekday = cursor.getUTCDay();
    if (weekday !== 0 && weekday !== 6) dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates.map((date, index) => {
    const close = Number((10 + index * 0.01).toFixed(2));
    return {
      date,
      open: Number((close - 0.02).toFixed(2)),
      high: Number((close + 0.2).toFixed(2)),
      low: Number((close - 0.2).toFixed(2)),
      close,
      volume: 100000,
      prevClose: index === 0 ? 10 : Number((10 + (index - 1) * 0.01).toFixed(2)),
    };
  });
}

async function main(): Promise<void> {
  await initDatabase();
  const db = getDb();

  const username = `qa_training_${Date.now()}`;
  const insertedUser = await db
    .insert(users)
    .values({
      uuid: generateUuid(),
      username,
      passwordHash: 'qa-only-placeholder',
      displayName: 'QA训练',
      role: 'ADMIN',
    })
    .$returningId();
  const userId = insertedUser[0]?.id as number;
  assert.ok(userId > 0);

  const token = jwt.sign({ userId, username, role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });
  const otherToken = jwt.sign(
    { userId: 987654321, username: 'qa_other', role: 'ADMIN' },
    CONFIG.jwtSecret,
    { expiresIn: '1h' },
  );

  const bars = buildBars();
  const sessionUuid = generateUuid();
  const sessionInserted = await db
    .insert(trainingSession)
    .values({
      uuid: sessionUuid,
      userId,
      stockCode: '600000',
      stockName: 'QA训练股',
      startDate: bars[0].date,
      endDate: bars[bars.length - 1].date,
      cursorDate: bars[0].date,
      initialCash: '100000.00',
      lossLimit: '30.00',
      cash: '100000.00',
      position: 0,
      availablePosition: 0,
      reservedPosition: 0,
      avgCost: '0.000',
      peakEquity: '100000.00',
      maxDrawdown: '0.00',
      realizedPnl: '0.00',
      status: 'RUNNING',
      endReason: null,
      barsJson: JSON.stringify(bars),
    })
    .$returningId();
  const sessionId = sessionInserted[0]?.id as number;

  await db.insert(trainingSnapshot).values({
    uuid: generateUuid(),
    sessionId,
    tradeDate: bars[0].date,
    cash: '100000.00',
    position: 0,
    availablePosition: 0,
    reservedPosition: 0,
    marketValue: '0.00',
    equity: '100000.00',
    drawdown: '0.00',
  });

  try {
    // 1) 详情：只下发 1 根K线（首日）
    const initial = expectOk(
      await api(token, 'GET', `/api/v1/training/sessions/${sessionUuid}`),
      '获取训练详情',
    );
    assert.equal(initial.bars.length, 1, '首日只应下发 1 根已揭晓K线');
    assert.equal(initial.progress.index, 1);
    assert.equal(initial.progress.total, 20);
    check('详情只下发已揭晓行情（首日 1 根）');

    // 2) 手动买入 100 股
    const afterBuy = expectOk(
      await api(token, 'POST', `/api/v1/training/sessions/${sessionUuid}/trades`, { side: 'buy', qty: 100 }),
      '手动买入',
    );
    assert.equal(afterBuy.session.position, 100);
    assert.equal(afterBuy.session.availablePosition, 0, 'T+1：当日买入不可卖');
    assert.ok(afterBuy.session.cash < 100000, '买入后现金应减少（含费用）');
    assert.equal(afterBuy.trades.length, 1);
    check('手动买入按收盘价成交且 T+1 生效');

    // 3) 非法数量
    expectFail(
      await api(token, 'POST', `/api/v1/training/sessions/${sessionUuid}/trades`, { side: 'buy', qty: 150 }),
      4001,
      '100 股',
      '非法数量',
    );
    check('数量非 100 整数倍被拒绝');

    // 4) 推进 1 日：可卖转为 100，K 线增加到 2 根
    const day2 = expectOk(
      await api(token, 'POST', `/api/v1/training/sessions/${sessionUuid}/advance`, { days: 1 }),
      '推进交易日',
    );
    assert.equal(day2.bars.length, 2);
    assert.equal(day2.session.availablePosition, 100, '次日买入持仓转为可卖');
    assert.equal(day2.session.cursorDate, bars[1].date);
    check('推进交易日后 T+1 可卖与已揭晓K线同步');

    // 5) 创建止盈止损（一次性卖出单应预留 100 股）
    const afterOrder = expectOk(
      await api(token, 'POST', `/api/v1/training/sessions/${sessionUuid}/orders`, {
        mode: 'tp_sl',
        qty: 100,
        validDays: 5,
        params: { tpPct: 10, slPct: 7 },
      }),
      '创建止盈止损',
    );
    assert.equal(afterOrder.orders.length, 1);
    assert.equal(afterOrder.orders[0].reservedQty, 100);
    assert.equal(afterOrder.session.reservedPosition, 100);
    assert.ok(afterOrder.orders[0].tpPrice > 0 && afterOrder.orders[0].slPrice > 0);
    check('止盈止损创建成功并预留持仓');

    // 6) 撤单释放预留
    const orderId = afterOrder.orders[0].id;
    const afterCancel = expectOk(
      await api(token, 'DELETE', `/api/v1/training/sessions/${sessionUuid}/orders/${orderId}`),
      '撤单',
    );
    assert.equal(afterCancel.orders[0].status, 'cancelled');
    assert.equal(afterCancel.session.reservedPosition, 0);
    check('撤单释放预留持仓');

    // 6.5) 创建回落卖出（一次性卖出应预留 100 股，targetPrice 复用为监控价）
    const closePrice = Number(day2.bars[day2.bars.length - 1].close);
    const pullback = expectOk(
      await api(token, 'POST', `/api/v1/training/sessions/${sessionUuid}/orders`, {
        mode: 'pullback_sell',
        qty: 100,
        validDays: 5,
        params: { monitorPrice: closePrice * 1.05, pullbackPct: 3, priceMode: 'trigger' },
      }),
      '创建回落卖出',
    );
    const pullbackOrder = pullback.orders.find((item: any) => item.mode === 'pullback_sell');
    assert.ok(pullbackOrder, '应返回回落卖出条件单');
    assert.equal(pullbackOrder.side, 'sell');
    assert.equal(pullbackOrder.reservedQty, 100);
    assert.ok(pullbackOrder.targetPrice > 0);
    assert.ok(pullbackOrder.validFrom && pullbackOrder.validTo, '应返回有效期限起止日期');
    check('回落卖出创建成功并预留持仓');

    // 撤掉回落卖出，避免影响后续放弃训练断言
    expectOk(
      await api(token, 'DELETE', `/api/v1/training/sessions/${sessionUuid}/orders/${pullbackOrder.id}`),
      '撤销回落卖出',
    );

    // 7) 越权访问他人会话
    expectFail(
      await api(otherToken, 'GET', `/api/v1/training/sessions/${sessionUuid}`),
      4001,
      '训练会话不存在',
      '越权访问',
    );
    check('越权访问被拒绝');

    // 8) 历史列表
    const list = expectOk(await api(token, 'GET', '/api/v1/training/sessions?page=1&pageSize=5'), '训练列表');
    assert.ok(list.total >= 1);
    assert.ok(list.list.some((item: any) => item.uuid === sessionUuid));
    check('历史训练列表可见');

    // 9) 放弃训练
    expectOk(await api(token, 'DELETE', `/api/v1/training/sessions/${sessionUuid}`), '放弃训练');
    const ended = expectOk(
      await api(token, 'GET', `/api/v1/training/sessions/${sessionUuid}`),
      '结束后详情',
    );
    assert.equal(ended.session.status, 'ENDED');
    assert.ok(String(ended.session.endReason).includes('放弃'));
    check('放弃训练后会话转为已结束');
  } finally {
    // 级联清理（无外键，按写入顺序删）
    await db.delete(trainingFill).where(eq(trainingFill.sessionId, sessionId));
    await db.delete(trainingTrade).where(eq(trainingTrade.sessionId, sessionId));
    await db.delete(trainingOrder).where(eq(trainingOrder.sessionId, sessionId));
    await db.delete(trainingSnapshot).where(eq(trainingSnapshot.sessionId, sessionId));
    await db.delete(trainingSession).where(eq(trainingSession.id, sessionId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }

  console.log(`\n全部 ${passed} 项通过`);
}

// 注意：app 里的限流中间件有 setInterval，会把事件循环挂住；跑完必须显式退出
main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('训练接口烟测失败:', error?.message || error);
    process.exit(1);
  });
