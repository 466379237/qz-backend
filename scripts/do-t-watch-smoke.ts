/**
 * 做T 监听名单验证脚本（可重复运行，断言失败即非零退出）
 *
 * 做法：直接 import Hono app（src/app.ts）用 app.request 走真实路由 + JWT + 控制器 + MySQL，
 * 不额外起端口；测试用户/持仓/名单/当日记录在 finally 中全部清理，名单上限配置改后必恢复。
 *
 * 覆盖：
 *   1) 纯函数：DAY/WEEK/MONTH 三档到期（交易日/非交易日/收盘后/跨国庆/月末/目标日非交易日）
 *   2) 接口：必填时长、非法时长/代码、持仓标记、状态筛选、惰性过期回写、过期不占上限
 *   3) 续期（重置窗口）、软删后恢复原行、越权隔离、今日已做T 标记、P1 候选集合过滤
 *
 * 运行：npm run test:dot:watch
 */
import { strict as assert } from 'node:assert';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import {
  users, stockPool, intradayTRecords, doTWatchStocks, sysConfigs,
} from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { formatLocalDateTime } from '../src/utils/doTCommon.js';
import {
  computeMonitorWindow,
  formatRemainingText,
  addMonthsKeepingDay,
} from '../src/utils/doTWatchWindow.js';
import {
  DOT_WATCH_CLOSE_TIME_DEFAULT,
  DOT_WATCH_WEEK_TRADING_DAYS_DEFAULT,
} from '../src/constants/doTParams.js';
import type { DoTMonitorDuration } from '../src/constants/doTParams.js';
import { listWatchStockCodes } from '../src/services/doTWatch.service.js';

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

const WINDOW_OPTIONS = {
  closeTime: DOT_WATCH_CLOSE_TIME_DEFAULT,
  weekTradingDays: DOT_WATCH_WEEK_TRADING_DAYS_DEFAULT,
};

/** 断言某档位在指定时刻的到期时间（本地时区，固定日期，不受运行日影响） */
function expectWindow(
  duration: DoTMonitorDuration,
  nowText: string,
  expectedEnd: string,
  label: string,
): void {
  const window = computeMonitorWindow(duration, new Date(nowText), WINDOW_OPTIONS);
  const actual = formatLocalDateTime(window.endAt);
  assert.equal(actual, expectedEnd, `${label}：期望 ${expectedEnd}，实际 ${actual}`);
  check(`${label} → ${actual}`);
}

/** 纯函数用例：三档到期口径（不依赖数据库） */
function runWindowUnitCases(): void {
  // 1天：交易日盘中/盘前 → 当日 15:00
  expectWindow('DAY', '2026-10-30T09:10:00', '2026-10-30 15:00:00', 'DAY 交易日盘前');
  expectWindow('DAY', '2026-10-30T10:30:00', '2026-10-30 15:00:00', 'DAY 交易日盘中');
  // 1天：交易日收盘后 → 下一交易日（周五 15:10 → 周一，跳过周末）
  expectWindow('DAY', '2026-10-30T15:10:00', '2026-11-02 15:00:00', 'DAY 收盘后顺延');
  // 1天：非交易日（周日）添加 → 下一交易日
  expectWindow('DAY', '2026-11-01T09:00:00', '2026-11-02 15:00:00', 'DAY 非交易日顺延');
  // 1周：周一为第 1 个交易日，数 5 个 → 周五收盘
  expectWindow('WEEK', '2026-11-02T10:00:00', '2026-11-06 15:00:00', 'WEEK 5 个交易日');
  // 1周：跨国庆长假（10-01~10-07 休市）→ 第 5 个交易日为 10-13
  expectWindow('WEEK', '2026-09-30T10:00:00', '2026-10-13 15:00:00', 'WEEK 跨国庆长假');
  // 1个月：自然月同日
  expectWindow('MONTH', '2026-11-02T10:00:00', '2026-12-02 15:00:00', 'MONTH 自然月同日');
  // 1个月：月末无同日取月末（1-31 → 2-28 周六 → 顺延 3-2 周一）
  expectWindow('MONTH', '2026-01-31T10:00:00', '2026-03-02 15:00:00', 'MONTH 月末 + 非交易日顺延');
  // 1个月：目标日为周日 → 下一交易日
  expectWindow('MONTH', '2026-10-08T10:00:00', '2026-11-09 15:00:00', 'MONTH 目标日非交易日顺延');

  assert.equal(addMonthsKeepingDay('2026-01-31', 1), '2026-02-28', '月末同日应取月末 2-28');
  assert.equal(addMonthsKeepingDay('2026-11-02', 1), '2026-12-02', '普通月份应保持同日');
  check('addMonthsKeepingDay：月末取月末、普通月保持同日');

  assert.equal(
    formatRemainingText(new Date('2026-11-06T15:00:00'), new Date('2026-11-02T10:00:00')),
    '4 天 5 小时',
    '剩余文案应按天+小时展示',
  );
  assert.equal(
    formatRemainingText(new Date('2026-11-02T10:37:00'), new Date('2026-11-02T10:00:00')),
    '37 分钟',
    '不足 1 小时应按分钟展示',
  );
  assert.equal(
    formatRemainingText(new Date('2026-11-02T09:00:00'), new Date('2026-11-02T10:00:00')),
    '已过期',
    '到期后应展示已过期',
  );
  check('remainingText：天+小时 / 分钟 / 已过期 三种口径');
}

