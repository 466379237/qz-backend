/**
 * 统一列表（/do-t/entries）验证脚本（可重复运行，断言失败即非零退出）
 *
 * 做法：直接 import Hono app 用 app.request 走真实路由 + JWT + MySQL，不额外起端口；
 * 测试数据用直接落库（可控日期/状态），finally 全量清理。
 *
 * 覆盖：
 *   1) 两类混合分页（总数正确、跨页无重复）
 *   2) entryType / 统一状态映射（含类型与状态不兼容的 1001）
 *   3) 排序（updatedAt 默认倒序、stockCode 升序）
 *   4) 日期区间口径（RECORD=trade_date，WATCH=monitor_start_at）
 *   5) 条件单筛选只作用于 RECORD；stockCode / keyword
 *   6) 统计条：两类计数、净收益、recordTotal/watchTotal
 *   7) 惰性过期回写、inHolding / hasTodayRecord、越权隔离
 *
 * 运行：npm run test:dot:entries
 */
import { strict as assert } from 'node:assert';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import {
  users, stockPool, intradayTRecords, doTWatchStocks,
  intradayTFills, intradayTConditionLogs,
} from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { distancePct } from '../src/services/doTEntryGroup.js';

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

function expectFail(result: { json: any }, code: number, messageHint: string, label: string): any {
  assert.equal(result.json?.code, code, `${label}：期望 code=${code}，实际 ${result.json?.code}`);
  assert.ok(
    String(result.json?.message ?? '').includes(messageHint),
    `${label}：错误文案应包含「${messageHint}」，实际「${result.json?.message}」`,
  );
  return result.json.data;
}

function day(value: string, time: string): Date {
  return new Date(`${value}T${time}`);
}

