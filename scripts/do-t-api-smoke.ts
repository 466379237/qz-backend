/**
 * QA-02 日内做T P0 接口级验证脚本（可重复运行，断言失败即非零退出）
 *
 * 做法：直接 import Hono app（src/app.ts）并用 app.request 走真实路由 + JWT 中间件 +
 * 控制器 + 服务 + MySQL，不额外起端口；测试用户/持仓/记录在 finally 中全部清理。
 *
 * 覆盖：
 *   1) 两方向创建成功（反T / 正T 的 不亏价、目标价）
 *   2) 参数校验失败、非交易日拒绝
 *   3) 幂等重复提交（同一 payload 返回 duplicated 且不新增记录）
 *   4) 部分成交 → PARTIC，全部成交 → FILLED 及净收益/摊薄
 *   5) 超量回补被拒（且不新增明细）
 *   6) 批量条件单整批回滚（含不存在 id）
 *   7) 越权访问（他人记录 → 1005）
 *   8) 列表分页/瘦投影、统计数值、软删后不可见
 *
 * 运行：npm run test:dot:api
 */
import { strict as assert } from 'node:assert';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import { users, stockPool, intradayTRecords, intradayTFills, intradayTConditionLogs } from '../src/db/schema.js';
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

/** 断言成功响应（code=0） */
function expectOk(result: { json: any }, label: string): any {
  assert.equal(result.json?.code, 0, `${label}：期望 code=0，实际 ${result.json?.code} / ${result.json?.message}`);
  return result.json.data;
}

/** 断言业务失败响应（code 与 message 片段） */
function expectFail(result: { json: any }, code: number, messageHint: string, label: string): any {
  assert.equal(result.json?.code, code, `${label}：期望 code=${code}，实际 ${result.json?.code}`);
  assert.ok(
    String(result.json?.message ?? '').includes(messageHint),
    `${label}：错误文案应包含「${messageHint}」，实际「${result.json?.message}」`,
  );
  return result.json.data;
}

