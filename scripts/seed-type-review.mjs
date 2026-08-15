/**
 * 构造股票/ETF/可转债三类型测试复盘数据并触发全量 AI 复盘
 * 1. 校验三个代码在腾讯日K均有行情（createReview 依赖权威收盘价）
 * 2. 向 holding_snapshots 插入三条快照（同一 batchId）
 * 3. 调用 POST /reviews 创建复盘（后端同步执行 AI 总览 + 逐股分析，多 Agent 模式耗时较长）
 * 4. 输出 aiReviewResult.usedAiModes 验证三类型分流
 * 运行：node scripts/seed-type-review.mjs（cwd 为 qz-backend）
 */
import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const DB_CONFIG = {
  host: 'localhost',
  port: 3306,
  user: 'root',
  password: 'password',
  database: 'stock_sms',
};

/** 复盘交易日：最近工作日（K 线权威收盘价以该日为准） */
const REVIEW_TIME = '2026-08-13T08:00:00';
const SNAPSHOT_DATE = '2026-08-13 08:00:00';
const TITLE = '三类型AI模式验证';

/** 测试标的：股票 / ETF / 可转债 各一只（真实代码，保证腾讯日K有数据） */
const HOLDINGS = [
  { stockCode: '600519', stockName: '贵州茅台', quantity: 100, costPrice: 1500 },
  { stockCode: '510300', stockName: '沪深300ETF', quantity: 2000, costPrice: 4.2 },
  { stockCode: '110093', stockName: '神马转债', quantity: 10, costPrice: 120 },
];

/** 腾讯日K市场前缀（与后端 getMarketPrefix 一致） */
function marketPrefix(code) {
  if (/^11[0138]/.test(code)) return 'sh'; // 沪市可转债
  if (/^[56]/.test(code)) return 'sh';     // 沪市 A 股 + ETF
  if (/^[013]/.test(code)) return 'sz';    // 深市
  return 'bj';
}

/** 校验某代码腾讯日K是否有数据（返回最近一根K线日期/收盘价） */
async function checkKline(code) {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${marketPrefix(code)}${code},day,,,10,qfq`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' },
  });
  const json = await res.json();
  const node = json?.data?.[`${marketPrefix(code)}${code}`];
  const rows = node?.qfqday || node?.day || [];
  if (!rows.length) return null;
  const last = rows[rows.length - 1];
  return { date: last[0], close: Number(last[2]) };
}

async function request(method, path, { token, body, timeoutMs } = {}) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const json = await res.json();
    if (!res.ok || (json.code !== undefined && json.code !== 0)) {
      throw new Error(`${method} ${path} 失败: ${json.message || res.statusText}`);
    }
    return json.data;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function main() {
  console.log('1. 校验测试代码行情可用性...');
  for (const h of HOLDINGS) {
    const k = await checkKline(h.stockCode);
    if (!k) throw new Error(`代码 ${h.stockCode} 无腾讯日K数据，请更换测试标的`);
    console.log(`  ok ${h.stockCode} ${h.stockName} 最近K线 ${k.date} 收盘 ${k.close}`);
  }

  console.log('2. 查询 admin 用户 id...');
  const conn = await mysql.createConnection(DB_CONFIG);
  const [users] = await conn.execute("SELECT id FROM users WHERE username = 'admin' LIMIT 1");
  if (!users[0]) throw new Error('未找到 admin 用户');
  const userId = users[0].id;
  console.log(`  admin userId=${userId}`);

  const batchId = `TEST${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
  console.log(`3. 插入快照批次 ${batchId}...`);
  // 清理同批次旧数据（幂等）
  await conn.execute('DELETE FROM holding_snapshots WHERE batch_id = ?', [batchId]);
  for (const h of HOLDINGS) {
    const qty = h.quantity;
    const cost = h.costPrice;
    await conn.execute(
      `INSERT INTO holding_snapshots
        (uuid, user_id, batch_id, snapshot_date, stock_code, stock_name,
         quantity, latest_price, cost_price, market_value, total_cost,
         daily_holding_cost, round_holding_cost, unrealized_pnl, pnl_ratio,
         title, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '0', ?, '0', '0', '0', '0', '0', '0', ?, NOW())`,
      [randomUUID(), userId, batchId, SNAPSHOT_DATE, h.stockCode, h.stockName,
       qty, String(cost), TITLE],
    );
    console.log(`  ok ${h.stockCode} ${h.stockName} qty=${qty} cost=${cost}`);
  }
  await conn.end();

  console.log('4. 登录并创建复盘（后端同步执行 AI 复盘，多 Agent 模式耗时较长，请耐心等待）...');
  const login = await request('POST', '/auth/login', { body: { username: 'admin', password: 'admin123' } });
  const token = login.token;

  const created = await request('POST', '/reviews', {
    token,
    body: { title: TITLE, reviewTime: REVIEW_TIME, batchId },
  });
  const reviewId = created.id;
  const uuid = created.uuid;
  console.log(`  复盘已创建 id=${reviewId} uuid=${uuid} aiStatus=${created.aiStatus}`);

  const ai = created.aiReviewResult || {};
  console.log('5. AI 复盘结果：');
  console.log(`  phase=${ai.progress?.phase} message=${ai.progress?.message}`);
  console.log(`  usedAiMode=${JSON.stringify(ai.usedAiMode)}`);
  console.log(`  usedAiModes=${JSON.stringify(ai.usedAiModes)}`);
  const holdings = created.holdings || [];
  for (const h of holdings) {
    console.log(`  ${h.stockCode} ${h.stockName} aiAnalysis=${h.aiAnalysis ? '已生成' : '空'} aiSuggestion=${h.aiSuggestion || ''}`);
  }

  const expected = { STOCK: '股票AI测评（多角色）', ETF: 'ETF AI测评（多角色）', CB: '可转债AI测评（多角色）' };
  const used = {};
  for (const m of Array.isArray(ai.usedAiModes) ? ai.usedAiModes : []) used[m.type] = m.modeName;
  const miss = Object.keys(expected).filter((t) => used[t] !== expected[t]);
  if (ai.progress?.phase === 'done' && !miss.length) {
    console.log('\n✅ 验证通过：三类型均调用了正确的 AI 模式');
  } else {
    console.log(`\n❌ 验证未完全通过：phase=${ai.progress?.phase} 缺失/不匹配=${JSON.stringify(miss)}`);
  }
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
