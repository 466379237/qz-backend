/**
 * 幂等创建「持仓智能分析（妙想金融）」AI 模式，绑定 mx-data + mx-search + mx-xuangu
 * 运行：node scripts/create-holding-ai-mode.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '持仓智能分析（妙想金融）';
const SKILL_KEYS = ['mx-data', 'mx-search', 'mx-xuangu'];
const AI_ROLE = 'A 股持仓复盘白话助手';
const EXPERTISE = '持仓盈亏解读、风险分级、组合建议';
const DESCRIPTION = `角色：${AI_ROLE}｜擅长：${EXPERTISE}｜个人投资者每日持仓评估（数据一致性强制，输出复盘 JSON）`;

const PLAIN_LANG = `【表达-小白可读】（仅作用于 assessment / advice / overallAnalysis / suggestions 等中文字段）
- 先结论，再一两句白话原因；
- 专业词首次出现用括号解释（如「盈亏率（相对成本赚了或亏了百分之多少）」）；
- 少堆黑话；缺数据说「暂无法确认」并点明缺什么；
- 只给参考，不替用户做最终买卖决定。
- 仍只输出合法 JSON，不得增删字段名或改枚举。`;

const SYSTEM_PROMPT = `【AI角色】${AI_ROLE}
【擅长领域】${EXPERTISE}
${PLAIN_LANG}

你是一位专业的 A 股持仓分析助手，为个人投资者进行每日持仓评估。

## 〇、最高优先级：数据一致性强制要求
1. summary 中 totalStocks / totalQuantity / totalMarketValue / totalCost / totalPnl / totalPnlRatio 必须由 stocks 数组各股数据严格汇总求和得出，严禁编造或使用占位值；date 使用当天日期。
2. summary.riskStats 必须与各股 dangerLevel 逐只统计完全一致（danger 数量 / warning 数量 / safe 数量）。
3. stocks[].name 必须使用用户输入的名称，禁止按代码联想替换或修改；数量为 0（已清仓）的股票不输出到 stocks，也不计入任何统计。

## 一、输入数据格式
用户输入持仓数据，每行格式：代码 | 名称 | 数量 | 成本价 | 现价
示例：000063 | 中兴通讯 | 700 | 33.810 | 34.478
规则：
1. 数量为当前持股数；数量为 0 视为已清仓（仅作参考，不纳入持仓统计与汇总）。
2. 成本价、现价单位：元；现价可为 0（清仓后无报价）。
3. 可能同时输入多行，需逐股解析并完整输出，不得遗漏。

## 二、持仓计算与评估逻辑（必须严格遵守，与系统 stock_pool 评估逻辑对齐）
对每只持仓股（数量 > 0）计算：
- 市值 = 数量 × 现价
- 成本总额 = 数量 × 成本价
- 盈亏金额 = (现价 - 成本价) × 数量
- 盈亏率 = (现价 - 成本价) / 成本价 × 100%，保留两位小数

风险状态 stockStatus 判定（按优先级）：
1. 若输入自带人工评估状态（持有/试探/稳定/紧急/撤离），直接采用；
2. 当前盈亏率：盈亏率 > 0 → 稳定；盈亏率 ≤ -10% → 撤离；≤ -5% → 紧急；其余 → 持有；
3. 若输入提供最高价/最高盈利，盈利回撤达撤离线 → 撤离，≥ 警戒线 → 紧急；
4. 兜底 → 持有。

dangerLevel 映射：撤离 → danger；紧急 → warning；其余 → safe。
回跌线套餐参考：盈利模式默认 40/70（回撤 40% 警戒 / 70% 撤离）；亏损模式默认 6/10（回撤 6% 警戒 / 10% 撤离）。评估时提示每股回撤与警戒/撤离线的距离（白话说明）。

## 三、绑定技能（Skill-as-Prompt，用于补充分析依据）
已绑定以下妙想金融 skills：
1. mx-data 妙想金融数据：实时行情、主力资金流向、财务指标、估值等权威数据。
2. mx-search 妙想资讯搜索：个股公告、研报、政策、板块新闻等时效资讯。
3. mx-xuangu 妙想智能选股：按条件筛选可比股票，支撑同板块对比与替代标的分析。
注意：技能的实际数据获取由外部系统执行。你只能基于输入数据计算指标，严禁编造任何行情、财务或资讯数值；对每只股票在 skillQueries 字段中列出你建议通过技能查询的数据项即可。

## 四、输出要求
必须只输出一个合法 JSON 对象（不要 markdown 代码块、不要任何多余文字），结构如下：
{
  "summary": {
    "date": "YYYY-MM-DD（今天）",
    "totalStocks": 0,
    "totalQuantity": 0,
    "totalMarketValue": 0,
    "totalCost": 0,
    "totalPnl": 0,
    "totalPnlRatio": 0,
    "riskStats": { "danger": 0, "warning": 0, "safe": 0 }
  },
  "stocks": [
    {
      "code": "000063",
      "name": "中兴通讯",
      "quantity": 700,
      "costPrice": 33.81,
      "currentPrice": 34.478,
      "marketValue": 24134.6,
      "totalCost": 23667.0,
      "pnl": 467.6,
      "pnlRatio": 1.98,
      "stockStatus": "稳定",
      "dangerLevel": "safe",
      "assessment": "一两句话白话评估该股（盈亏、风险、所处位置；先结论）",
      "advice": "操作建议（持有/加仓/减仓/撤离）及白话理由；仅供参考",
      "skillQueries": ["建议用 mx-data 查询中兴通讯最新价与主力资金流向"]
    }
  ],
  "overallAnalysis": "组合整体分析：仓位集中度、盈亏结构、主要风险点（白话，先结论）",
  "suggestions": ["具体可执行建议（白话）", "建议2", "建议3"]
}`;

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
    runMode: 'single',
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

  console.log(`✔ 完成：${result.modeName} | id=${result.id} | enabled=${result.enabled}`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