/** 日期 key 加减天数（用于跨日边界断言，避免引入额外日期库） */
function shiftDay(key: string, days: number): string {
  const d = new Date(`${key}T00:00:00`);
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function main() {
  await initDatabase();
  const db = getDb();

  // ---- 测试数据准备（独立测试用户 + 目标持仓 + 4 只陪衬持仓，用于仓位上限校验）----
  const username = `qa_dot_${Date.now()}`;
  const insertedUser = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA做T',
    role: 'ADMIN',
  }).$returningId();
  const userId = insertedUser[0]?.id as number;
  assert.ok(userId > 0);

  const TARGET_CODE = '600000';
  const holdings = [
    { code: TARGET_CODE, name: '测试做T股', qty: 3000, cost: '10.500', latest: '10.000' },
    { code: '600001', name: '陪衬股1', qty: 5000, cost: '10.000', latest: '10.000' },
    { code: '600002', name: '陪衬股2', qty: 5000, cost: '10.000', latest: '10.000' },
    { code: '600003', name: '陪衬股3', qty: 5000, cost: '10.000', latest: '10.000' },
    { code: '600004', name: '陪衬股4', qty: 5000, cost: '10.000', latest: '10.000' },
  ];
  await db.insert(stockPool).values(holdings.map((item) => ({
    uuid: generateUuid(),
    userId,
    stockCode: item.code,
    stockName: item.name,
    securityType: 'STOCK',
    quantity: item.qty,
    costPrice: item.cost,
    latestPrice: item.latest,
  })));

  const token = jwt.sign({ userId, username, role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });
  // 伪造的「他人」token：JWT 合法但用户不存在/不拥有记录，用于越权校验
  const otherToken = jwt.sign({ userId: 987654321, username: 'qa_other', role: 'ADMIN' }, CONFIG.jwtSecret, {
    expiresIn: '1h',
  });

  const tradeDate = latestTradingDay();
  // 首腿只登记日期：故意用收盘后时刻，验证时段硬门禁已移除，时间被归一到 00:00:00
  const openTime = `${tradeDate} 16:40:00`;
  const baseBody = {
    stockCode: TARGET_CODE,
    stockName: '测试做T股',
    openPrice: 10,
    openQty: 1000,
    openTime,
    targetMode: 'RATE',
    targetRate: 0.005,
  };

  try {
    // 1) 鉴权：无 token 必须 1003
    const noAuth = await api(null, 'GET', '/api/v1/do-t/records');
    assert.equal(noAuth.status, 401, '无 token 应返回 401');
    assert.equal(noAuth.json?.code, 1003, '无 token 错误码应为 1003');
    check('鉴权：无 token → 401 / 1003');

    // 2) 配置回显
    const settings = expectOk(await api(token, 'GET', '/api/v1/do-t/settings'), '读取配置');
    assert.equal(settings.items.length, 18, 'do_t 配置应为 18 项（10 项费率/阈值 + 监听 3 项 + P1 提醒/调度 5 项）');
    const commission = settings.items.find((item: any) => item.key === 'do_t_commission_rate');
    assert.equal(commission.value, '0.00025');
    assert.equal(commission.source, 'db');
    check('配置：18 项且佣金率为 0.00025、来源 db');

    // 3) 反T 创建成功
    const createdR1 = expectOk(await api(token, 'POST', '/api/v1/do-t/records', {
      ...baseBody,
      direction: 'SELL_FIRST',
    }), '反T 创建');
    const r1 = createdR1.record;
    assert.equal(createdR1.duplicated, false);
    assert.equal(r1.direction, 'SELL_FIRST');
    assert.equal(r1.openSide, 'SELL');
    assert.equal(r1.status, 'OPEN');
    assert.equal(r1.openFee.commission, 5);
    assert.equal(r1.openFee.total, 10.1);
    assert.equal(r1.openTime, `${tradeDate} 00:00:00`, '首腿时间应只保留日期，时间部分归零');
    assert.equal(r1.breakevenClosePrice, 9.98, '反T 不亏回买价应为 9.98');
    assert.equal(r1.targetClosePrice, 9.93, '反T 目标回买价应为 9.93');
    assert.equal(createdR1.fills.length, 1, '创建时应写入 1 条 OPEN 明细');
    check('反T 创建：不亏 9.98 / 目标 9.93，OPEN+1 笔明细');

    // 4) 幂等重复提交
    const duplicated = expectOk(await api(token, 'POST', '/api/v1/do-t/records', {
      ...baseBody,
      direction: 'SELL_FIRST',
    }), '重复提交');
    assert.equal(duplicated.duplicated, true, '同 payload 应返回 duplicated=true');
    assert.equal(duplicated.record.id, r1.id, '应命中同一条记录');
    const recordsAfterDup = await db
      .select({ id: intradayTRecords.id })
      .from(intradayTRecords)
      .where(eq(intradayTRecords.userId, userId));
    assert.equal(recordsAfterDup.length, 1, '重复提交不应新增记录');
    check('幂等：同 payload → duplicated=true，库内仍 1 条');

    // 5) 参数校验失败（数量非 100 整数倍）
    const badQty = await api(token, 'POST', '/api/v1/do-t/records', {
      ...baseBody, direction: 'SELL_FIRST', openQty: 150,
    });
    expectFail(badQty, 1001, '100 的整数倍', '数量校验');
    check('参数校验：150 股 → 1001「100 的整数倍」');

    // 6) 非交易日拒绝
    const badDate = await api(token, 'POST', '/api/v1/do-t/records', {
      ...baseBody, direction: 'SELL_FIRST', openTime: '2026-01-03 10:00:00',
    });
    expectFail(badDate, 2001, '不是交易日', '非交易日');
    check('非交易日：2026-01-03 → 2001');

    // 7) 反T 部分回买 500 @9.90
    const partial = expectOk(await api(token, 'POST', `/api/v1/do-t/records/${r1.id}/fills`, {
      price: 9.9, qty: 500,
    }), '部分回买');
    assert.equal(partial.record.status, 'PARTIAL');
    assert.equal(partial.record.closeQty, 500);
    assert.equal(partial.record.remainingQty, 500);
    // 已匹配 500 股：卖出净额 9989.90×0.5 = 4994.95；回买支出 4950+5.05 = 4955.05 → 39.90
    assert.equal(partial.record.realizedProfit, 39.9, '部分成交应只按已匹配数量计收益');
    check('反T 部分回买：PARTIAL，closeQty 500，已实现 39.90');

    // 8) 反T 全部回买 → FILLED
    const filled = expectOk(await api(token, 'POST', `/api/v1/do-t/records/${r1.id}/fills`, {
      price: 9.9, qty: 500,
    }), '全部回买');
    assert.equal(filled.record.status, 'FILLED');
    assert.equal(filled.record.closeQty, 1000);
    assert.equal(filled.fills.length, 3, 'OPEN + 2 笔 CLOSE');
    // 分两笔回买：每笔 500 股都各收一次最低佣金 5 元（合计 10.10），
    // 比一次性回买 1000 股（5.00 + 过户 0.10）多 5 元，因此净收益 79.80 而非 84.80。
    assert.equal(filled.record.closeFee, 10.1, '两笔最低佣金各 5 元 → 合计 10.10');
    assert.equal(filled.record.realizedProfit, 79.8, '分两笔回买净收益应为 79.80');
    assert.equal(filled.record.costDilution, 0.0266, '摊薄应为 0.0266');
    check('反T 全部回买：FILLED，净收益 79.80（两笔最低佣金），摊薄 0.0266');
    console.log('  ├ 反T 链路关键响应:', JSON.stringify({
      id: r1.id,
      direction: filled.record.direction,
      openSide: filled.record.openSide,
      openPrice: filled.record.openPrice,
      openQty: filled.record.openQty,
      breakevenClosePrice: filled.record.breakevenClosePrice,
      targetClosePrice: filled.record.targetClosePrice,
      status: filled.record.status,
      closeQty: filled.record.closeQty,
      closeFee: filled.record.closeFee,
      realizedProfit: filled.record.realizedProfit,
      costDilution: filled.record.costDilution,
      fillLegs: filled.fills.map((f: any) => `${f.leg}/${f.side}/${f.price}/${f.qty}`),
    }));

    // 9) 第二条反T（10.10 / 10:05）用于超量、编辑、批量、统计
    const createdR2 = expectOk(await api(token, 'POST', '/api/v1/do-t/records', {
      ...baseBody, direction: 'SELL_FIRST', openPrice: 10.1, openTime: `${tradeDate} 10:05:00`,
    }), '反T2 创建');
    const r2 = createdR2.record;
    assert.equal(r2.breakevenClosePrice, 10.08, '10.10 卖出不亏回买应为 10.08');
    assert.equal(r2.targetClosePrice, 10.03);

    // 10) 超量回买被拒
    const overFill = await api(token, 'POST', `/api/v1/do-t/records/${r2.id}/fills`, { price: 9.9, qty: 1100 });
    expectFail(overFill, 2001, '不能超过首腿数量', '超量回买');
    const r2Detail = expectOk(await api(token, 'GET', `/api/v1/do-t/records/${r2.id}`), '查询 R2');
    assert.equal(r2Detail.fills.length, 1, '超量被拒后不应新增明细');
    assert.equal(r2Detail.record.closeQty, 0);
    check('超量回买：2001 且明细未增加');

    // 11) 编辑首腿重算不亏价
    const edited = expectOk(await api(token, 'PUT', `/api/v1/do-t/records/${r2.id}`, {
      ...baseBody, direction: 'SELL_FIRST', openPrice: 10.2, openTime: `${tradeDate} 10:05:00`,
    }), '编辑首腿');
    assert.equal(edited.record.breakevenClosePrice, 10.18, '10.20 卖出不亏回买应为 10.18');
    check('编辑首腿：重算不亏价 10.18');

    // 12) 正T 创建
    const createdR3 = expectOk(await api(token, 'POST', '/api/v1/do-t/records', {
      ...baseBody, direction: 'BUY_FIRST', availableCash: 50000,
    }), '正T 创建');
    const r3 = createdR3.record;
    assert.equal(r3.direction, 'BUY_FIRST');
    assert.equal(r3.openSide, 'BUY');
    assert.equal(r3.openFee.stamp, 0, '买入侧无印花税');
    assert.equal(r3.breakevenClosePrice, 10.02, '正T 不亏回卖价应为 10.02');
    assert.equal(r3.targetClosePrice, 10.07, '正T 目标回卖价应为 10.07');
    check('正T 创建：不亏 10.02 / 目标 10.07，买入无印花税');

    // 13) 正T 回卖 → FILLED
    const r3Filled = expectOk(await api(token, 'POST', `/api/v1/do-t/records/${r3.id}/fills`, {
      price: 10.02, qty: 1000,
    }), '正T 回卖');
    assert.equal(r3Filled.record.status, 'FILLED');
    assert.equal(r3Filled.record.realizedProfit, 4.79, '正T 净收益应为 4.79');
    assert.equal(r3Filled.record.costDilution, 0.0016, '摊薄应为 0.0016');
    check('正T 回卖：FILLED，净收益 4.79，摊薄 0.0016');
    console.log('  ├ 正T 链路关键响应:', JSON.stringify({
      id: r3.id,
      direction: r3Filled.record.direction,
      openSide: r3Filled.record.openSide,
      openPrice: r3Filled.record.openPrice,
      openQty: r3Filled.record.openQty,
      availableCashAtOpen: r3Filled.record.availableCashAtOpen,
      breakevenClosePrice: r3Filled.record.breakevenClosePrice,
      targetClosePrice: r3Filled.record.targetClosePrice,
      status: r3Filled.record.status,
      closeQty: r3Filled.record.closeQty,
      closeFee: r3Filled.record.closeFee,
      realizedProfit: r3Filled.record.realizedProfit,
      costDilution: r3Filled.record.costDilution,
    }));

    // 14) 批量条件单标记（R1 + R2）
    const marked = expectOk(await api(token, 'PATCH', '/api/v1/do-t/records/condition-order', {
      ids: [r1.id, r2.id], status: 'PLACED', note: '已挂条件单',
    }), '批量标记条件单');
    assert.ok(marked.batchId, '批量操作应返回 batchId');
    assert.equal(marked.updatedIds.length, 2);
    const r1AfterMark = expectOk(await api(token, 'GET', `/api/v1/do-t/records/${r1.id}`), '查询 R1');
    assert.equal(r1AfterMark.record.conditionOrderStatus, 'PLACED');
    assert.equal(r1AfterMark.conditionLogs.length, 1, '应写入 1 条条件单流水');
    assert.equal(r1AfterMark.conditionLogs[0].batchId, marked.batchId);
    check('批量条件单：2 条 PLACED，统一 batchId，写 1 条流水/条');

    // 15) 批量含不存在 id → 整批回滚
    const batchFail = await api(token, 'PATCH', '/api/v1/do-t/records/condition-order', {
      ids: [r2.id, 999999999], status: 'CANCELLED',
    });
    const failData = expectFail(batchFail, 1005, '整批已回滚', '批量回滚');
    assert.deepEqual(failData.missingIds, [999999999]);
    const r2AfterFail = expectOk(await api(token, 'GET', `/api/v1/do-t/records/${r2.id}`), '查询 R2');
    assert.equal(r2AfterFail.record.conditionOrderStatus, 'PLACED', '失败的批量不得改动任何记录');
    assert.equal(r2AfterFail.conditionLogs.length, 1, '失败的批量不得写流水');
    check('批量回滚：含不存在 id → 1005，状态与流水均未变');

    // 16) 越权访问
    const forbidden = await api(otherToken, 'GET', `/api/v1/do-t/records/${r1.id}`);
    expectFail(forbidden, 1005, '不存在', '越权访问');
    check('越权：他人 token 访问 → 1005');

    // 17) 列表分页 + 瘦投影
    const page1 = expectOk(await api(token, 'GET', '/api/v1/do-t/records?page=1&pageSize=2'), '列表分页');
    assert.equal(page1.total, 3, '应有 3 条记录');
    assert.equal(page1.list.length, 2, 'pageSize=2 应返回 2 条');
    assert.equal(page1.page, 1);
    assert.equal(page1.pageSize, 2);
    for (const item of page1.list) {
      assert.ok(!('aiResult' in item), '列表不得返回 AI 原文');
      assert.ok(!('ruleSnapshot' in item), '列表不得返回规则快照');
      assert.ok(item.breakevenClosePrice > 0);
    }
    const placedList = expectOk(
      await api(token, 'GET', '/api/v1/do-t/records?conditionOrderStatus=PLACED'),
      '按条件单筛选',
    );
    assert.equal(placedList.total, 2, '已挂条件单应为 2 条');
    check('列表：分页 total=3、无大字段、条件单筛选 2 条');

    // 18) 统计
    const stats = expectOk(await api(token, 'GET', '/api/v1/do-t/stats'), '统计');
    assert.equal(stats.pendingBuy, 1, '待回买 1（R2 仍 OPEN）');
    assert.equal(stats.pendingSell, 0);
    assert.equal(stats.closed, 2, '已平 2（R1 反T + R3 正T）');
    assert.equal(stats.noConditionOrder, 0, '活跃记录均已挂条件单');
    assert.equal(stats.netProfit, 84.59, '区间净收益 79.80 + 4.79');
    check('统计：待回买 1 / 已平 2 / 净收益 84.59');

    // 19) 软删后不可见
    expectOk(await api(token, 'DELETE', `/api/v1/do-t/records/${r2.id}`), '删除 R2');
    const deletedDetail = await api(token, 'GET', `/api/v1/do-t/records/${r2.id}`);
    expectFail(deletedDetail, 1005, '不存在', '删除后详情');
    const afterDelete = expectOk(await api(token, 'GET', '/api/v1/do-t/records'), '删除后列表');
    assert.equal(afterDelete.total, 2, '软删后列表应只剩 2 条');
    check('软删：详情 1005，列表 total=2');

    // 20) 当天区间筛选（dateFrom=dateTo=当天）必须命中当日记录
    //     回归点：曾用当日 12:00 做下界，DATE 列被提升为 00:00 后恒不匹配，单日筛选恒为 0。
    const dayList = expectOk(
      await api(token, 'GET', `/api/v1/do-t/records?dateFrom=${tradeDate}&dateTo=${tradeDate}&pageSize=100`),
      '当天区间筛选',
    );
    assert.equal(dayList.total, 2, `dateFrom=dateTo=${tradeDate} 应命中当日 2 条（R1/R3），实际 ${dayList.total}`);
    const dayIds = dayList.list.map((item: any) => item.id);
    assert.ok(dayIds.includes(r1.id) && dayIds.includes(r3.id), '当天列表应包含 R1 与 R3');
    const dayStats = expectOk(
      await api(token, 'GET', `/api/v1/do-t/stats?dateFrom=${tradeDate}&dateTo=${tradeDate}`),
      '当天统计',
    );
    assert.equal(dayStats.closed, 2, '当天统计已平应为 2');
    assert.equal(dayStats.netProfit, 84.59, '当天统计区间净收益应为 84.59');
    check(`当天区间：列表 2 条（含 R1/R3），统计已平 2 / 净收益 84.59`);

    // 21) 跨日边界：昨天、明天不得误命中
    const yesterday = shiftDay(tradeDate, -1);
    const tomorrow = shiftDay(tradeDate, 1);
    const yList = expectOk(
      await api(token, 'GET', `/api/v1/do-t/records?dateFrom=${yesterday}&dateTo=${yesterday}`),
      '昨天筛选',
    );
    assert.equal(yList.total, 0, `昨天（${yesterday}）不应命中任何记录，实际 ${yList.total}`);
    const tList = expectOk(
      await api(token, 'GET', `/api/v1/do-t/records?dateFrom=${tomorrow}&dateTo=${tomorrow}`),
      '明天筛选',
    );
    assert.equal(tList.total, 0, `明天（${tomorrow}）不应命中任何记录，实际 ${tList.total}`);
    const spanList = expectOk(
      await api(token, 'GET', `/api/v1/do-t/records?dateFrom=${yesterday}&dateTo=${tradeDate}`),
      '跨日区间筛选',
    );
    assert.equal(spanList.total, 2, '昨天~当天区间应只含当天 2 条（dateTo 含当天）');
    check(`跨日边界：昨天 ${yesterday}=0、明天 ${tomorrow}=0、昨天~当天=2`);

    // 22) T+1 可卖校验：当日已卖数量必须真正累计（DATE 比较修复前恒为 0，校验形同虚设）
    const SMALL_CODE = '600005';
    await db.insert(stockPool).values({
      uuid: generateUuid(),
      userId,
      stockCode: SMALL_CODE,
      stockName: '轻仓测试股',
      securityType: 'STOCK',
      quantity: 1000,
      costPrice: '10.500',
      latestPrice: '10.000',
    });
    const overSell = await api(token, 'POST', '/api/v1/do-t/records', {
      stockCode: SMALL_CODE,
      stockName: '轻仓测试股',
      openPrice: 10,
      openQty: 1200,
      openTime: `${tradeDate} 10:10:00`,
      direction: 'SELL_FIRST',
      targetMode: 'RATE',
      targetRate: 0.005,
    });
    expectFail(overSell, 2001, '可卖底仓不足', '底仓 1000 卖 1200');
    assert.ok(
      String(overSell.json?.message ?? '').includes('今日已卖 0'),
      `首次超卖应显示今日已卖 0，实际「${overSell.json?.message}」`,
    );

    const sell500 = expectOk(await api(token, 'POST', '/api/v1/do-t/records', {
      stockCode: SMALL_CODE,
      stockName: '轻仓测试股',
      openPrice: 10,
      openQty: 500,
      openTime: `${tradeDate} 10:12:00`,
      direction: 'SELL_FIRST',
      targetMode: 'RATE',
      targetRate: 0.005,
    }), '底仓卖出 500');

    const afterSell = await api(token, 'POST', '/api/v1/do-t/records', {
      stockCode: SMALL_CODE,
      stockName: '轻仓测试股',
      openPrice: 10,
      openQty: 600,
      openTime: `${tradeDate} 10:14:00`,
      direction: 'SELL_FIRST',
      targetMode: 'RATE',
      targetRate: 0.005,
    });
    expectFail(afterSell, 2001, '今日已卖 500', '当日累计后再超卖');
    const smallList = expectOk(
      await api(token, 'GET', `/api/v1/do-t/records?stockCode=${SMALL_CODE}`),
      '轻仓股列表',
    );
    assert.equal(smallList.total, 1, '两次被拒的提交不得落库，轻仓股应只剩 1 条');
    assert.equal(sell500.record.openQty, 500);
    check('T+1 可卖校验：1000 股底仓卖 1200 → 2001（今日已卖 0）；卖 500 后卖 600 → 2001（今日已卖 500），库内 1 条');

    console.log(`\n全部通过：${passed} 组用例，0 失败`);
  } finally {
    // 清理测试数据（按测试用户隔离，绝不影响真实数据）
    await db.delete(intradayTConditionLogs).where(eq(intradayTConditionLogs.userId, userId));
    await db.delete(intradayTFills).where(eq(intradayTFills.userId, userId));
    await db.delete(intradayTRecords).where(eq(intradayTRecords.userId, userId));
    await db.delete(stockPool).where(eq(stockPool.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }
}

// 注意：rateLimiter 中间件内部有 setInterval 清理定时器，会把事件循环一直挂住；
// 脚本跑完必须显式退出，否则命令行不会返回（不是用例失败）。
main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('QA-02 接口验证失败：', err?.message || err);
      process.exit(1);
    });