async function main() {
  // 纯函数先跑（不依赖数据库）
  runWindowUnitCases();

  await initDatabase();
  const db = getDb();

  const username = `qa_dot_watch_${Date.now()}`;
  const insertedUser = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA监听名单',
    role: 'ADMIN',
  }).$returningId();
  const userId = insertedUser[0]?.id as number;
  assert.ok(userId > 0);

  // 持仓用于：①缺名解析走本地库兜底 ②inHolding 标记；600009 数量 0 用于「可加但非持仓」
  await db.insert(stockPool).values([
    { uuid: generateUuid(), userId, stockCode: '600000', stockName: '测试做T股', securityType: 'STOCK', quantity: 3000, costPrice: '10.500', latestPrice: '10.000' },
    { uuid: generateUuid(), userId, stockCode: '600002', stockName: '测试监听股', securityType: 'STOCK', quantity: 1000, costPrice: '10.500', latestPrice: '10.000' },
    { uuid: generateUuid(), userId, stockCode: '600009', stockName: '测试非持仓股', securityType: 'STOCK', quantity: 0, costPrice: '10.500', latestPrice: '10.000' },
  ]);

  const token = jwt.sign({ userId, username, role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });
  const otherToken = jwt.sign({ userId: 987654321, username: 'qa_other', role: 'ADMIN' }, CONFIG.jwtSecret, {
    expiresIn: '1h',
  });

  let limitChanged = false;
  let todayRecordId: number | null = null;
  let idA = 0;
  let idB = 0;
  let idC = 0;

  try {
    // 1) 鉴权
    const noAuth = await api(null, 'GET', '/api/v1/do-t/watchlist');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json?.code, 1003);
    check('鉴权：无 token → 401 / 1003');

    // 2) 空名单 + 上限回显
    const empty = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '空名单');
    assert.equal(empty.total, 0, '新用户监听名单应为空');
    assert.equal(empty.expiredCount, 0, '新用户过期数应为 0');
    assert.equal(empty.max, 50, '默认上限应为 50');
    check('空名单：total=0 / expiredCount=0 / max=50');

    // 3) 必填时长 / 非法时长
    expectFail(await api(token, 'POST', '/api/v1/do-t/watchlist', { stockCode: '600000' }),
      1001, '监听时长', '缺时长');
    expectFail(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600000', monitorDuration: 'YEAR',
    }), 1001, '监听时长', '非法时长');
    expectFail(await api(token, 'GET', '/api/v1/do-t/watchlist?status=bad'),
      1001, 'status', '非法状态筛选');
    check('参数：缺时长 / YEAR / status=bad → 1001');

    // 4) 新增 1天档（当前运行日可能是非交易日，到期按下一交易日收盘，与纯函数一致）
    const expectedDay = formatLocalDateTime(
      computeMonitorWindow('DAY', new Date(), WINDOW_OPTIONS).endAt,
    );
    const created = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600000',
      stockName: '测试做T股',
      monitorDuration: 'DAY',
      note: '等回调到 9.8',
      targetPrice: 9.85,
    }), '新增监听');
    idA = created.item.id as number;
    assert.ok(idA > 0);
    assert.equal(created.duplicated, false);
    assert.equal(created.item.monitorDuration, 'DAY');
    assert.equal(created.item.monitorEndAt, expectedDay, '接口计算的到期应等于纯函数口径');
    assert.equal(created.item.status, 'ACTIVE');
    assert.equal(created.item.inHolding, true, '600000 在持仓中，inHolding 应为 true');
    assert.equal(created.item.hasTodayRecord, false, '当日无做T 记录应为 false');
    assert.ok(created.item.remainingText.length > 0, '剩余时间文案不应为空');
    check(`新增 DAY：到期=${expectedDay}，inHolding=true`);

    // 5) 重复添加 → 幂等（同 id、不覆盖备注/时长）
    const duplicate = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600000', monitorDuration: 'WEEK', note: '试图覆盖',
    }), '重复添加');
    assert.equal(duplicate.duplicated, true, '重复添加应返回 duplicated=true');
    assert.equal(duplicate.item.id, idA, '应命中同一条记录');
    assert.equal(duplicate.item.note, '等回调到 9.8', '重复添加不得覆盖已有备注');
    assert.equal(duplicate.item.monitorDuration, 'DAY', '重复添加不得覆盖已有时长');
    check('重复添加：duplicated=true、同 id、备注/时长未被覆盖');

    // 6) 缺名称 + 1周档 → 复用本地库解析名称
    const resolved = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600002', monitorDuration: 'WEEK',
    }), '缺名新增');
    idB = resolved.item.id as number;
    assert.equal(resolved.item.stockName, '测试监听股', '缺名时应解析出权威名称');
    assert.equal(resolved.item.monitorDuration, 'WEEK');
    check('缺名新增 WEEK：自动解析名称 = 测试监听股');

    // 7) 非法代码
    expectFail(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: 'ABCDEF', monitorDuration: 'DAY',
    }), 1001, '6 位数字', '非法代码');
    expectFail(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '999999', monitorDuration: 'DAY',
    }), 1001, '无法解析', '不存在的代码');
    check('非法代码：ABCDEF / 999999 → 1001');

    // 8) 改备注/目标价；时长改动只能走续期
    const updated = expectOk(await api(token, 'PATCH', `/api/v1/do-t/watchlist/${idA}`, {
      note: '改为盯突破 10.2', targetPrice: 10.2,
    }), '编辑监听');
    assert.equal(updated.item.note, '改为盯突破 10.2');
    assert.equal(updated.item.targetPrice, 10.2);
    expectFail(await api(token, 'PATCH', `/api/v1/do-t/watchlist/${idA}`, {
      monitorDuration: 'MONTH',
    }), 1001, '续期', 'PATCH 改时长');
    check('编辑：备注/目标价已更新；PATCH 改时长 → 1001');

    // 9) 直接插入一条「非持仓」记录（600009 持仓数量 0），验证 inHolding=false
    const now = new Date();
    const windowC = computeMonitorWindow('WEEK', now, WINDOW_OPTIONS);
    const insertedC = await db.insert(doTWatchStocks).values({
      userId,
      stockCode: '600009',
      stockName: '测试非持仓股',
      monitorDuration: 'WEEK',
      monitorStartAt: windowC.startAt,
      monitorEndAt: windowC.endAt,
      monitorStatus: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    }).$returningId();
    idC = insertedC[0]?.id as number;
    const listAll = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist?status=all'), 'all 列表');
    assert.equal(listAll.list.length, 3, 'all 应返回 3 条');
    assert.equal(listAll.total, 3, 'ACTIVE 计数应为 3');
    const rowC = listAll.list.find((item: any) => item.stockCode === '600009');
    assert.equal(rowC?.inHolding, false, '持仓数量 0 的股票 inHolding 应为 false');
    check('inHolding：600009（数量 0）=false');

    // 10) 状态筛选：无过期时 expired 为空
    const expiredEmpty = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist?status=expired'), 'expired 空');
    assert.equal(expiredEmpty.list.length, 0, '无过期行时 expired 列表应为空');
    assert.equal(expiredEmpty.total, 3, 'total 只统计 ACTIVE');
    check('状态筛选：expired 为空、total=3');

    // 11) 惰性过期：把 600009 的 end 改到过去但保持 ACTIVE
    await db.update(doTWatchStocks).set({
      monitorEndAt: new Date(now.getTime() - 60 * 60 * 1000),
      monitorStatus: 'ACTIVE',
    }).where(eq(doTWatchStocks.id, idC));
    const activeAfter = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '惰性过期后 active');
    assert.equal(activeAfter.total, 2, '过期行不计入 total');
    assert.equal(activeAfter.expiredCount, 1, 'expiredCount 应为 1');
    assert.ok(
      !activeAfter.list.some((item: any) => item.stockCode === '600009'),
      '已过期行不应出现在 active 列表',
    );
    const [rowCAfter] = await db.select().from(doTWatchStocks).where(eq(doTWatchStocks.id, idC)).limit(1);
    assert.equal(rowCAfter.monitorStatus, 'EXPIRED', '读到过期时应顺手回写 monitor_status=EXPIRED');
    const expiredList = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist?status=expired'), 'expired 列表');
    assert.equal(expiredList.list.length, 1, 'expired 列表应能查到该行');
    check('惰性过期：回写 EXPIRED、active 排除、expired 可筛选');

    // 12) 过期不占上限：max=2 时第 3 只被拒；过期一只后同代码可加
    await db.update(sysConfigs).set({ configValue: '2' }).where(eq(sysConfigs.configKey, 'do_t_watch_max'));
    limitChanged = true;
    const overLimit = await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600009', stockName: '测试非持仓股', monitorDuration: 'WEEK',
    });
    expectFail(overLimit, 2001, '上限', '超上限');
    assert.ok(String(overLimit.json?.message ?? '').includes('2'), '错误文案应包含当前上限 2');
    assert.equal(
      expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '超限后列表').total,
      2,
      '超限被拒后 ACTIVE 仍为 2',
    );

    // 把 600002 也置为过期 → ACTIVE 只剩 1，600009 可在上限内添加
    await db.update(doTWatchStocks).set({
      monitorEndAt: new Date(now.getTime() - 30 * 60 * 1000),
      monitorStatus: 'ACTIVE',
    }).where(eq(doTWatchStocks.id, idB));
    const readdC = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600009', stockName: '测试非持仓股', monitorDuration: 'WEEK',
    }), '过期后重新添加');
    idC = readdC.item.id as number;
    assert.equal(readdC.duplicated, false, '过期行不算重复（应恢复原行）');
    check('上限：过期不计入 → 第 3 只被拒，过期 1 只后可添加');

    await db.update(sysConfigs).set({ configValue: '50' }).where(eq(sysConfigs.configKey, 'do_t_watch_max'));
    limitChanged = false;

    // 13) 续期：过期行回 ACTIVE、窗口按新档位重算
    const renewed = expectOk(await api(token, 'POST', `/api/v1/do-t/watchlist/${idB}/renew`, {
      monitorDuration: 'MONTH',
    }), '续期');
    assert.equal(renewed.item.status, 'ACTIVE');
    assert.equal(renewed.item.monitorDuration, 'MONTH');
    assert.ok(new Date(renewed.item.monitorEndAt.replace(' ', 'T')).getTime() > Date.now(), '续期后到期应在未来');
    expectFail(await api(token, 'POST', `/api/v1/do-t/watchlist/${idB}/renew`, {}),
      1001, '监听时长', '续期缺时长');
    check('续期：回 ACTIVE、档位 MONTH、到期在未来；缺时长 → 1001');

    // 14) 越权隔离
    const otherList = expectOk(await api(otherToken, 'GET', '/api/v1/do-t/watchlist'), '越权列表');
    assert.equal(otherList.total, 0, '他人不应看到当前用户名单');
    expectFail(await api(otherToken, 'PATCH', `/api/v1/do-t/watchlist/${idA}`, { note: 'x' }),
      1005, '不存在', '越权编辑');
    expectFail(await api(otherToken, 'POST', `/api/v1/do-t/watchlist/${idA}/renew`, {
      monitorDuration: 'DAY',
    }), 1005, '不存在', '越权续期');
    expectFail(await api(otherToken, 'DELETE', `/api/v1/do-t/watchlist/${idA}`),
      1005, '不存在', '越权删除');
    check('越权：他人列表为空，编辑/续期/删除 → 1005');

    // 15) 软删 → 列表不可见 → 再次操作 1005 → 重新添加恢复原行并按新档位重置
    const previousIdA = idA;
    expectOk(await api(token, 'DELETE', `/api/v1/do-t/watchlist/${idA}`), '移除监听');
    expectFail(await api(token, 'PATCH', `/api/v1/do-t/watchlist/${idA}`, { note: 'x' }),
      1005, '不存在', '软删后编辑');
    expectFail(await api(token, 'POST', `/api/v1/do-t/watchlist/${idA}/renew`, {
      monitorDuration: 'DAY',
    }), 1005, '不存在', '软删后续期');
    const restored = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600000', stockName: '测试做T股', monitorDuration: 'MONTH', note: '恢复后新备注',
    }), '软删后重新添加');
    assert.equal(restored.item.id, previousIdA, '应恢复原行（id 不变），避免唯一键冲突');
    assert.equal(restored.item.monitorDuration, 'MONTH', '恢复时应按本次档位重置');
    assert.equal(restored.item.status, 'ACTIVE');
    idA = restored.item.id as number;
    check('软删后重新添加：恢复原 id、档位重置 MONTH');

    // 16) 今日已有做T 记录 → hasTodayRecord=true（直接落一条当日记录，避开非交易日限制）
    const todayKey = (formatLocalDateTime(new Date()) ?? '').slice(0, 10);
    const insertedRecord = await db.insert(intradayTRecords).values({
      uuid: generateUuid(),
      userId,
      stockCode: '600000',
      stockName: '测试做T股',
      tradeDate: new Date(`${todayKey}T00:00:00`),
      direction: 'SELL_FIRST',
      openSide: 'SELL',
      openPrice: '10.000',
      openQty: 1000,
      openAmount: '10000.00',
      openTime: new Date(`${todayKey}T10:00:00`),
      breakevenClosePrice: '9.980',
      targetClosePrice: '9.930',
    }).$returningId();
    todayRecordId = insertedRecord[0]?.id as number;
    const todayList = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '今日标记列表');
    const target = todayList.list.find((item: any) => item.stockCode === '600000');
    assert.equal(target?.hasTodayRecord, true, '当日已有做T 记录时 hasTodayRecord 应为 true');
    const others = todayList.list.filter((item: any) => item.stockCode !== '600000');
    assert.ok(others.every((item: any) => item.hasTodayRecord === false), '其他股票不应被误标');
    check('今日做T 标记：600000=true，其他=false');

    // 17) P1 候选集合：只返回 ACTIVE 且在窗口内的代码（过期行被过滤）
    await db.update(doTWatchStocks).set({
      monitorEndAt: new Date(now.getTime() - 10 * 60 * 1000),
    }).where(eq(doTWatchStocks.id, idC));
    await api(token, 'GET', '/api/v1/do-t/watchlist'); // 触发惰性过期回写
    const codes = await listWatchStockCodes(userId);
    assert.ok(codes.includes('600000'), 'ACTIVE 行应进入 P1 候选集合');
    assert.ok(codes.includes('600002'), '续期后的 ACTIVE 行应进入候选集合');
    assert.ok(!codes.includes('600009'), '已过期行不应进入 P1 候选集合');
    check(`P1 候选集合：${codes.join(',')}（已过期行被过滤）`);

    console.log(`\n全部通过：${passed} 组用例，0 失败`);
  } finally {
    if (limitChanged) {
      await db.update(sysConfigs).set({ configValue: '50' }).where(eq(sysConfigs.configKey, 'do_t_watch_max'));
    }
    if (todayRecordId) {
      await db.delete(intradayTRecords).where(eq(intradayTRecords.id, todayRecordId));
    }
    await db.delete(doTWatchStocks).where(eq(doTWatchStocks.userId, userId));
    await db.delete(stockPool).where(eq(stockPool.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }
}

// rateLimiter 的 setInterval 会挂住事件循环，脚本结束必须显式退出
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('做T 监听名单接口验证失败：', err?.message || err);
    process.exit(1);
  });
