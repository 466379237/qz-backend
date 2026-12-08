/**
 * 三号战法 v9 接口级验证脚本（可重复运行，断言失败即非零退出）
 *
 * 做法：与 scripts/do-t-api-smoke.ts 一致，直接 import Hono app 用 app.request 走真实路由 + JWT 中间件 +
 * 控制器 + 服务 + MySQL，不额外起端口。用的是真实持仓，只写 stock_strategy_runs；
 * 末尾把该股票的状态恢复成默认参数的初始状态。
 *
 * 运行：npx tsx .dev-run/verify-strategy-v9-api.ts
 */
import { strict as assert } from 'node:assert';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';

let passed = 0;
function check(label: string): void {
  passed += 1;
  console.log(`✔ ${label}`);
}

async function api(token: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: any = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}

async function main() {
  await initDatabase();
  const userId = 2;
  const stockCode = '000063';
  const token = jwt.sign({ userId, username: 'qa_strategy_v9', role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '10m' });

  // 1. 未登录
  const anon = await api(null, 'POST', '/api/v1/reviews/personal/strategy-v9/run', { stockCode });
  assert.notEqual(anon.json?.code, 0, '未登录不应返回 code=0');
  check(`未登录被拒绝（HTTP ${anon.status} / code ${anon.json?.code}）`);

  // 2. 参数校验
  const bad = await api(token, 'POST', '/api/v1/reviews/personal/strategy-v9/run', { stockCode: '63' });
  assert.equal(bad.json?.code, 1001, '非法股票代码应返回 1001');
  check('非法股票代码返回 1001');

  // 3. 正常运行 + 幂等
  const first = await api(token, 'POST', '/api/v1/reviews/personal/strategy-v9/run', { stockCode, stockName: '中兴通讯' });
  assert.equal(first.json?.code, 0, `run 应成功：${first.json?.message}`);
  const a = first.json.data;
  assert.equal(a.strategy, 'GRID_TREND_V9');
  assert.equal(a.version, 9);
  assert.ok(a.signal && a.state && a.meta && a.plan, '应返回 signal/state/meta/plan');
  assert.ok(Array.isArray([a.plan.nextBuy, a.plan.nextSell, a.plan.guard, a.plan.stop]), 'plan 应含下一买/下一卖/撤离线/止损');
  const second = await api(token, 'POST', '/api/v1/reviews/personal/strategy-v9/run', { stockCode });
  const b = second.json.data;
  assert.equal(b.recordId, a.recordId, '同一信号日重复运行应覆盖同一行');
  assert.deepEqual(b.signal, a.signal, '同一信号日重复运行信号应一致');
  assert.deepEqual(b.state, a.state, '同一信号日重复运行状态应一致');
  check(`正常运行并落库（信号日 ${a.tradeDate}，${a.signal.action}，recordId=${a.recordId}），重复运行结果一致`);

  // 4. 只读查询
  const latest = await api(token, 'GET', `/api/v1/reviews/personal/strategy-v9/latest?stockCode=${stockCode}`);
  assert.equal(latest.json?.code, 0);
  assert.equal(String(latest.json.data?.tradeDate).slice(0, 10), a.tradeDate);
  const history = await api(token, 'GET', `/api/v1/reviews/personal/strategy-v9/latest?stockCode=${stockCode}&limit=5`);
  assert.equal(history.json?.code, 0);
  assert.ok(Array.isArray(history.json.data), '带 limit 应返回数组');
  check(`只读查询正常（latest 命中信号日 ${String(latest.json.data?.tradeDate).slice(0, 10)}，history ${history.json.data.length} 条）`);

  // 5. 参数覆盖 + 非法键被忽略 + 重建基准
  const overridden = await api(token, 'POST', '/api/v1/reviews/personal/strategy-v9/run', {
    stockCode,
    params: { initialStockValue: 40000, armProfitMin: 800, carryRate: 999, sellDivisor: 0, up: 0.5, lockBaseRatio: 7, hack: 'x' },
    reset: true,
  });
  assert.equal(overridden.json?.code, 0, overridden.json?.message);
  const c = overridden.json.data;
  assert.equal(c.params.initialStockValue, 40000, 'initialStockValue 覆盖应生效');
  assert.equal(c.params.armProfitMin, 800, 'armProfitMin 覆盖应生效');
  assert.equal(c.params.carryRate, 0, '规则参数 carryRate 不应被请求覆盖');
  assert.equal(c.params.sellDivisor, 4, '规则参数 sellDivisor 不应被请求覆盖');
  assert.equal(c.params.up, 0.022, '规则参数 up 不应被请求覆盖');
  assert.equal(c.params.lockBaseRatio, 0.8, '越界的 lockBaseRatio=7 应回落默认 0.8');
  assert.equal((c.params as any).hack, undefined, '未知键应被忽略');
  assert.ok(c.meta.sellUnit > a.meta.sellUnit, `建仓金额放大后每次卖出股数应增加：${c.meta.sellUnit} > ${a.meta.sellUnit}`);
  assert.equal(c.initialized, true, 'reset 后应为新建初始状态');
  check(`参数覆盖生效、非法键被忽略（每次卖出 ${a.meta.sellUnit} → ${c.meta.sellUnit} 股）`);

  // 6. 恢复默认初始状态
  const restored = await api(token, 'POST', '/api/v1/reviews/personal/strategy-v9/run', { stockCode, reset: true });
  assert.equal(restored.json?.code, 0);
  assert.equal(restored.json.data.params.initialStockValue, 10000);
  assert.equal(restored.json.data.meta.sellUnit, a.meta.sellUnit);
  check('已恢复为默认参数的初始状态');

  console.log(`\n全部通过：${passed} 项`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error(e); process.exit(1); });
