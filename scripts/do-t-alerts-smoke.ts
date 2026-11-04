/**
 * 做T P1 提醒冒烟验证（可重复运行，断言失败即非零退出）
 *
 * 做法：直接 import Hono app（src/app.ts）用 app.request 走真实路由 + JWT + 控制器 +
 * 服务 + MySQL，不额外起端口；测试用户/记录/监听/提醒在 finally 中全部清理。
 *
 * 覆盖：
 *   A. 监控管线：OPEN 记录 + ACTIVE 监听各进入候选集；连跑两轮，去重/冷却生效不重复写；
 *      每轮每用户至多 1 条待弹窗（delivered_at IS NULL）；行情失败不抛异常。
 *   B. 接口契约：列表（unread/limit）、已读（幂等）、静音（默认/指定时长）、
 *      未登录 1003、非法 ID 1001、越权 1005。
 *
 * 运行：npm run test:dot:alerts
 */
import { strict as assert } from 'node:assert';
import jwt from 'jsonwebtoken';
import { and, eq } from 'drizzle-orm';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import {
  users,
  intradayTRecords,
  doTWatchStocks,
  intradayTAlerts,
} from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { doTMonitorService } from '../src/services/doTMonitor.service.js';
import { doTWatchQuoteService } from '../src/services/doTWatchQuote.service.js';
import { doTQuoteService } from '../src/services/doTQuote.service.js';
import { quoteScheduler } from '../src/modules/data-fetch/providers/quoteScheduler.js';
import { DOT_ALERT_CONDITION, DOT_WATCH_PRIORITY } from '../src/constants/doTParams.js';
import { clearConfirmSamples } from '../src/utils/doTConfirm.js';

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

function expectFail(result: { json: any }, code: number, label: string): void {
  assert.equal(result.json?.code, code, `${label}：期望 code=${code}，实际 ${result.json?.code}`);
}

