/**
 * 做T 监听名单接口验证脚本（可重复运行，断言失败即非零退出）
 *
 * 做法：直接 import Hono app（src/app.ts）用 app.request 走真实路由 + JWT + 控制器 + MySQL，
 * 不额外起端口；测试用户/持仓/名单/当日记录在 finally 中全部清理，名单上限配置改后必恢复。
 *
 * 覆盖：新增 / 重复幂等 / 缺名自动解析 / 非法代码 / 改名与目标价 / 软删后重新添加（恢复原行）
 *      / 超上限拒绝 / 越权隔离 / 今日已做T 标记。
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

async function main() {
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

  // 持仓只用于「缺名解析」走本地库兜底（避免依赖外网），不参与做T 校验
  await db.insert(stockPool).values([
    { uuid: generateUuid(), userId, stockCode: '600000', stockName: '测试做T股', securityType: 'STOCK', quantity: 3000, costPrice: '10.500', latestPrice: '10.000' },
    { uuid: generateUuid(), userId, stockCode: '600002', stockName: '测试监听股', securityType: 'STOCK', quantity: 1000, costPrice: '10.500', latestPrice: '10.000' },
    { uuid: generateUuid(), userId, stockCode: '600003', stockName: '测试上限股', securityType: 'STOCK', quantity: 1000, costPrice: '10.500', latestPrice: '10.000' },
  ]);

  const token = jwt.sign({ userId, username, role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });
  const otherToken = jwt.sign({ userId: 987654321, username: 'qa_other', role: 'ADMIN' }, CONFIG.jwtSecret, {
    expiresIn: '1h',
  });

  let limitChanged = false;
  let todayRecordId: number | null = null;

  try {
    // 1) 鉴权
    const noAuth = await api(null, 'GET', '/api/v1/do-t/watchlist');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json?.code, 1003);
    check('鉴权：无 token → 401 / 1003');

    // 2) 空名单 + 上限回显
    const empty = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '空名单');
    assert.equal(empty.total, 0, '新用户监听名单应为空');
    assert.equal(empty.max, 50, '默认上限应为 50');
    check('空名单：total=0，max=50');

    // 3) 新增（带名称）
    const created = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600000',
      stockName: '测试做T股',
      note: '等回调到 9.8',
      targetPrice: 9.85,
    }), '新增监听');
    const watchId = created.item.id as number;
    assert.ok(watchId > 0);
    assert.equal(created.duplicated, false);
    assert.equal(created.item.stockCode, '600000');
    assert.equal(created.item.stockName, '测试做T股');
    assert.equal(created.item.note, '等回调到 9.8');
    assert.equal(created.item.targetPrice, 9.85);
    assert.equal(created.item.hasTodayRecord, false, '当日无做T 记录应为 false');
    check('新增：返回 item，备注/目标价正确，今日未做T');

    // 4) 重复添加 → 幂等（同 id、总数不变、不覆盖备注）
    const duplicate = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600000', note: '试图覆盖', targetPrice: 9.5,
    }), '重复添加');
    assert.equal(duplicate.duplicated, true, '重复添加应返回 duplicated=true');
    assert.equal(duplicate.item.id, watchId, '应命中同一条记录');
    assert.equal(duplicate.item.note, '等回调到 9.8', '重复添加不得覆盖已有备注');
    const afterDup = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '重复后列表');
    assert.equal(afterDup.total, 1, '重复添加不应新增行');
    check('重复添加：duplicated=true、同 id、总数仍 1、备注未被覆盖');

    // 5) 缺名称 → 复用本地库解析名称
    const resolved = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600002',
    }), '缺名新增');
    assert.equal(resolved.item.stockName, '测试监听股', '缺名时应解析出权威名称');
    check('缺名新增：自动解析名称 = 测试监听股');

    // 6) 非法代码 / 无法解析的代码
    expectFail(await api(token, 'POST', '/api/v1/do-t/watchlist', { stockCode: 'ABCDEF' }),
      1001, '6 位数字', '非法代码');
    expectFail(await api(token, 'POST', '/api/v1/do-t/watchlist', { stockCode: '999999' }),
      1001, '无法解析', '不存在的代码');
    check('非法代码：ABCDEF / 999999 → 1001');

    // 7) 改备注与目标价
    const updated = expectOk(await api(token, 'PATCH', `/api/v1/do-t/watchlist/${watchId}`, {
      note: '改为盯突破 10.2', targetPrice: 10.2,
    }), '编辑监听');
    assert.equal(updated.item.note, '改为盯突破 10.2');
    assert.equal(updated.item.targetPrice, 10.2);
    check('编辑：备注与目标价已更新');

    // 8) 超上限拒绝（临时把上限改成 2，验证后必恢复）
    await db.update(sysConfigs).set({ configValue: '2' }).where(eq(sysConfigs.configKey, 'do_t_watch_max'));
    limitChanged = true;
    const overLimit = await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600003', stockName: '测试上限股',
    });
    expectFail(overLimit, 2001, '上限', '超上限');
    assert.ok(String(overLimit.json?.message ?? '').includes('2'), '错误文案应包含当前上限 2');
    await db.update(sysConfigs).set({ configValue: '50' }).where(eq(sysConfigs.configKey, 'do_t_watch_max'));
    limitChanged = false;
    const afterLimit = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '恢复上限后列表');
    assert.equal(afterLimit.total, 2, '超限被拒后不应新增行');
    check('超上限：limit=2 时第 3 只 → 2001，且未落库');

    // 9) 软删 → 列表不可见 → 再次操作 1005
    expectOk(await api(token, 'DELETE', `/api/v1/do-t/watchlist/${watchId}`), '移除监听');
    const afterDelete = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '删除后列表');
    assert.equal(afterDelete.total, 1, '软删后列表应只剩 1 条');
    expectFail(await api(token, 'PATCH', `/api/v1/do-t/watchlist/${watchId}`, { note: 'x' }),
      1005, '不存在', '软删后编辑');
    expectFail(await api(token, 'DELETE', `/api/v1/do-t/watchlist/${watchId}`),
      1005, '不存在', '重复软删');
    check('软删：列表不可见，编辑/重复删除 → 1005');

    // 10) 软删后重新添加 → 恢复原行（同 id，不新建）
    const restored = expectOk(await api(token, 'POST', '/api/v1/do-t/watchlist', {
      stockCode: '600000', stockName: '测试做T股', note: '恢复后新备注', targetPrice: 10.5,
    }), '软删后重新添加');
    assert.equal(restored.item.id, watchId, '应恢复原行（id 不变），避免唯一键冲突');
    assert.equal(restored.item.note, '恢复后新备注', '恢复时应刷新备注');
    const afterRestore = expectOk(await api(token, 'GET', '/api/v1/do-t/watchlist'), '恢复后列表');
    assert.equal(afterRestore.total, 2, '恢复原行后总数仍为 2');
    check('软删后重新添加：恢复原 id，总数 2');

    // 11) 越权隔离
    const otherList = expectOk(await api(otherToken, 'GET', '/api/v1/do-t/watchlist'), '越权列表');
    assert.equal(otherList.total, 0, '他人不应看到当前用户名单');
    expectFail(await api(otherToken, 'PATCH', `/api/v1/do-t/watchlist/${watchId}`, { note: 'x' }),
      1005, '不存在', '越权编辑');
    expectFail(await api(otherToken, 'DELETE', `/api/v1/do-t/watchlist/${watchId}`),
      1005, '不存在', '越权删除');
    check('越权：他人列表为空，编辑/删除 → 1005');

    // 12) 今日已有做T 记录 → hasTodayRecord=true（直接落一条当日记录，避开非交易日限制）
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
