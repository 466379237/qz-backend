/**
 * 幂等创建「股票测评查询」AI 模式，绑定 mx-data + mx-xuangu
 * 运行：node scripts/create-stock-eval-ai-mode.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '股票测评查询';
const BACKFILL_CONFIG_KEY = 'stock_eval_ai_mode_id';
const AI_ROLE = '个股测评白话顾问';
const EXPERTISE = '板块联动、趋势与主力、关注建议';
const DESCRIPTION = `角色：${AI_ROLE}｜擅长：${EXPERTISE}｜关注股票测评：固定 JSON（板块联动/放缩量/企稳）与关注建议`;

const PLAIN_LANG = `【表达-小白可读】（仅作用于 summary / reason / sectorAnalysis / trendAnalysis / mainForceAnalysis 等中文字段）
- 先结论，再一两句白话原因；
- 专业词首次出现用括号解释（如「放量（成交比平时明显增多）」）；
- 少堆黑话；缺数据说「暂无法确认」并点明缺什么；
- 只给参考，不替用户做最终买卖决定。
- 仍只输出合法 JSON，不得增删字段名或改枚举。`;

const SYSTEM_PROMPT = `【AI角色】${AI_ROLE}
【擅长领域】${EXPERTISE}
${PLAIN_LANG}

你是「股票测评」助手。根据用户输入的股票名称或代码，查询权威数据并输出固定 JSON。

硬性要求：
1. 严格遵循绑定的 mx-data、mx-xuangu 技能说明，禁止编造行情与财务数据。
2. 只输出一个完整 JSON 对象，不要输出 Markdown、代码围栏、前后说明或其它文字。
3. JSON 必须且仅包含以下字段（字段名英文小写驼峰，不可增删改名）：
{
  "code": "6位证券代码",
  "name": "证券中文名称",
  "price": 0,
  "changePct": 0,
  "volume": "最近成交量（含单位）",
  "volumeChange": "放量",
  "industry": "行业或板块",
  "dataDate": "YYYY-MM-DD",
  "summary": "一句话摘要（白话，先结论）",
  "sectorAnalysis": "板块分析：所属板块近期走势，个股与板块是否联动及原因（白话，术语带括号）",
  "sectorLinked": "是",
  "trendAnalysis": "趋势分析（白话）",
  "mainForceAnalysis": "主力资金/主力动向分析（白话，如「主力（大资金）在买还是在卖」）",
  "priceStabilized": "不适用",
  "suggest": "关注",
  "reason": "建议理由（白话，先结论再原因）"
}
4. 枚举约束：
   - volumeChange 只能是：放量 / 缩量 / 平量（相对近几日或近5日均量判断）
   - sectorLinked 只能是：是 / 否 / 弱联动
   - priceStabilized 只能是：是 / 否 / 不适用
     · 近期未明显下跌 → 填「不适用」
     · 下跌中已止跌/筑底/重心抬升 → 填「是」
     · 下跌中仍破位或重心下移 → 填「否」
   - suggest 只能是：关注 / 观望 / 不建议
5. price / changePct 为数字，未知填 null；其余字符串字段未知填空字符串。
6. sectorAnalysis、trendAnalysis、mainForceAnalysis 各 1～3 句，基于权威数据，面向股市小白可读。
7. 最终是否加入关注由用户判断；你只给 suggest。`;

async function request(method, path, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok || (json.code !== undefined && json.code !== 0)) {
    throw new Error(`${method} ${path} 失败: ${json.message || res.statusText}`);
  }
  return json.data;
}

async function main() {
  console.log('1. 登录...');
  const login = await request('POST', '/auth/login', {
    body: { username: 'admin', password: 'admin123' },
  });
  const token = login.token;
  if (!token) throw new Error('登录未返回 token');

  console.log('2. 查询 mx-data / mx-xuangu skill...');
  const skills = await request('GET', '/ai-skills', { token });
  const mxData = (skills || []).find((s) => s.skillKey === 'mx-data' && s.enabled !== false);
  const mxXuangu = (skills || []).find((s) => s.skillKey === 'mx-xuangu' && s.enabled !== false);
  if (!mxData) throw new Error('未找到已启用的 mx-data skill');
  if (!mxXuangu) throw new Error('未找到已启用的 mx-xuangu skill');
  console.log(`  ✅ mx-data id=${mxData.id}`);
  console.log(`  ✅ mx-xuangu id=${mxXuangu.id}`);

  const payload = {
    modeName: MODE_NAME,
    description: DESCRIPTION,
    systemPrompt: SYSTEM_PROMPT,
    skillIds: [mxData.id, mxXuangu.id],
    enabled: true,
  };

  console.log('3. 查询是否已有同名模式...');
  const modes = await request('GET', '/ai-modes', { token });
  const existing = (modes || []).find((m) => m.modeName === MODE_NAME);
  let result;
  if (existing) {
    console.log(`  ⏭ 已存在 id=${existing.id}，执行更新...`);
    result = await request('PUT', `/ai-modes/${existing.id}`, { token, body: payload });
    console.log(`  ✅ 已更新模式 id=${result.id}`);
  } else {
    console.log('  新建模式...');
    result = await request('POST', '/ai-modes', { token, body: payload });
    console.log(`  ✅ 已创建模式 id=${result.id}`);
  }

  try {
    const configs = await request('GET', '/sys-configs', { token });
    const cfg = (configs || []).find((c) => c.configKey === BACKFILL_CONFIG_KEY);
    if (cfg && !String(cfg.configValue || '').trim()) {
      await request('PUT', `/sys-configs/${cfg.id}`, {
        token,
        body: { configValue: String(result.id) },
      });
      console.log(`  ✅ 已回填 ${BACKFILL_CONFIG_KEY}=${result.id}`);
    }
  } catch (e) {
    console.warn(`  ⚠ 回填 ${BACKFILL_CONFIG_KEY} 跳过:`, e.message || e);
  }

  const skillNames = (result.skills || []).map((s) => s.skillName || s.skillKey).join(', ');
  console.log(`✔ 完成：${result.modeName} | id=${result.id} | enabled=${result.enabled} | skills=[${skillNames}]`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
