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

    // 2) 默认列表：按股票聚合后的父行 + 监听行，总数 5（600000/600001 两个父行 + 3 条监听）
    const all = expectOk(await api(token, 'GET', '/api/v1/do-t/entries'), '默认列表');
    assert.equal(all.total, 5, '总数应为 2 个做T父行 + 3 条监听');
    assert.equal(all.list.length, 5, '默认每页 20 条应一次返回全部父行');
    const keys = all.list.map((item: any) => `${item.entryType}:${item.id}`);
    assert.equal(new Set(keys).size, keys.length, '两类归并后不应出现重复父行');
    assert.ok(all.list.some((item: any) => item.entryType === 'RECORD'), '应包含做T 记录');
    assert.ok(all.list.some((item: any) => item.entryType === 'WATCH'), '应包含监听股票');
    check(`默认列表：total=5、无重复（首行 ${all.list[0].stockName} / ${all.list[0].statusLabel}）`);

    // 3) entryType 过滤
    const onlyRecords = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=RECORD'), '仅记录');
    assert.equal(onlyRecords.total, 2, '5 条记录按股票聚合为 2 个父行');
    assert.ok(onlyRecords.list.every((item: any) => item.entryType === 'RECORD'));
    const onlyWatch = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=WATCH'), '仅监听');
    assert.equal(onlyWatch.total, 3);
    assert.ok(onlyWatch.list.every((item: any) => item.entryType === 'WATCH'));
    check('entryType：RECORD=2（聚合后）/ WATCH=3');

    // 4) 统一状态映射
    const pendingBuy = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=PENDING_BUY'), '待回买');
    assert.equal(pendingBuy.total, 1, 'OPEN + 反T → 待回买');
    assert.equal(pendingBuy.list[0].direction, 'SELL_FIRST');
    assert.equal(pendingBuy.list[0].statusLabel, '待回买');
    // 状态筛选命中子行，但父行带出同股全部子行（避免筛「待回买」时藏掉同股已完成/已结束的笔）
    assert.equal(pendingBuy.list[0].childCount, 3);
    assert.equal(pendingBuy.list[0].children.length, 3);
    const pendingSell = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=PENDING_SELL'), '待回卖');
    assert.equal(pendingSell.total, 1, 'PARTIAL + 正T → 待回卖');
    assert.equal(pendingSell.list[0].direction, 'BUY_FIRST');
    assert.equal(pendingSell.list[0].statusLabel, '待回卖');
    assert.equal(expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=FILLED'), '已完成').total, 1);
    assert.equal(expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=ABANDONED'), '已结束').total, 1);
    const monitoring = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=MONITORING'), '监控中');
    assert.equal(monitoring.total, 1, '仅未到期的 ACTIVE 监听');
    assert.equal(monitoring.list[0].statusLabel, '监控中');
    const expired = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?status=EXPIRED'), '已过期');
    assert.equal(expired.total, 3, '记录 EXPIRED 1 条 + 监听过期 2 条');
    check('状态映射：待回买/待回卖/已完成/已结束/监控中=1，已过期=3');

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
    assert.equal(singleDay.total, 3, '10-29 的 2 条记录 + 1 条 10-29 开始的监听');
    assert.equal(singleDay.list.filter((item: any) => item.entryType === 'WATCH').length, 1);
    const watchOnStart = expectOk(await api(
      token, 'GET', '/api/v1/do-t/entries?entryType=WATCH&dateFrom=2026-10-29&dateTo=2026-10-29',
    ), '监听取 start_at');
    assert.equal(watchOnStart.total, 1, 'WATCH 日期按 monitor_start_at 过滤');
    check('日期口径：10-29 合计 3；WATCH 仅 1（按 monitor_start_at）');

    // 8) stockCode / keyword
    const byCode = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?stockCode=600000'), '按代码');
    assert.equal(byCode.total, 2, '600000：1 个做T父行 + 1 条监听');
    assert.equal(byCode.list.find((item: any) => item.entryType === 'RECORD').childCount, 3);
    const byKeyword = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?keyword=600002'), '关键词');
    assert.equal(byKeyword.total, 1, 'keyword 命中监听股 600002');
    assert.equal(byKeyword.list[0].entryType, 'WATCH');
    check('代码/关键词：600000=2（1 父行 + 1 监听），keyword=600002 → 1');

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

    // 10) 分页：按父行分页（pageSize=3 → 3/2/0，共 5 且跨页无重复，子行不跨页拆分）
    const page1 = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?page=1&pageSize=3'), '第1页');
    const page2 = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?page=2&pageSize=3'), '第2页');
    const page3 = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?page=3&pageSize=3'), '第3页');
    assert.equal(page1.total, 5);
    assert.equal(page1.list.length + page2.list.length + page3.list.length, 5);
    const pageKeys = [...page1.list, ...page2.list, ...page3.list].map((item: any) => `${item.entryType}:${item.id}`);
    assert.equal(new Set(pageKeys).size, 5, '跨页不应出现重复父行');
    const groupOnPage = [...page1.list, ...page2.list].find((item: any) => item.isGroup);
    assert.ok(groupOnPage && groupOnPage.children.length === groupOnPage.childCount, '同一父行的子行必须整组出现在同一页');
    check('分页：按父行 pageSize=3 → 3/2/0，共 5 且跨页无重复');

    // 11) 惰性过期回写：状态仍为 ACTIVE 的过期行在查询后被置为 EXPIRED
    await api(token, 'GET', '/api/v1/do-t/entries?entryType=WATCH');
    const [watch2] = await db.select().from(doTWatchStocks).where(eq(doTWatchStocks.id, watchId2)).limit(1);
    assert.equal(watch2.monitorStatus, 'EXPIRED', '读到到期未回写的监听行应被置为 EXPIRED');
    check('惰性过期：WATCH 查询后 monitor_status 已回写 EXPIRED');

    // 12) inHolding / hasTodayRecord
    const watchOnly = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=WATCH'), '监听标记');
    const notHolding = watchOnly.list.find((item: any) => item.stockCode === '600002');
    assert.equal(notHolding?.inHolding, false, '持仓数量 0 的监听股票 inHolding=false');
    const recordOnly = expectOk(await api(token, 'GET', '/api/v1/do-t/entries?entryType=RECORD'), '记录标记');
    assert.ok(recordOnly.list.every((item: any) => item.hasTodayRecord === false), '历史记录不属于今日做T');
    check('inHolding/hasTodayRecord：600002=false；历史记录 hasTodayRecord=false');

    // 13) 父子聚合字段：同股 3 笔 → 父行；单笔 → 不聚合（无 children）
    const parentRow = all.list.find((item: any) => item.entryType === 'RECORD' && item.stockCode === '600000');
    assert.ok(parentRow, '应存在 600000 的父行');
    assert.equal(parentRow.isGroup, true);
    assert.equal(parentRow.childCount, 3);
    assert.equal(parentRow.totalQty, 3000, '数量合计 = 1000 × 3');
    assert.equal(parentRow.children.length, 3);
    assert.deepEqual(
      parentRow.children.map((child: any) => child.id),
      [recordRows[0].id, recordRows[2].id, recordRows[3].id],
      '子行按 openTime 正序（10-28 → 10-29 → 10-30）',
    );
    assert.equal(parentRow.conditionOrderSummary, '1/3 已挂');
    assert.ok(String(parentRow.statusSummary).includes('待回买 1') && String(parentRow.statusSummary).includes('已完成 1'));
    assert.equal(parentRow.directionSummary, null, '同股同方向不输出多方向摘要');
    // 有现价时代表「离现价最近的未完成笔」（此处唯一未完成笔 = R1）；无现价退化为最后登记笔 R4
    const expectedSelected = parentRow.quote?.currentPrice == null
      ? recordRows[3].id
      : recordRows[0].id;
    assert.equal(parentRow.selectedChildId, expectedSelected);
    assert.equal(typeof parentRow.quote?.stale, 'boolean');
    const singleRow = expectOk(await api(
      token, 'GET', '/api/v1/do-t/entries?entryType=RECORD&dateFrom=2026-10-28&dateTo=2026-10-28',
    ), '单笔不聚合');
    assert.equal(singleRow.total, 1);
    assert.equal(singleRow.list[0].isGroup, false);
    assert.equal(singleRow.list[0].childCount, 1);
    assert.equal(singleRow.list[0].children.length, 0, '单笔不返回子列表');
    assert.equal(singleRow.list[0].totalQty, 1000);
    const watchRow = all.list.find((item: any) => item.entryType === 'WATCH');
    assert.ok(watchRow && !watchRow.isGroup, '监听行不参与聚合');
    check(`父子聚合：3 笔 → 父行（合计 3000 股 / 1/3 已挂 / 代表笔 ${expectedSelected}）；单笔无子列表`);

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
    // 父行距离取 selectedChildId 那笔（父行自身字段由代表笔展开而来）
    if (parentRow.selectedChildId != null) {
      const selectedChild = parentRow.children.find((child: any) => child.id === parentRow.selectedChildId);
      assert.ok(selectedChild, 'selectedChildId 必须能在子行里找到');
      assert.equal(parentRow.distBreakevenPct, selectedChild.distBreakevenPct);
      assert.equal(parentRow.distTargetPct, selectedChild.distTargetPct);
      assert.equal(parentRow.distOpenPct, selectedChild.distOpenPct);
      assert.equal(typeof parentRow.targetReachedCount, 'number', '父行给出已进入目标区笔数');
    }
    check('距离口径：12.30/12.22=0.65%、12.30/12.15=1.23%、9.98/10.02=-0.40%；无现价全 null；父行取代表笔');

    // 13) 统计条：两类计数 + 原有字段
    const stats = expectOk(await api(token, 'GET', '/api/v1/do-t/stats'), '统计');
    assert.equal(stats.pendingBuy, 1);
    assert.equal(stats.pendingSell, 1);
    assert.equal(stats.closed, 1);
    assert.equal(stats.abandoned, 1);
    assert.equal(stats.noConditionOrder, 1, '两条未平仓记录中仅 1 条未挂条件单');
    assert.equal(stats.netProfit, 12.34);
    assert.equal(stats.monitoring, 1);
    assert.equal(stats.expired, 3, '记录 EXPIRED 1 + 监听过期 2');
    assert.equal(stats.recordTotal, 5);
    assert.equal(stats.watchTotal, 3);
    check(`统计：待回买1/待回卖1/已完成1/已结束1/未挂1/净收益12.34/监控1/过期3/记录5/监听3`);

    const statsByKeyword = expectOk(await api(token, 'GET', '/api/v1/do-t/stats?keyword=600002'), '关键词统计');
    assert.equal(statsByKeyword.recordTotal, 0);
    assert.equal(statsByKeyword.watchTotal, 1);
    assert.equal(statsByKeyword.monitoring, 1);
    assert.equal(statsByKeyword.expired, 0);
    check('统计按关键词：记录 0 / 监听 1 / 监控 1 / 过期 0');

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
    assert.equal(afterMixed.total, 4, '删除 1 笔 + 1 监听后：2 个父行 + 2 条监听');
    assert.ok(!afterMixed.list.some((item: any) => item.entryType === 'RECORD' && item.id === r1Id));
    assert.ok(!afterMixed.list.some((item: any) => item.children?.some((child: any) => child.id === r1Id)), '父行子列表也应移除已删记录');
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
      4,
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
    assert.equal(finalList.total, 3, '剩余：600000 父行（R3）+ 600001 父行（R2/R5）+ W3');
    assert.equal(finalList.list.find((item: any) => item.entryType === 'RECORD' && item.stockCode === '600000').isGroup, false);
    assert.equal(finalList.list.find((item: any) => item.entryType === 'RECORD' && item.stockCode === '600001').childCount, 2);
    const finalStats = expectOk(await api(token, 'GET', '/api/v1/do-t/stats'), '最终统计');
    assert.equal(finalStats.pendingBuy, 0, '待回买记录已被删除');
    assert.equal(finalStats.pendingSell, 1);
    assert.equal(finalStats.closed, 1);
    assert.equal(finalStats.abandoned, 0, '已结束记录已被删除');
    assert.equal(finalStats.monitoring, 0, '监控中监听已被删除');
    assert.equal(finalStats.expired, 2, 'R5 + W3');
    assert.equal(finalStats.recordTotal, 3);
    assert.equal(finalStats.watchTotal, 1);
    check('删除后：列表 total=3，统计同步（待回买0/已结束0/监控中0/记录3/监听1）');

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