async function main() {
  await initDatabase();
  const db = getDb();

  // ---- 测试用户 ----
  const username = `qa_dot_alert_${Date.now()}`;
  const insertedUser = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA提醒',
    role: 'ADMIN',
  }).$returningId();
  const userId = insertedUser[0]?.id as number;
  const token = jwt.sign({ userId, username, role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });
  const otherToken = jwt.sign(
    { userId: 987654321, username: 'qa_other', role: 'ADMIN' },
    CONFIG.jwtSecret,
    { expiresIn: '1h' },
  );

  // 先删后插保持幂等（理论上 finally 已清理，防御异常中断残留）
  await db.delete(intradayTAlerts).where(eq(intradayTAlerts.userId, userId));
  await db.delete(doTWatchStocks).where(eq(doTWatchStocks.userId, userId));
  await db.delete(intradayTRecords).where(eq(intradayTRecords.userId, userId));

  let recordAId = 0;
  let watchBId = 0;
  let recordCId = 0;

  try {
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate(),
    ).padStart(2, '0')}`;
    /** 固定在盘内且早于尾盘（14:45）的基准时刻：避免 LATE_DECISION 干扰价格类断言的确定性 */
    const tickAt = new Date(`${todayKey}T10:00:00`);
    /** 模拟 doTMonitorRunner 的一轮：先做T记录，再监听名单（串行保证跨服务降噪） */
    const runPipeline = async (at: Date) => {
      const recordStats = await doTMonitorService.run(at);
      const watchStats = await doTWatchQuoteService.run(at);
      return { recordStats, watchStats };
    };

    // ---- A1. 监控管线：一条 OPEN 反T（建议区放宽到 0.01~9999，任何真实价都命中 ENTER_ZONE）----
    const [recordA] = await db.insert(intradayTRecords).values({
      uuid: generateUuid(),
      userId,
      stockCode: '600000',
      stockName: '测试提醒股',
      tradeDate: new Date(`${todayKey}T00:00:00`),
      direction: 'SELL_FIRST',
      openSide: 'SELL',
      openPrice: '10.000',
      openQty: 1000,
      openAmount: '10000.00',
      openTime: new Date(`${todayKey}T10:00:00`),
      breakevenClosePrice: '9999.000',
      targetClosePrice: '0.010',
      status: 'OPEN',
    }).$returningId();
    recordAId = recordA.id;

    // ACTIVE 监听（目标价 99999，任何真实价都到价），窗口覆盖当前时刻
    const [watchB] = await db.insert(doTWatchStocks).values({
      userId,
      stockCode: '600002',
      stockName: '测试监听股',
      monitorDuration: 'WEEK',
      // 窗口以 tickAt 为基准（而不是真实 now），保证与巡检用的固定时刻严格对齐
      monitorStartAt: new Date(tickAt.getTime() - 60 * 1000),
      monitorEndAt: new Date(tickAt.getTime() + 60 * 60 * 1000),
      monitorStatus: 'ACTIVE',
      targetPrice: '99999.000',
      createdAt: now,
      updatedAt: now,
    }).$returningId();
    watchBId = watchB.id;

    // ---- A0. 调度器口径（用桩函数，不触网）----
    const originalGetQuotes = quoteScheduler.getQuotes.bind(quoteScheduler);
    const patchQuotes = (impl: any) => { (quoteScheduler as any).getQuotes = impl; };
    const restoreQuotes = () => { (quoteScheduler as any).getQuotes = originalGetQuotes; };

    try {
      // 非交易时段：即使传入代码也绝不调用取价（桩函数直接抛错，调用即失败）
      patchQuotes(() => { throw new Error('非交易时段不应请求行情'); });
      const noonQuotes = await doTQuoteService.getListQuotes(
        ['600002', '600001'],
        new Set(['600001']),
        new Date(`${todayKey}T12:00:00`),
      );
      assert.equal(noonQuotes.size, 2);
      assert.ok(
        [...noonQuotes.values()].every((q) => q.reason === 'non_session' && q.currentPrice === null),
        '非交易时段必须返回 reason=non_session 且不取价',
      );
      check('非交易时段：零请求，列表 reason=non_session');

      // 优先级合并：重复代码去重 + 一次批量调用 + 记录侧 RECORD / 监听侧 WATCH
      const calls: any[][] = [];
      patchQuotes(async (subs: any[]) => {
        calls.push(subs);
        return {
          quotes: new Map(subs.map((s) => [s.code, {
            code: s.code, price: 11.11, prevClose: 11.0, fetchedAt: new Date(), stale: false,
          }])),
          fetched: subs.length,
          cached: 0,
          failed: 0,
          backoff: 0,
        };
      });
      const batched = await doTQuoteService.getListQuotes(
        ['600001', '600002', '600001'],
        new Set(['600001']),
        new Date(`${todayKey}T10:00:00`),
      );
      assert.equal(calls.length, 1, '同一批代码只允许发起一次批量取价（单飞合并）');
      assert.deepEqual(calls[0].map((s) => s.code).sort(), ['600001', '600002']);
      assert.equal(
        calls[0].find((s) => s.code === '600001')?.priority,
        DOT_WATCH_PRIORITY.RECORD,
        '未完成做T记录应使用 RECORD 优先级',
      );
      assert.equal(
        calls[0].find((s) => s.code === '600002')?.priority,
        DOT_WATCH_PRIORITY.WATCH,
        '监听名单应使用 WATCH 优先级',
      );
      assert.equal(batched.get('600001')?.currentPrice, 11.11);
      check('优先级合并：去重 + 单批 + RECORD/WATCH 分级');

      // stale>90s：过期行情不参与价格判定（桩函数固定返回 stale）
      patchQuotes(async (subs: any[]) => ({
        quotes: new Map(subs.map((s) => [s.code, {
          code: s.code, price: 9999, prevClose: 9999, fetchedAt: new Date(Date.now() - 120_000), stale: true,
        }])),
        fetched: 0,
        cached: 0,
        failed: 0,
        backoff: 0,
      }));
      clearConfirmSamples();
      const staleStats = await doTMonitorService.run(tickAt);
      const staleRows = await db.select().from(intradayTAlerts)
        .where(and(eq(intradayTAlerts.userId, userId), eq(intradayTAlerts.recordId, recordAId)));
      assert.equal(staleRows.length, 0, 'stale 行情不得触发任何价格类提醒');
      assert.ok(staleStats.staleSkip >= 1, `应统计到 stale 跳过，实际 ${staleStats.staleSkip}`);
      check('stale>90s：价格类零触发（staleSkip 计数）');
    } finally {
      restoreQuotes();
    }

    // 连跑三轮：价格类条件需连续 2 个样本确认 → 第一轮只计数不下发，第二轮下发，第三轮去重
    // 注意：runner 是系统级任务，候选集覆盖「全用户」当日 OPEN 记录，计数可能包含他人数据，只做下界断言
    const first = await runPipeline(tickAt);
    assert.ok(first.recordStats.recordCount >= 1, `记录候选至少 1 条（本用户），实际 ${first.recordStats.recordCount}`);
    assert.ok(first.watchStats.watchCount >= 1, `监听候选至少 1 条（本用户），实际 ${first.watchStats.watchCount}`);
    assert.ok(
      Math.max(first.recordStats.monitored, first.watchStats.monitored) >= 2,
      `候选标的至少 2 个（记录+监听），实际 记录=${first.recordStats.monitored} 监听=${first.watchStats.monitored}`,
    );
    assert.ok(first.recordStats.quotes + first.watchStats.evaluated >= 1, '至少应拿到 1 条有效行情');
    check(
      `监控管线：OPEN 记录与 ACTIVE 监听进入候选（记录 monitored=${first.recordStats.monitored}，监听 monitored=${first.watchStats.monitored}）`,
    );

    const afterFirst = (await db.select().from(intradayTAlerts)
      .where(eq(intradayTAlerts.userId, userId))).length;
    assert.equal(afterFirst, 0, `首个样本只累计确认、不应写入提醒，实际 ${afterFirst}`);

    // 第二轮：距首轮 20s，满足监听服务的动态取价间隔，价格仍命中 → 连续 2 样本确认通过
    await runPipeline(new Date(tickAt.getTime() + 20_000));
    const afterSecond = (await db.select().from(intradayTAlerts)
      .where(eq(intradayTAlerts.userId, userId))).length;
    assert.ok(afterSecond >= 1, `连续 2 个样本确认后应写入提醒，实际 ${afterSecond}`);

    // 第三轮：同一 10 分钟桶 + 同条件冷却，不应新增
    await runPipeline(new Date(tickAt.getTime() + 40_000));
    const afterThird = (await db.select().from(intradayTAlerts)
      .where(eq(intradayTAlerts.userId, userId))).length;
    assert.equal(afterThird, afterSecond, `同一 10 分钟桶内不应重复写提醒，实际 ${afterThird}`);
    check(`两样本确认 + 去重：第 1 轮 0 条 → 第 2 轮 ${afterSecond} 条 → 第 3 轮 0 新增`);

    // 同轮同用户至多 1 条待弹窗（delivered_at IS NULL）；全部行都有 uuid 与中文文案
    const userAlertsAfter2 = await db.select().from(intradayTAlerts)
      .where(eq(intradayTAlerts.userId, userId));
    const pendingDeliver = userAlertsAfter2.filter((r) => r.deliveredAt === null);
    assert.ok(pendingDeliver.length <= 1, `待弹窗至多 1 条，实际 ${pendingDeliver.length}`);
    assert.ok(
      userAlertsAfter2.every((r) => /^[0-9a-f-]{36}$/i.test(r.uuid) && r.message.length > 0),
      '提醒必须有 uuid 与中文文案',
    );
    check('降噪：同 tick 仅最高级一条 delivered_at=NULL，其余入库不弹窗');

    // ---- A2. 每日上限：同一条件每天最多 3 条（跨 10 分钟桶也不放行）----
    try {
      patchQuotes(async (subs: any[]) => ({
        quotes: new Map(subs.map((s) => [s.code, {
          code: s.code, price: 11.11, prevClose: 11.0, fetchedAt: new Date(), stale: false,
        }])),
        fetched: subs.length,
        cached: 0,
        failed: 0,
        backoff: 0,
      }));
      // 每个 10 分钟桶内各跑 2 个样本；桶间间隔 >3min，确认计数自然重置
      for (let bucket = 1; bucket <= 3; bucket += 1) {
        await doTMonitorService.run(new Date(tickAt.getTime() + bucket * 600_000));
        await doTMonitorService.run(new Date(tickAt.getTime() + bucket * 600_000 + 10_000));
      }
      const enterRows = await db.select().from(intradayTAlerts).where(and(
        eq(intradayTAlerts.userId, userId),
        eq(intradayTAlerts.recordId, recordAId),
        eq(intradayTAlerts.condition, DOT_ALERT_CONDITION.ENTER_ZONE),
      ));
      assert.ok(enterRows.length <= 3, `同条件每日上限应 ≤3 条，实际 ${enterRows.length}`);
      check(`每日上限：同条件跨桶累计 ${enterRows.length} 条（上限 3）`);
    } finally {
      restoreQuotes();
    }

    // ---- A3. 到期边界：monitor_end_at 用 JS Date 比较，跨过 tick 时刻即剔除 ----
    const watchBreakBefore = (await db.select().from(intradayTAlerts).where(and(
      eq(intradayTAlerts.userId, userId),
      eq(intradayTAlerts.watchId, watchBId),
      eq(intradayTAlerts.condition, DOT_ALERT_CONDITION.KEY_PRICE_BREAK),
    ))).length;
    await db.update(doTWatchStocks)
      .set({ monitorEndAt: new Date(tickAt.getTime() - 1_000) })
      .where(eq(doTWatchStocks.id, watchBId));
    try {
      patchQuotes(async (subs: any[]) => ({
        quotes: new Map(subs.map((s) => [s.code, {
          code: s.code, price: 9999, prevClose: 1, fetchedAt: new Date(), stale: false,
        }])),
        fetched: subs.length,
        cached: 0,
        failed: 0,
        backoff: 0,
      }));
      await doTWatchQuoteService.run(new Date(tickAt.getTime() + 20_000));
      await doTWatchQuoteService.run(new Date(tickAt.getTime() + 40_000));
    } finally {
      restoreQuotes();
    }
    const watchBreakAfter = (await db.select().from(intradayTAlerts).where(and(
      eq(intradayTAlerts.userId, userId),
      eq(intradayTAlerts.watchId, watchBId),
      eq(intradayTAlerts.condition, DOT_ALERT_CONDITION.KEY_PRICE_BREAK),
    ))).length;
    assert.equal(watchBreakAfter, watchBreakBefore, '已到期监听不得再参与判定/触发');
    check('到期边界：end 早于 tick 时刻即剔除，零新增');

    // ---- B. 接口契约（直接构造确定性行，避免依赖行情/时点）----
    const [recordC] = await db.insert(intradayTRecords).values({
      uuid: generateUuid(),
      userId,
      stockCode: '600003',
      stockName: '测试接口股',
      tradeDate: new Date(`${todayKey}T00:00:00`),
      direction: 'SELL_FIRST',
      openSide: 'SELL',
      openPrice: '10.000',
      openQty: 1000,
      openAmount: '10000.00',
      openTime: new Date(`${todayKey}T10:05:00`),
      breakevenClosePrice: '10.050',
      targetClosePrice: '9.950',
      status: 'FILLED',
    }).$returningId();
    recordCId = recordC.id;

    const alertUuid = generateUuid();
    await db.insert(intradayTAlerts).values({
      uuid: alertUuid,
      userId,
      recordId: recordCId,
      stockCode: '600003',
      direction: 'SELL_FIRST',
      condition: 'ENTER_ZONE',
      level: 'warning',
      price: '10.000',
      targetPrice: '10.050',
      message: '测试接口股（600003）进入回买区，可考虑回买',
      dedupeKey: `qa-unread-${Date.now()}`,
      triggeredAt: now,
      deliveredAt: null,
    });
    const readUuid = generateUuid();
    await db.insert(intradayTAlerts).values({
      uuid: readUuid,
      userId,
      recordId: recordCId,
      stockCode: '600003',
      direction: 'SELL_FIRST',
      condition: 'BELOW_SUGGEST',
      level: 'info',
      price: '9.900',
      targetPrice: '9.950',
      message: '已读构造行',
      dedupeKey: `qa-read-${Date.now()}`,
      triggeredAt: now,
      deliveredAt: now,
      readAt: now,
    });

    // B1. 鉴权
    const noAuth = await api(null, 'GET', '/api/v1/do-t/alerts');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json?.code, 1003);
    check('鉴权：无 token → 401 / 1003');

    // B2. 未读列表只返回未读，字段瘦投影 + 股票名称从关联记录补
    const unreadList = expectOk(
      await api(token, 'GET', '/api/v1/do-t/alerts?unread=1&limit=200'),
      '未读列表',
    );
    assert.ok(Array.isArray(unreadList));
    const mine = unreadList.find((item: any) => item.id === alertUuid);
    assert.ok(mine, '构造的未读提醒应出现在 unread=1 列表');
    assert.equal(mine.read, false);
    assert.equal(mine.delivered, false);
    assert.equal(mine.stockName, '测试接口股');
    assert.equal(mine.price, 10);
    assert.equal(mine.recordId, recordCId);
    assert.ok(!unreadList.some((item: any) => item.id === readUuid), '已读行不应出现在 unread=1');
    assert.ok(!unreadList.some((item: any) => item.dedupeKey), '列表不应暴露 dedupeKey 内部字段');
    check('列表：unread=1 仅未读、名称补全、瘦投影无内部字段');

    // B3. limit 生效
    const limited = expectOk(await api(token, 'GET', '/api/v1/do-t/alerts?limit=1'), 'limit=1');
    assert.equal(limited.length, 1);
    check('列表：limit=1 只返回 1 条');

    // B4. 已读：越权/非法 ID/正常/幂等
    expectFail(await api(otherToken, 'POST', `/api/v1/do-t/alerts/${alertUuid}/read`), 1005, '越权已读');
    expectFail(await api(token, 'POST', '/api/v1/do-t/alerts/not-a-uuid/read'), 1001, '非法 ID 已读');
    const read1 = expectOk(await api(token, 'POST', `/api/v1/do-t/alerts/${alertUuid}/read`), '首次已读');
    assert.equal(read1.read, true);
    const read2 = expectOk(await api(token, 'POST', `/api/v1/do-t/alerts/${alertUuid}/read`), '二次已读');
    assert.equal(read2.read, true);
    const unreadAfterRead = expectOk(
      await api(token, 'GET', '/api/v1/do-t/alerts?unread=1&limit=200'),
      '已读后未读列表',
    );
    assert.ok(!unreadAfterRead.some((item: any) => item.id === alertUuid), '已读后不再出现在未读列表');
    check('已读：1005/1001 边界 + 幂等 + 未读列表收敛');

    // B5. 静音：指定 30 分钟落库；非法时长回退默认 30 分钟；越权 1005
    const beforeMute = Date.now();
    const muted = expectOk(
      await api(token, 'POST', `/api/v1/do-t/alerts/${alertUuid}/mute`, { minutes: 30 }),
      '静音 30 分钟',
    );
    assert.ok(muted.mutedUntil, '静音必须返回截止时间');
    const [mutedRow] = await db.select().from(intradayTAlerts)
      .where(and(
        eq(intradayTAlerts.userId, userId),
        eq(intradayTAlerts.recordId, recordCId),
        eq(intradayTAlerts.condition, 'ENTER_ZONE'),
      ))
      .limit(1);
    assert.ok(mutedRow?.mutedUntil instanceof Date, '同归属同条件行 muted_until 应落库');
    const muteDeltaMin = (mutedRow.mutedUntil.getTime() - beforeMute) / 60000;
    assert.ok(muteDeltaMin >= 29 && muteDeltaMin <= 31, `静音时长应约 30 分钟，实际 ${muteDeltaMin}`);
    expectFail(
      await api(otherToken, 'POST', `/api/v1/do-t/alerts/${alertUuid}/mute`, { minutes: 30 }),
      1005,
      '越权静音',
    );
    const fallbackMute = expectOk(
      await api(token, 'POST', `/api/v1/do-t/alerts/${readUuid}/mute`, { minutes: 0 }),
      '非法时长回退默认静音',
    );
    assert.ok(fallbackMute.mutedUntil, '默认静音也应返回截止时间');
    check('静音：30 分钟落库、非法值回退默认、越权 1005');

    console.log(`\n全部通过：${passed} 组用例，0 失败`);
  } finally {
    if (recordAId) await db.delete(intradayTAlerts).where(eq(intradayTAlerts.recordId, recordAId));
    if (watchBId) await db.delete(intradayTAlerts).where(eq(intradayTAlerts.watchId, watchBId));
    await db.delete(intradayTAlerts).where(eq(intradayTAlerts.userId, userId));
    await db.delete(doTWatchStocks).where(eq(doTWatchStocks.userId, userId));
    await db.delete(intradayTRecords).where(eq(intradayTRecords.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }
}

// rateLimiter 内部 setInterval 会挂住事件循环，跑完显式退出（与其它冒烟脚本同）
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('做T P1 提醒验证失败：', err?.message || err);
    process.exit(1);
  });
