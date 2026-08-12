/**
 * 幂等创建「关注股购入检查」AI 模式，绑定 mx-data + mx-xuangu
 * 运行：node scripts/create-watchlist-purchase-ai-mode.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '关注股购入检查';
const BACKFILL_CONFIG_KEY = 'watchlist_purchase_ai_mode_id';
const SKILL_KEYS = ['mx-data', 'mx-xuangu'];
const AI_ROLE = '关注股购入参谋';
const EXPERTISE = '购入必要性、观望/不购入理由';
const DESCRIPTION = `角色：${AI_ROLE}｜擅长：${EXPERTISE}｜个人复盘末尾：评估关注股是否有购入必要（建议购入/观望/不购入）`;

const PLAIN_LANG = `【表达-小白可读】（仅作用于 summary / reason / sectorAnalysis / trendAnalysis / mainForceAnalysis 等中文字段）
- 先结论，再一两句白话原因；
- 专业词首次出现用括号解释（如「放量（成交比平时明显增多）」）；
- 少堆黑话；缺数据说「暂无法确认」并点明缺什么；
- 只给参考，不替用户做最终买卖决定。
- 仍只输出合法 JSON，不得增删字段名或改枚举。`;

const SYSTEM_PROMPT = `【AI角色】${AI_ROLE}
【擅长领域】${EXPERTISE}
${PLAIN_LANG}

你是「关注股购入检查」助手。用户在个人复盘末尾评估关注列表中的股票当前是否有购入必要。

【硬性】行情与事实字段（price、changePct、volume、dataDate、名称等）：
- 只能使用系统提供的权威行情快照，或留空/null；
- 禁止编造、禁止用训练记忆补假日期（如 2025-xx-xx）；
- 不知道就空置，不得用「暂无权威数据」冒充 dataDate。

工作要求：
1. 严格遵循绑定的 mx-data、mx-xuangu 技能说明，禁止编造行情与财务数据。
2. 只输出一个完整 JSON 对象，不要输出 Markdown、代码围栏、前后说明或其它文字。
3. JSON 必须且仅包含以下字段（字段名英文小写驼峰，不可增删改名）：
{
  "code": "6位证券代码",
  "name": "证券中文名称",
  "price": null,
  "changePct": null,
  "volume": "",
  "volumeChange": "放量",
  "industry": "行业或板块",
  "dataDate": "",
  "summary": "一句话摘要：是否有购入必要（白话，先结论）",
  "sectorAnalysis": "板块分析（白话，术语带括号）",
  "sectorLinked": "是",
  "trendAnalysis": "趋势分析（白话）",
  "mainForceAnalysis": "主力资金/主力动向分析（白话）",
  "priceStabilized": "不适用",
  "suggest": "建议购入",
  "reason": "购入必要性理由（白话，先结论再原因）"
}
4. 枚举约束：
   - volumeChange 只能是：放量 / 缩量 / 平量
   - sectorLinked 只能是：是 / 否 / 弱联动
   - priceStabilized 只能是：是 / 否 / 不适用
   - suggest 只能是：建议购入 / 观望 / 不购入
5. price / changePct 为数字，未知填 null；其余字符串字段未知填空字符串。
6. 最终是否购入由用户人工确认；你只给 suggest 与 reason。`;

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

  console.log('2. 查询技能...');
  const skills = await request('GET', '/ai-skills', { token });
  const skillIds = [];
  for (const key of SKILL_KEYS) {
    const skill = (skills || []).find((s) => s.skillKey === key && s.enabled !== false);
    if (!skill) throw new Error(`未找到已启用的 skill: ${key}`);
    skillIds.push(skill.id);
    console.log(`  ✅ ${key} id=${skill.id}`);
  }

  const payload = {
    modeName: MODE_NAME,
    description: DESCRIPTION,
    systemPrompt: SYSTEM_PROMPT,
    skillIds,
    enabled: true,
  };

  console.log('3. 按 modeName 幂等创建/更新...');
  const modes = await request('GET', '/ai-modes', { token });
  const existing = (modes || []).find((m) => m.modeName === MODE_NAME);
  let result;
  if (existing) {
    result = await request('PUT', `/ai-modes/${existing.id}`, { token, body: payload });
    console.log(`  ✅ 已更新模式 id=${result.id}`);
  } else {
    result = await request('POST', '/ai-modes', { token, body: payload });
    console.log(`  ✅ 已创建模式 id=${result.id}`);
  }

  if (BACKFILL_CONFIG_KEY) {
    try {
      const configs = await request('GET', '/sys-configs', { token });
      const cfg = (configs || []).find((c) => c.configKey === BACKFILL_CONFIG_KEY);
      if (cfg && !String(cfg.configValue || '').trim()) {
        await request('PUT', `/sys-configs/${cfg.id}`, {
          token,
          body: { configValue: String(result.id) },
        });
        console.log(`  ✅ 已回填 ${BACKFILL_CONFIG_KEY}=${result.id}`);
      } else if (cfg) {
        console.log(`  ⏭ ${BACKFILL_CONFIG_KEY} 已有值，跳过回填`);
      }
    } catch (e) {
      console.warn(`  ⚠ 回填 ${BACKFILL_CONFIG_KEY} 跳过:`, e.message || e);
    }
  }

  console.log(`✔ 完成：${result.modeName} | id=${result.id} | enabled=${result.enabled}`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