async function main() {
  await initDatabase();
  const db = getDb();

  const username = `qa_dot_entries_${Date.now()}`;
  const insertedUser = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA统一列表',
    role: 'ADMIN',
  }).$returningId();
  const userId = insertedUser[0]?.id as number;
  assert.ok(userId > 0);

  await db.insert(stockPool).values([
    { uuid: generateUuid(), userId, stockCode: '600000', stockName: '测试做T股', securityType: 'STOCK', quantity: 1000, costPrice: '10.500', latestPrice: '10.000' },
    { uuid: generateUuid(), userId, stockCode: '600001', stockName: '测试另一股', securityType: 'STOCK', quantity: 500, costPrice: '20.000', latestPrice: '20.500' },
    { uuid: generateUuid(), userId, stockCode: '600002', stockName: '测试监听股', securityType: 'STOCK', quantity: 0, costPrice: '30.000', latestPrice: '30.000' },
  ]);

  const now = new Date();
  const recordBase = {
    userId,
    securityType: 'STOCK',
    openQty: 1000,
    openAmount: '10000.00',
    breakevenClosePrice: '9.980',
    targetClosePrice: '9.930',
    note: null,
  };
  // 5 条做T 记录：待回买 / 待回卖 / 已完成 / 已结束 / 已过期
  const recordRows = await db.insert(intradayTRecords).values([
    {
      ...recordBase, uuid: generateUuid(), stockCode: '600000', stockName: '测试做T股',
      tradeDate: day('2026-10-28', '00:00'), direction: 'SELL_FIRST', openSide: 'SELL',
      openPrice: '10.000', openTime: day('2026-10-28', '10:05'), status: 'OPEN',
      conditionOrderStatus: 'NONE', createdAt: day('2026-10-28', '10:05'), updatedAt: day('2026-10-28', '10:05'),
    },
    {
      ...recordBase, uuid: generateUuid(), stockCode: '600001', stockName: '测试另一股',
      tradeDate: day('2026-10-29', '00:00'), direction: 'BUY_FIRST', openSide: 'BUY',
      openPrice: '20.000', openTime: day('2026-10-29', '11:00'), status: 'PARTIAL',
      conditionOrderStatus: 'PLACED', createdAt: day('2026-10-29', '11:00'), updatedAt: day('2026-10-29', '11:00'),
    },
    {
      ...recordBase, uuid: generateUuid(), stockCode: '600000', stockName: '测试做T股',
      tradeDate: day('2026-10-29', '00:00'), direction: 'SELL_FIRST', openSide: 'SELL',
      openPrice: '10.100', openTime: day('2026-10-29', '09:45'), status: 'FILLED',
      conditionOrderStatus: 'PLACED', realizedProfit: '12.34',
      createdAt: day('2026-10-29', '09:45'), updatedAt: day('2026-10-30', '14:00'),
    },
    {
      ...recordBase, uuid: generateUuid(), stockCode: '600000', stockName: '测试做T股',
      tradeDate: day('2026-10-30', '00:00'), direction: 'SELL_FIRST', openSide: 'SELL',
      openPrice: '10.200', openTime: day('2026-10-30', '09:35'), status: 'ABANDONED',
      conditionOrderStatus: 'NONE', createdAt: day('2026-10-30', '09:35'), updatedAt: day('2026-10-30', '09:30'),
    },
    {
      ...recordBase, uuid: generateUuid(), stockCode: '600001', stockName: '测试另一股',
      tradeDate: day('2026-10-27', '00:00'), direction: 'BUY_FIRST', openSide: 'BUY',
      openPrice: '19.800', openTime: day('2026-10-27', '09:20'), status: 'EXPIRED',
      conditionOrderStatus: 'NONE', createdAt: day('2026-10-27', '09:20'), updatedAt: day('2026-10-27', '09:00'),
    },
  ]).$returningId();

  // 3 条监听：监控中 / 到期但状态未回写 / 已标记过期
  const watchRows = await db.insert(doTWatchStocks).values([
    {
      userId, stockCode: '600002', stockName: '测试监听股', monitorDuration: 'WEEK',
      monitorStartAt: day('2026-10-29', '09:00'), monitorEndAt: new Date(now.getTime() + 7 * 86400000),
      monitorStatus: 'ACTIVE', createdAt: day('2026-10-29', '09:00'), updatedAt: day('2026-10-29', '09:00'),
    },
    {
      userId, stockCode: '600000', stockName: '测试做T股', monitorDuration: 'DAY',
      monitorStartAt: day('2026-10-30', '09:00'), monitorEndAt: new Date(now.getTime() - 3600000),
      monitorStatus: 'ACTIVE', createdAt: day('2026-10-30', '09:00'), updatedAt: day('2026-10-30', '09:00'),
    },
    {
      userId, stockCode: '600001', stockName: '测试另一股', monitorDuration: 'WEEK',
      monitorStartAt: day('2026-10-25', '10:00'), monitorEndAt: day('2026-10-30', '15:00'),
      monitorStatus: 'EXPIRED', createdAt: day('2026-10-25', '10:00'), updatedAt: day('2026-10-25', '10:00'),
    },
  ]).$returningId();
  const watchId2 = watchRows[1]?.id as number;

  const token = jwt.sign({ userId, username, role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });
  const otherToken = jwt.sign({ userId: 987654321, username: 'qa_other', role: 'ADMIN' }, CONFIG.jwtSecret, {
    expiresIn: '1h',
  });

  try {
    // 1) 鉴权
    const noAuth = await api(null, 'GET', '/api/v1/do-t/entries');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json?.code, 1003);
    check('鉴权：无 token → 401 / 1003');

    // 2) 默认列表：做T 记录逐笔一行（不再按股票聚合）+ 监听行，总数 8（5 条记录 + 3 条监听）
    const all = expectOk(await api(token, 'GET', '/api/v1/do-t/entries'), '默认列表');
    assert.equal(all.total, 7, '总数应为 5 条做T记录 + 2 条监听（600002 无未完成做T记录，监听行归关注股票页）');
    assert.equal(all.list.length, 7, '默认每页 20 条应一次返回全部行');
    const keys = all.list.map((item: any) => `${item.entryType}:${item.id}`);
    assert.equal(new Set(keys).size, keys.length, '两类归并后不应出现重复行');
    assert.ok(all.list.some((item: any) => item.entryType === 'RECORD'), '应包含做T 记录');
    assert.ok(all.list.some((item: any) => item.entryType === 'WATCH'), '应包含监听股票');
    assert.ok(
      all.list.filter((item: any) => item.entryType === 'RECORD').every((item: any) => item.isGroup === false),
      '做T 记录不再聚合成父行',
    );
    check(`默认列表：total=7、逐笔一行且无重复（首行 ${all.list[0].stockName} / ${all.list[0].statusLabel}）`);

    // 3) entryType 过滤
    const onlyRecords = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=RECORD'), '仅记录');
    assert.equal(onlyRecords.total, 5, '5 条记录逐笔返回，不做聚合');
    assert.ok(onlyRecords.list.every((item: any) => item.entryType === 'RECORD'));
    const onlyWatch = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=WATCH'), '仅监听');
    // 监听行归属拆分：600002 没有未完成做T记录 → 不在本页
    assert.equal(onlyWatch.total, 2);
    assert.ok(!onlyWatch.list.some((item: any) => item.stockCode === '600002'), '无未完成做T的监听行应归关注股票页');
    assert.ok(onlyWatch.list.every((item: any) => item.entryType === 'WATCH'));
    check('entryType：RECORD=5（逐笔）/ WATCH=2（600002 已归关注股票页）');

    // 4) 统一状态映射
    const pendingBuy = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=PENDING_BUY'), '待回买');
    assert.equal(pendingBuy.total, 1, 'OPEN + 反T → 待回买');
    assert.equal(pendingBuy.list[0].direction, 'SELL_FIRST');
    assert.equal(pendingBuy.list[0].statusLabel, '待回买');
    assert.equal(pendingBuy.list[0].isGroup, false, '逐笔一行，没有父行');
    assert.equal(pendingBuy.list[0].childCount, 1);
    const pendingSell = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=PENDING_SELL'), '待回卖');
    assert.equal(pendingSell.total, 1, 'PARTIAL + 正T → 待回卖');
    assert.equal(pendingSell.list[0].direction, 'BUY_FIRST');
    assert.equal(pendingSell.list[0].statusLabel, '待回卖');
    assert.equal(expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=FILLED'), '已完成').total, 1);
    assert.equal(expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=ABANDONED'), '已结束').total, 1);
    const monitoring = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=MONITORING'), '监控中');
    assert.equal(monitoring.total, 0, '唯一的监控中监听属于 600002，已归关注股票页');
    const expired = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=EXPIRED'), '已过期');
    assert.equal(expired.total, 3, '记录 EXPIRED 1 条 + 监听过期 2 条');
    check('状态映射：待回买/待回卖/已完成/已结束=1，监控中=0（600002 拆分），已过期=3');

    // 5) 类型与状态不兼容 → 1001
    expectFail(await api(token, 'GET', '/api/v1/do-t/entries?entryType=RECORD&status=MONITORING'),
      1001, '不支持状态', 'RECORD+监控中');
    expectFail(await api(token, 'GET', '/api/v1/do-t/entries?entryType=WATCH&status=PENDING_BUY'),
      1001, '不支持状态', 'WATCH+待回买');
    check('类型/状态不兼容：RECORD+MONITORING / WATCH+PENDING_BUY → 1001');

    // 6) 条件单筛选只作用于 RECORD
    const placed = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?conditionOrderStatus=PLACED'), '条件单已挂');
    assert.equal(placed.total, 2, '两条 PLACED 记录');
    assert.ok(placed.list.every((item: any) => item.entryType === 'RECORD'));
    assert.equal(
      expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=WATCH&conditionOrderStatus=PLACED'), '监听+条件单').total,
      0,
      '条件单筛选不应命中监听行',
    );
    check('条件单筛选：PLACED=2（仅记录），WATCH 组合=0');

    // 7) 日期区间：RECORD=trade_date，WATCH=monitor_start_at
    const singleDay = expectOk(await api(
      token, 'GET', '/api/v1/do-t/entries?dateFrom=2026-10-29&dateTo=2026-10-29',
    ), '单日区间');
    assert.equal(singleDay.total, 2, '10-29 的 2 条记录（当天开始的监听属于 600002，已拆分）');
    assert.equal(singleDay.list.filter((item: any) => item.entryType === 'WATCH').length, 0);
    const watchOnStart = expectOk(await api(
      token, 'GET', '/api/v1/do-t/entries?entryType=WATCH&dateFrom=2026-10-29&dateTo=2026-10-29',
    ), '监听取 start_at');
    assert.equal(watchOnStart.total, 0, 'WATCH 日期按 monitor_start_at 过滤，且 600002 已拆分');
    check('日期口径：10-29 合计 2；WATCH 0（600002 已拆分）');

    // 8) stockCode / keyword
    const byCode = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?stockCode=600000'), '按代码');
    assert.equal(byCode.total, 4, '600000：3 条做T记录 + 1 条监听');
    assert.equal(byCode.list.filter((item: any) => item.entryType === 'RECORD').length, 3);
    const byKeyword = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?keyword=600002'), '关键词');
    assert.equal(byKeyword.total, 0, '600002 无未完成做T记录，监听行不在本页');
    const byKeyword2 = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?keyword=测试另一股'), '关键词命中记录');
    assert.equal(byKeyword2.total, 3, '600001 的 2 条记录 + 1 条同名监听');
    check('代码/关键词：600000=4（3 记录 + 1 监听），keyword=600002 → 0，keyword=测试另一股 → 3');

    // 9) 排序：默认 updatedAt 倒序；stockCode 升序
    const firstTime = new Date(String(all.list[0].updatedAt).replace(' ', 'T')).getTime();
    const lastTime = new Date(String(all.list.at(-1).updatedAt).replace(' ', 'T')).getTime();
    assert.ok(firstTime >= lastTime, '默认应按最近活动时间倒序');
    const sortedByCode = expectOk(await api(
      token, 'GET', '/api/v1/do-t/entries?pageSize=100&sortField=stockCode&sortOrder=asc',
    ), '按代码升序');
    const codes = sortedByCode.list.map((item: any) => item.stockCode);
    for (let i = 1; i < codes.length; i++) {
      assert.ok(codes[i - 1] <= codes[i], `stockCode 升序被破坏：${codes[i - 1]} > ${codes[i]}`);
    }
    check(`排序：默认 updatedAt 倒序；stockCode 升序（${codes[0]} → ${codes.at(-1)}）`);

    // 10) 分页：逐行分页（pageSize=3 → 3/3/2，共 8 且跨页无重复）
    const page1 = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?page=1&pageSize=3'), '第1页');
    const page2 = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?page=2&pageSize=3'), '第2页');
    const page3 = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?page=3&pageSize=3'), '第3页');
    assert.equal(page1.total, 7);
    assert.equal(page1.list.length + page2.list.length + page3.list.length, 7);
    const pageKeys = [...page1.list, ...page2.list, ...page3.list].map((item: any) => `${item.entryType}:${item.id}`);
    assert.equal(new Set(pageKeys).size, 7, '跨页不应出现重复行');
    check('分页：逐行 pageSize=3 → 3/3/1，共 7 且跨页无重复');

    // 11) 惰性过期回写：状态仍为 ACTIVE 的过期行在查询后被置为 EXPIRED
    await api(token, 'GET', '/api/v1/do-t/entries?entryType=WATCH');
    const [watch2] = await db.select().from(doTWatchStocks).where(eq(doTWatchStocks.id, watchId2)).limit(1);
    assert.equal(watch2.monitorStatus, 'EXPIRED', '读到到期未回写的监听行应被置为 EXPIRED');
    check('惰性过期：WATCH 查询后 monitor_status 已回写 EXPIRED');

    // 12) inHolding / hasTodayRecord
    const watchOnly = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=WATCH'), '监听标记');
    assert.ok(
      watchOnly.list.every((item: any) => item.inHolding === true),
      '本页保留的监听股票都应有持仓（600002 持仓为 0，已拆分到关注股票页）',
    );
    const recordOnly = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=RECORD'), '记录标记');
    assert.ok(recordOnly.list.every((item: any) => item.hasTodayRecord === false), '历史记录不属于今日做T');
    check('inHolding/hasTodayRecord：保留监听均有持仓；历史记录 hasTodayRecord=false');

    // 13) 逐笔口径：同股多笔也各占一行（不再合成父行），聚合字段退化为单笔
    const sameStockRows = all.list.filter(
      (item: any) => item.entryType === 'RECORD' && item.stockCode === '600000',
    );
    assert.equal(sameStockRows.length, 3, '600000 的 3 笔记录应占 3 行');
    assert.ok(
      sameStockRows.every((row: any) => row.isGroup === false && row.childCount === 1 && row.children.length === 0),
      '每笔都是一行，没有父行/子行',
    );
    assert.ok(
      sameStockRows.every((row: any) => row.totalQty === row.openQty),
      '每行数量就是该笔自身数量，不再合计',
    );
    assert.deepEqual(
      sameStockRows.map((row: any) => row.id).sort((a: number, b: number) => a - b),
      [recordRows[0].id, recordRows[2].id, recordRows[3].id].sort((a: number, b: number) => a - b),
      '3 笔记录都应返回',
    );
    assert.equal(
      sameStockRows.find((row: any) => row.id === recordRows[0].id)?.statusLabel,
      '待回买',
      '单行状态就是该笔自己的状态',
    );
    const singleRow = expectOk(await api(
      token, 'GET', '/api/v1/do-t/entries?entryType=RECORD&dateFrom=2026-10-28&dateTo=2026-10-28',
    ), '单日单笔');
    assert.equal(singleRow.total, 1);
    assert.equal(singleRow.list[0].isGroup, false);
    assert.equal(singleRow.list[0].childCount, 1);
    assert.equal(singleRow.list[0].children.length, 0);
    assert.equal(singleRow.list[0].totalQty, 1000);
    const watchRow = all.list.find((item: any) => item.entryType === 'WATCH');
    assert.ok(watchRow && !watchRow.isGroup, '监听行不参与聚合');
    check('逐笔口径：同股 3 笔 = 3 行，无父行/children，状态与数量各归各行');

    // 13.1) 距最新价的点数差：纯函数口径（手算对照）+ 接口一致性
    //      反T 12.26×300（不亏 12.22 / 目标 12.15）：现价 12.30 → +0.65% / +1.23%
    assert.equal(distancePct(12.30, 12.22), 0.65, '距不亏价应为 +0.65%');
    assert.equal(distancePct(12.30, 12.15), 1.23, '距目标价应为 +1.23%');
    // 正T 10.00×1000（不亏 10.02）：现价 9.98 → -0.40%（前端文案「还需再涨 0.40%」）
    assert.equal(distancePct(9.98, 10.02), -0.4);
    assert.equal(distancePct(12.22, 12.22), 0, '正好在不亏价时距离为 0，不出现 -0');
    assert.equal(distancePct(12.3, null), null, '基准价缺失返回 null');
    // 接口：无现价（非交易时段 / stale）三组距离必须全为 null；有现价时逐笔按同一公式复算
    for (const row of recordOnly.list) {
      const children = row.isGroup ? row.children : [row];
      for (const child of children) {
        if (child.currentPrice == null) {
          assert.equal(child.distBreakevenPct, null, `子行 ${child.id} 无现价时距不亏应为 null`);
          assert.equal(child.distTargetPct, null, `子行 ${child.id} 无现价时距目标应为 null`);
          assert.equal(child.distOpenPct, null, `子行 ${child.id} 无现价时距首腿应为 null`);
        } else {
          assert.equal(child.distBreakevenPct, distancePct(child.currentPrice, child.breakevenClosePrice));
          assert.equal(child.distTargetPct, distancePct(child.currentPrice, child.targetClosePrice));
          assert.equal(child.distOpenPct, distancePct(child.currentPrice, child.openPrice));
        }
      }
    }
    // 逐笔行没有代表笔概念：行情快照与距离都直接来自本行
    assert.ok(
      recordOnly.list.every((row: any) => typeof row.quote?.stale === 'boolean'),
      '每行都应带行情快照的 stale 标记',
    );
    check('距离口径：12.30/12.22=0.65%、12.30/12.15=1.23%、9.98/10.02=-0.40%；无现价全 null；逐行独立计算');

    // 13) 统计条：两类计数 + 原有字段
    const stats = expectOk(await api(token, 'GET', '/api/v1/do-t/stats'), '统计');
    assert.equal(stats.pendingBuy, 1);
    assert.equal(stats.pendingSell, 1);
    assert.equal(stats.closed, 1);
    assert.equal(stats.abandoned, 1);
    assert.equal(stats.noConditionOrder, 1, '两条未平仓记录中仅 1 条未挂条件单');
    assert.equal(stats.netProfit, 12.34);
    assert.equal(stats.monitoring, 0, '监控中的监听属于 600002，已拆分');
    assert.equal(stats.expired, 3, '记录 EXPIRED 1 + 监听过期 2');
    assert.equal(stats.recordTotal, 5);
    assert.equal(stats.watchTotal, 2, '统计与列表同口径，600002 不计入');
    check(`统计：待回买1/待回卖1/已完成1/已结束1/未挂1/净收益12.34/监控0/过期3/记录5/监听2`);

    const statsByKeyword = expectOk(await api(token, 'GET', '/api/v1/do-t/stats?keyword=600002'), '关键词统计');
    assert.equal(statsByKeyword.recordTotal, 0);
    assert.equal(statsByKeyword.watchTotal, 0, '600002 的监听不计入本页统计');
    assert.equal(statsByKeyword.monitoring, 0);
    assert.equal(statsByKeyword.expired, 0);
    check('统计按关键词：600002 记录 0 / 监听 0');

    // 14) 越权隔离
    const otherList = expectOk(await api(otherToken, 'GET', '/api/v1/do-t/entries'), '越权列表');
    assert.equal(otherList.total, 0);
    const otherStats = expectOk(await api(otherToken, 'GET', '/api/v1/do-t/stats'), '越权统计');
    assert.equal(otherStats.recordTotal, 0);
    assert.equal(otherStats.watchTotal, 0);
    check('越权：他人统一列表/统计均为空');

    // 15) 非法参数
    expectFail(await api(token, 'GET', '/api/v1/do-t/entries?entryType=BAD'),
      1001, 'entryType', '非法 entryType');
    expectFail(await api(token, 'GET', '/api/v1/do-t/entries?status=BAD'),
      1001, 'status', '非法 status');
    expectFail(await api(token, 'GET', '/api/v1/do-t/entries?pageSize=200'),
      1001, 'pageSize', '非法 pageSize');
    check('非法参数：entryType/status/pageSize → 1001');

    // 16) 批量删除：混合两类成功；成交明细/条件单流水不物理删除
    //     先给待删的记录补一笔成交明细与一条条件单流水
    const r1Id = recordRows[0]?.id as number; // OPEN + 反T（待回买，允许删除）
    const r3Id = recordRows[2]?.id as number; // FILLED
    const r4Id = recordRows[3]?.id as number; // ABANDONED
    const w1Id = watchRows[0]?.id as number; // 监控中
    await db.insert(intradayTFills).values({
      uuid: generateUuid(), userId, tRecordId: r1Id, stockCode: '600000',
      leg: 'OPEN', side: 'SELL', price: '10.000', qty: 1000, amount: '10000.00',
      filledAt: day('2026-10-28', '10:05'), source: 'MANUAL',
    });
    await db.insert(intradayTConditionLogs).values({
      uuid: generateUuid(), userId, recordId: r1Id,
      fromStatus: 'NONE', toStatus: 'PLACED', note: '批量删除前置流水',
      operatedBy: userId, operatedAt: day('2026-10-28', '10:06'),
    });

    const mixedDelete = expectOk(await api(token, 'POST', '/api/v1/do-t/entries/batch-delete', {
      items: [
        { entryType: 'RECORD', id: r1Id },
        { entryType: 'WATCH', id: w1Id },
      ],
    }), '混合批量删除');
    assert.equal(mixedDelete.total, 2);
    assert.equal(mixedDelete.deleted.records, 1);
    assert.equal(mixedDelete.deleted.watches, 1);
    const afterMixed = expectOk(await api(token, 'GET', '/api/v1/do-t/entries'), '删除后列表');
    assert.equal(afterMixed.total, 5, '删除 1 笔 + 1 监听后：4 条记录 + 1 条监听（600000 已无未完成做T，其监听同步移出）');
    assert.ok(!afterMixed.list.some((item: any) => item.entryType === 'RECORD' && item.id === r1Id));
    assert.ok(!afterMixed.list.some((item: any) => item.entryType === 'WATCH' && item.id === w1Id));
    const [r1Row] = await db.select().from(intradayTRecords).where(eq(intradayTRecords.id, r1Id)).limit(1);
    const [w1Row] = await db.select().from(doTWatchStocks).where(eq(doTWatchStocks.id, w1Id)).limit(1);
    assert.ok(r1Row.deletedAt, '记录应被软删');
    assert.ok(w1Row.deletedAt, '监听应被软删');
    const fillsAfter = await db.select().from(intradayTFills).where(eq(intradayTFills.tRecordId, r1Id));
    const logsAfter = await db.select().from(intradayTConditionLogs).where(eq(intradayTConditionLogs.recordId, r1Id));
    assert.equal(fillsAfter.length, 1, '成交明细不应被物理删除');
    assert.equal(logsAfter.length, 1, '条件单流水不应被物理删除');
    check('批量删除：混合两类成功，软删生效，明细/流水保留');

    // 17) 含不存在 id → 整批回滚并返回 missingIds
    const rollbackResult = await api(token, 'POST', '/api/v1/do-t/entries/batch-delete', {
      items: [
        { entryType: 'RECORD', id: r3Id },
        { entryType: 'RECORD', id: 99999999 },
        { entryType: 'WATCH', id: watchId2 },
      ],
    });
    expectFail(rollbackResult, 1005, '回滚', '整批回滚');
    const missingIds = rollbackResult.json?.data?.missingIds ?? [];
    assert.ok(
      missingIds.some((item: any) => item.entryType === 'RECORD' && item.id === 99999999),
      'missingIds 应包含不存在的那条',
    );
    const [r3Row] = await db.select().from(intradayTRecords).where(eq(intradayTRecords.id, r3Id)).limit(1);
    const [w2Row] = await db.select().from(doTWatchStocks).where(eq(doTWatchStocks.id, watchId2)).limit(1);
    assert.equal(r3Row.deletedAt, null, '整批回滚后记录不应被删');
    assert.equal(w2Row.deletedAt, null, '整批回滚后监听不应被删');
    assert.equal(
      expectOk(await api(token, 'GET', '/api/v1/do-t/entries'), '回滚后列表').total,
      5,
      '回滚后总数不变',
    );
    check('批量删除回滚：含不存在 id → 1005 + missingIds，库内无变化');

    // 18) 上限 100 / 非法类型
    const tooManyItems = Array.from({ length: 101 }, (_, i) => ({ entryType: 'RECORD', id: i + 1 }));
    expectFail(await api(token, 'POST', '/api/v1/do-t/entries/batch-delete', { items: tooManyItems }),
      1001, '最多删除 100', '超上限');
    expectFail(await api(token, 'POST', '/api/v1/do-t/entries/batch-delete', {
      items: [{ entryType: 'BAD', id: 1 }],
    }), 1001, 'entryType', '非法类型');
    expectFail(await api(token, 'POST', '/api/v1/do-t/entries/batch-delete', { items: [] }),
      1001, '请选择', '空列表');
    check('批量删除参数：101 条 / 非法类型 / 空列表 → 1001');

    // 19) 越权：他人 token 整批拒绝
    expectFail(await api(otherToken, 'POST', '/api/v1/do-t/entries/batch-delete', {
      items: [{ entryType: 'RECORD', id: r3Id }],
    }), 1005, '不存在', '越权批量删除');
    check('越权批量删除：1005 且目标未删除');

    // 20) 成功删除后重复提交 → 1005
    const secondDelete = expectOk(await api(token, 'POST', '/api/v1/do-t/entries/batch-delete', {
      items: [
        { entryType: 'RECORD', id: r4Id },
        { entryType: 'WATCH', id: watchId2 },
      ],
    }), '再删一组');
    assert.equal(secondDelete.total, 2);
    expectFail(await api(token, 'POST', '/api/v1/do-t/entries/batch-delete', {
      items: [{ entryType: 'RECORD', id: r4Id }],
    }), 1005, '不存在', '重复删除');
    check('重复删除：第二次 → 1005');

    // 21) 删除后 total 与统计条同步变化
    const finalList = expectOk(await api(token, 'GET', '/api/v1/do-t/entries'), '最终列表');
    assert.equal(finalList.total, 4, '剩余：600000 的 R3 + 600001 的 R2/R5 + W3');
    assert.equal(finalList.list.filter((item: any) => item.entryType === 'RECORD' && item.stockCode === '600001').length, 2);
    assert.ok(
      finalList.list.filter((item: any) => item.entryType === 'RECORD').every((item: any) => item.isGroup === false),
      '逐笔一行，不存在父行',
    );
    const finalStats = expectOk(await api(token, 'GET', '/api/v1/do-t/stats'), '最终统计');
    assert.equal(finalStats.pendingBuy, 0, '待回买记录已被删除');
    assert.equal(finalStats.pendingSell, 1);
    assert.equal(finalStats.closed, 1);
    assert.equal(finalStats.abandoned, 0, '已结束记录已被删除');
    assert.equal(finalStats.monitoring, 0, '监控中监听已拆分/删除');
    assert.equal(finalStats.expired, 2, 'R5 + W3');
    assert.equal(finalStats.recordTotal, 3);
    assert.equal(finalStats.watchTotal, 1);
    check('删除后：列表 total=4（逐笔），统计同步（待回买0/已结束0/监控中0/记录3/监听1）');

    console.log(`\n全部通过：${passed} 组用例，0 失败（记录 id ${recordRows.map((r) => r.id).join(',')}；监听 id ${watchRows.map((w) => w.id).join(',')}）`);
  } finally {
    await db.delete(intradayTFills).where(eq(intradayTFills.userId, userId));
    await db.delete(intradayTConditionLogs).where(eq(intradayTConditionLogs.userId, userId));
    await db.delete(doTWatchStocks).where(eq(doTWatchStocks.userId, userId));
    await db.delete(intradayTRecords).where(eq(intradayTRecords.userId, userId));
    await db.delete(stockPool).where(eq(stockPool.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }
}

// rateLimiter 的 setInterval 会挂住事件循环，脚本结束必须显式退出
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('统一列表验证失败：', err?.message || err);
    process.exit(1);
  });
