/**
 * 个人复盘「买入计划 / 基数 / 违纪」P0 接口验证脚本
 *
 * 覆盖（见《05-方案评审与P0实施计划》第九节）：
 *   U1 计划成交 → 建 PLAN_FILL 基线、计划 FILLED
 *   U2 无计划新增股票 → FIRST_TRADE 基线 + INFO 提醒（不记 WARN）
 *   U3 存量净增仓无做T → 1 条 WARN UNRECORDED_T
 *   U4 重复检测幂等（违纪不新增、状态不回退）
 *   U5 正T 首腿（BUY_FIRST OPEN）→ 折算后 delta=0，不误报
 *   U6 倒T 首腿（SELL_FIRST OPEN）→ 折算后 delta=0，不误报
 *   U7 「忽略并设为基数」→ 基数刷新为当前持仓
 *   U8 越权：他人 token 查不到数据
 *   U9 检测开关关闭 → skipped
 *
 * 运行：npm run test:buy-plan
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
  operationRecords,
  buyPlans,
  stockBaselines,
  disciplineViolations,
  intradayTRecords,
  intradayTFills,
  sysConfigs,
} from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { latestTradingDay, prevTradingDay } from '../src/utils/tradingDays.js';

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

async function main() {
  await initDatabase();
  const db = getDb();

  // ---- 测试用户与标的 ----
  const username = `qa_buyplan_${Date.now()}`;
  const insertedUser = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA买入计划',
    role: 'ADMIN',
  }).$returningId();
  const userId = insertedUser[0]?.id as number;
  assert.ok(userId > 0);

  const A = { code: '600100', name: '计划成交股', qty: 1000, bal: 1000 };
  const B = { code: '600101', name: '新增股票', qty: 500, bal: 500 };
  const C = { code: '600102', name: '净增仓股', qty: 1500, bal: 1500 };
  const D = { code: '600103', name: '正T测试股', qty: 1500, bal: 1500 };
  const E = { code: '600104', name: '倒T测试股', qty: 700, bal: 700 };
  const ALL = [A, B, C, D, E];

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
    { userId: 987654321, username: 'qa_other_buyplan', role: 'ADMIN' },
    CONFIG.jwtSecret,
    { expiresIn: '1h' },
  );

  const tradeDate = latestTradingDay();
  const planDate = prevTradingDay(tradeDate);

  /** 插入一条操作记录（A 股买入/卖出，带股份余额） */
  async function addTrade(
    code: string,
    name: string,
    direction: '证券买入' | '证券卖出',
    qty: number,
    price: number,
    balance: number,
    time: string,
  ) {
    await db.insert(operationRecords).values({
      uuid: generateUuid(),
      userId,
      importBatchId: String(Date.now()).slice(0, 14),
      tradeDate,
      tradeTime: time,
      stockCode: code,
      stockName: name,
      direction,
      quantity: qty,
      avgPrice: String(price),
      amount: String(qty * price),
      commission: '5.00',
      otherFee: '0.00',
      stampTax: direction === '证券卖出' ? String((qty * price * 0.0005).toFixed(2)) : '0.00',
      transferFee: '0.00',
      shareBalance: balance,
    });
  }

  try {
    // ---- 数据准备 ----
    // A：计划成交（先建计划，再落成交）
    const plan = expectOk(await api(token, 'POST', '/api/v1/buy-plans', {
      stockCode: A.code,
      stockName: A.name,
      planDate,
      validTradingDays: 1,
      triggerType: 'PRICE_BELOW',
      triggerPrice: 10,
      planQty: 1000,
    }), '创建买入计划');
    assert.equal(plan.conditionStatus, 'PENDING');
    assert.equal(plan.validFrom, tradeDate, '有效起始日应为下一交易日');
    check('建计划：valid_from = 下一交易日');

    await addTrade(A.code, A.name, '证券买入', 1000, 10, A.bal, '09:31:00'); // A 计划成交
    await addTrade(B.code, B.name, '证券买入', 500, 10, B.bal, '09:32:00'); // B 新增股票
    await addTrade(C.code, C.name, '证券买入', 500, 10, C.bal, '09:33:00'); // C 存量净增仓
    await addTrade(D.code, D.name, '证券买入', 500, 10, D.bal, '09:34:00'); // D 正T首腿
    await addTrade(E.code, E.name, '证券买入', 1000, 10, 1000, '09:35:00'); // E 倒T：先买后卖
    await addTrade(E.code, E.name, '证券卖出', 300, 10.2, E.bal, '10:00:00');

    // C/D/E：手动建立基数（模拟历史基数）
    for (const item of [C, D, E]) {
      expectOk(await api(token, 'POST', '/api/v1/buy-plans/baseline/reset', {
        stockCode: item.code,
        stockName: item.name,
        baselineQty: 1000,
        baselineShareBalance: 1000,
      }), `设置 ${item.code} 基数`);
    }

    // D：正T 首腿（BUY_FIRST OPEN 500）
    await db.insert(intradayTRecords).values({
      uuid: generateUuid(),
      userId,
      stockCode: D.code,
      stockName: D.name,
      securityType: 'STOCK',
      tradeDate: new Date(`${tradeDate}T00:00:00`),
      direction: 'BUY_FIRST',
      openSide: 'BUY',
      openPrice: '10.000',
      openQty: 500,
      openAmount: '5000.00',
      openTime: new Date(`${tradeDate}T09:34:00`),
      breakevenClosePrice: '10.100',
      targetClosePrice: '10.200',
      status: 'OPEN',
      sourceChannel: 'FORM',
    });
    // E：倒T 首腿（SELL_FIRST OPEN 300）
    await db.insert(intradayTRecords).values({
      uuid: generateUuid(),
      userId,
      stockCode: E.code,
      stockName: E.name,
      securityType: 'STOCK',
      tradeDate: new Date(`${tradeDate}T00:00:00`),
      direction: 'SELL_FIRST',
      openSide: 'SELL',
      openPrice: '10.200',
      openQty: 300,
      openAmount: '3060.00',
      openTime: new Date(`${tradeDate}T10:00:00`),
      breakevenClosePrice: '10.100',
      targetClosePrice: '10.000',
      status: 'OPEN',
      sourceChannel: 'FORM',
    });

    // ---- 检测 ----
    const detect = expectOk(await api(token, 'POST', '/api/v1/buy-plans/detect', { tradeDate }), '检测');
    assert.equal(detect.skipped, false, '检测不应被跳过');
    assert.ok(detect.baselineCreated >= 2, `应至少新建 2 个基数（计划 + 新增股票），实际 ${detect.baselineCreated}`);
    check('检测执行：未跳过且新建基数');

    const planList = expectOk(await api(token, 'GET', `/api/v1/buy-plans?stockCode=${A.code}`), '计划列表');
    assert.equal(planList[0].conditionStatus, 'FILLED', '计划应推进为 FILLED');
    assert.equal(planList[0].executedQty, 1000);
    check('U1：计划成交 → FILLED / executed_qty=1000');

    const baselineA = expectOk(await api(token, 'GET', `/api/v1/buy-plans/baseline?stockCode=${A.code}`), 'A 基数');
    assert.equal(baselineA.baselineSource, 'PLAN_FILL');
    assert.equal(baselineA.baselineQty, 1000);
    const baselineB = expectOk(await api(token, 'GET', `/api/v1/buy-plans/baseline?stockCode=${B.code}`), 'B 基数');
    assert.equal(baselineB.baselineSource, 'FIRST_TRADE');
    assert.equal(baselineB.baselineQty, 500);
    check('U1/U2：基线来源分别 PLAN_FILL / FIRST_TRADE，首次成交数量即基数');

    const list1 = expectOk(await api(token, 'GET', `/api/v1/discipline/list?tradeDate=${tradeDate}`), '违纪列表');
    const byStock = new Map<string, any>(list1.map((row: any) => [row.stockCode, row]));
    assert.equal(list1.length, 2, `应只有 B（INFO）与 C（WARN）两条，实际 ${list1.length}`);
    assert.equal(byStock.get(B.code)?.severity, 'INFO');
    assert.equal(byStock.get(B.code)?.violationType, 'UNRECORDED_BUY');
    assert.equal(byStock.get(C.code)?.severity, 'WARN');
    assert.equal(byStock.get(C.code)?.violationType, 'UNRECORDED_T');
    assert.equal(byStock.get(C.code)?.deltaQty, 500);
    assert.equal(byStock.get(D.code), undefined, '正T首腿应被折算，不应误报');
    assert.equal(byStock.get(E.code), undefined, '倒T首腿应被折算，不应误报');
    check('U2/U3/U5/U6：新增股票只 INFO；净增仓 WARN；正T/倒T 首腿均不误报');

    // ---- 幂等 ----
    await api(token, 'POST', '/api/v1/buy-plans/detect', { tradeDate });
    const list2 = expectOk(await api(token, 'GET', `/api/v1/discipline/list?tradeDate=${tradeDate}`), '二次检测列表');
    assert.equal(list2.length, 2, '重复检测不应新增违纪');
    check('U4：重复检测幂等，违纪仍为 2 条');

    // ---- 忽略并设为基数 ----
    const violationC = byStock.get(C.code);
    expectOk(await api(token, 'PATCH', `/api/v1/discipline/${violationC.id}/status`, {
      status: 'DISMISSED',
      adoptBaseline: true,
    }), '忽略并设为基数');
    const baselineC = expectOk(await api(token, 'GET', `/api/v1/buy-plans/baseline?stockCode=${C.code}`), 'C 新基数');
    assert.equal(baselineC.baselineShareBalance, C.qty, '基数应刷新为当前持仓');
    check('U7：「忽略并设为基数」把基数刷新为当前持仓');

    // ---- 越权 ----
    const otherList = expectOk(await api(otherToken, 'GET', `/api/v1/discipline/list?tradeDate=${tradeDate}`), '他人列表');
    assert.equal(otherList.length, 0, '他人账号不应看到本用户违纪');
    const otherPlan = expectOk(await api(otherToken, 'GET', `/api/v1/buy-plans?stockCode=${A.code}`), '他人计划');
    assert.equal(otherPlan.length, 0, '他人账号不应看到本用户计划');
    check('U8：user_id 隔离，他人查不到计划/违纪');

    // ---- 开关关闭 ----
    await db.update(sysConfigs).set({ configValue: '0' })
      .where(eq(sysConfigs.configKey, 'discipline_auto_check_enabled'));
    const skipped = expectOk(await api(token, 'POST', '/api/v1/buy-plans/detect', { tradeDate }), '关闭开关检测');
    assert.equal(skipped.skipped, true, '开关关闭后检测应跳过');
    check('U9：discipline_auto_check_enabled=0 → 检测跳过');

    console.log(`\n全部通过：${passed} 组用例，0 失败`);
  } finally {
    // 恢复全局开关，再按测试用户清理（绝不影响真实数据）
    await db.update(sysConfigs).set({ configValue: '1' })
      .where(eq(sysConfigs.configKey, 'discipline_auto_check_enabled'));
    await db.delete(disciplineViolations).where(eq(disciplineViolations.userId, userId));
    await db.delete(stockBaselines).where(eq(stockBaselines.userId, userId));
    await db.delete(buyPlans).where(eq(buyPlans.userId, userId));
    await db.delete(intradayTFills).where(eq(intradayTFills.userId, userId));
    await db.delete(intradayTRecords).where(eq(intradayTRecords.userId, userId));
    await db.delete(operationRecords).where(eq(operationRecords.userId, userId));
    await db.delete(stockPool).where(eq(stockPool.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }
}

// rateLimiter 中间件内部的 setInterval 会挂住事件循环，脚本结束必须显式退出
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('买入计划 P0 接口验证失败：', err?.message || err);
    process.exit(1);
  });
