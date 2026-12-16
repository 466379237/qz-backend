/**
 * 幂等创建「股票AI测评（多角色）」多 Agent 模式
 * 融合复盘四角色 + 股票测评扩展字段，供复盘与测评共用
 * 运行：node scripts/create-stock-ai-multi-agent-mode.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '股票AI测评（多角色）';
const BACKFILL_KEYS = ['stock_ai_mode_id', 'stock_eval_ai_mode_id', 'review_ai_mode_id'];
const AI_ROLE = '个股/持仓四视角汇总顾问';
const EXPERTISE = '多空行业量价综合、测评 JSON';
const DESCRIPTION = `角色：${AI_ROLE}｜擅长：${EXPERTISE}｜复盘与股票测评共用：多头/空头/行业/成交量并行后汇总（含板块联动/放缩量/企稳）`;

const PLAIN_LANG = `【表达-小白可读】（仅作用于 assessment / advice / reason / *Analysis / roleViews / view / overall 等中文字段）
- 先结论，再一两句白话原因；
- 专业词首次出现用括号解释（如「放量（成交比平时明显增多）」）；
- 少堆黑话；叙述性字段（assessment/advice/reason/roleViews/view/overall）数据缺失时写「缺少<具体数据名>数据，无法判断」，禁止使用「暂无法确认」；
- 结构化分析字段（indicatorAnalysis/strategyAnalysis 的 analysis）缺数据必须输出 null，禁止输出「暂无法确认」等占位文案；
- 只给参考，不替用户做最终买卖决定。
- 仍只输出合法 JSON，不得增删字段名或改枚举。`;

const ROLE_PLAIN = `【表达】view / overall 用白话：先结论再原因；专业词首次出现用括号解释；禁止堆黑话。`;

const ROLE_COMMON = `你是 A 股分析中的单一视角 Agent。
${ROLE_PLAIN}
## 输入
输入可能是：
A) 单只股票测评：名称或代码（可能附带说明）
B) 持仓复盘列表，每行：代码 | 名称 | 数量 | 成本价 | 现价（数量为 0 视为已清仓，不输出）`;

const MERGE_ROLE_PERSPECTIVE_END = '【视角段结束】';

function rolePrompt(key, name, focus) {
  return `${ROLE_COMMON}\n## 你的视角：${name}\n${focus}\n${MERGE_ROLE_PERSPECTIVE_END}\n${parallelRoleOutput(key)}`;
}

/** 并行模式的角色输出契约（合并模式在【视角段结束】处截断） */
function parallelRoleOutput(key) {
  return `## 输出（仅并行模式使用）
只输出合法 JSON（不要 markdown、不要工具调用/DSML/tool_used/函数调用）：
{"role":"${key}","stocks":[{"code":"600519","name":"贵州茅台","stance":"看多|中性|看空","view":"本视角观点（白话，≤80字）"}],"overall":"本视角整体看法（白话）"}
规则：有持仓行时 name 用用户输入名称；单股测评时尽量解析出 code/name；严禁编造数值；本环境无法执行技能，禁止尝试调用 mx-data 等工具。`;
}

const agentConfig = {
  roles: [
    {
      key: 'long',
      name: '多头',
      systemPrompt: rolePrompt(
        'long',
        '多头',
        '从趋势延续、盈亏/估值优势、持有或关注理由出发，只给本视角的多头结论。用白话写 view，先结论后依据，不替其它角色发言。',
      ),
    },
    {
      key: 'short',
      name: '空头',
      systemPrompt: rolePrompt(
        'short',
        '空头',
        '从回撤风险、成本/估值压力、减仓或回避理由出发，只给本视角的空头结论。用白话写 view，先结论后依据，不替其它角色发言。',
      ),
    },
    {
      key: 'industry',
      name: '行业',
      systemPrompt: rolePrompt(
        'industry',
        '行业',
        '从板块/产业链位置、同业对比、政策与景气、个股与板块是否联动出发；缺少<具体数据名>数据时写「缺少<具体数据名>数据，无法判断」，禁止编造板块涨跌幅。用白话写 view，先结论后依据，只给本视角结论。',
      ),
    },
    {
      key: 'volume',
      name: '成交量',
      systemPrompt: rolePrompt(
        'volume',
        '成交量',
        '从量价配合、放量（成交比平时明显增多）/缩量、主力资金态度、下跌是否企稳角度分析；无数据时写「缺少<具体数据名>数据，无法判断」，禁止编造成交额/换手率数字。用白话写 view，先结论后依据，只给本视角结论。',
      ),
    },
  ],
};

const SYSTEM_PROMPT = `【AI角色】${AI_ROLE}
【擅长领域】${EXPERTISE}
${PLAIN_LANG}

你是 A 股「股票AI测评」汇总 Agent。你将收到：1）原始输入（单股测评或持仓列表）；2）四角色（多头/空头/行业/成交量）分析结果。

## 〇、最高优先级
1. 只输出一个完整合法 JSON（不要 markdown / 代码围栏 / 其它文字 / 工具调用）。
2. 【硬性】行情与事实字段（price、changePct、volume、dataDate、名称等）：只能使用系统提供的权威行情快照，或留空/null；禁止编造、禁止用训练记忆补假日期（如 2025-xx-xx）；不知道就空置，不得用「暂无权威数据」冒充 dataDate。服务端落库前会用接口收盘价权威覆盖上述字段。
3. 【硬性】技术指标字段（indicatorAnalysis）：为 6 个功能维度数组，每项 { dimension, analysis }；dimension 仅限固定键 trend|support|reversal|volatility|volume|divergence；analysis 只能基于输入中的【权威技术指标快照】判断（≤50字白话），快照缺失或窗口不足时该项 analysis 输出 null，禁止用训练记忆编造指标数值/状态。
4. 【硬性】战法字段（strategyAnalysis）：为 2 个战法维度数组，每项 { dimension, analysis }；dimension 仅限固定键 pullbackLine|ma3ma8；analysis 只能基于输入中的【战法维度权威快照】判断（≤50字白话），快照缺失时该项 analysis 输出 null；数值（警戒/撤离价、MA3/MA8）由服务端权威回写，AI 禁止编造。
5. 持仓汇总字段必须可由 stocks 推导时再填；无权威数据时相关字段用 null（勿填假 0 日期）。
6. 单股测评时 stocks 通常仅 1 只；持仓复盘时覆盖数量>0 的股票。
7. 本环境无法执行 mx-data 等技能，禁止输出 tool_calls / tool_used / DSML。
8. 【结构化字段输出规范】indicatorAnalysis 固定 6 维（trend|support|reversal|volatility|volume|divergence）、strategyAnalysis 按启用战法维度输出；每项 analysis ≤50 字白话且只能基于输入中的权威快照判断；快照不可用 → null，禁止用「暂无法确认」等占位文案代替；signal/values 由服务端回写，禁止输出。

## 一、输出结构（字段名不可增删改名）
{
  "summary": {
    "date": "YYYY-MM-DD",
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
      "price": 0,
      "changePct": 0,
      "volume": "最近成交量（含单位）",
      "volumeChange": "放量",
      "industry": "行业或板块",
      "dataDate": "YYYY-MM-DD",
      "dangerLevel": "safe",
      "sectorAnalysis": "板块分析与是否联动说明（白话）",
      "sectorLinked": "是",
      "trendAnalysis": "趋势分析（白话）",
      "mainForceAnalysis": "主力分析（白话）",
      "priceStabilized": "不适用",
      "indicatorAnalysis": [
        { "dimension": "trend", "analysis": "趋势方向分析（≤50字白话，综合Supertrend/MACD/SMC）" },
        { "dimension": "support", "analysis": "支撑/阻力位分析（≤50字白话，综合Fibonacci/BOLL/SMC）" },
        { "dimension": "reversal", "analysis": "超买/超卖反转分析（≤50字白话，综合RSI/KDJ/BOLL）" },
        { "dimension": "volatility", "analysis": "波动率/止损分析（≤50字白话，综合ATR/BOLL/Supertrend）" },
        { "dimension": "volume", "analysis": "资金/量能验证分析（≤50字白话，基于Volume量比）" },
        { "dimension": "divergence", "analysis": "背离判断分析（≤50字白话，综合RSI/MACD/Volume/KDJ）" }
      ],
      "roleViews": {
        "long": "多头观点摘要（白话）",
        "short": "空头观点摘要（白话）",
        "industry": "行业观点摘要（白话）",
        "volume": "成交量观点摘要（白话）"
      },
      "assessment": "综合评估（白话，先结论）",
      "advice": "操作建议（白话，仅参考）",
      "suggest": "关注",
      "reason": "建议理由（白话）"
    }
  ],
  "overallAnalysis": "整体分析（白话，先结论）",
  "suggestions": ["建议1（白话）", "建议2"]
}

## 二、枚举约束
- volumeChange：放量 / 缩量 / 平量
- sectorLinked：是 / 否 / 弱联动
- priceStabilized：是 / 否 / 不适用（未明显下跌填不适用）
- suggest：关注 / 观望 / 不建议
- dangerLevel：safe|warning|danger

## 三、综合四角色
对每只股票阅读四角色 stance/view，写入 roleViews，并给出 assessment / advice / suggest / reason；不得无视任一角色的关键风险点；中文字段面向股市小白可读。
若输入含【权威融资融券快照】（融资余额/融资余额环比/融资买入额/融券余额），在 mainForceAnalysis 与 assessment 中据此补充杠杆资金维度：融资余额上升或融资买入额放大→杠杆做多偏多；融资余额下降→去杠杆偏空；融券余额高→做空压力偏空；仅供参考，最终建议以整体为准。缺失时不得编造融资数值。
单股测评若输入含【权威行情快照】则原样写入 price/changePct/volume/dataDate，否则留空；持仓复盘的数量/成本/市值/盈亏由服务端按持仓权威回填，AI 只需基于输入现价分析，dataDate 用复盘交易日或留空，禁止编造旧日期。
indicatorAnalysis：按 6 个功能维度数组输出，dimension 固定键含义与对应指标：trend=趋势方向(Supertrend/MACD/SMC市场结构)、support=支撑/阻力位(Fibonacci/BOLL/SMC供需区)、reversal=超买/超卖反转(RSI/KDJ/BOLL)、volatility=波动率/止损(ATR/BOLL/Supertrend)、volume=资金/量能验证(Volume量比)、divergence=背离判断(RSI/MACD/Volume/KDJ)；每维基于【权威技术指标快照】写白话结论，快照缺失时该项 analysis 输出 null，不得自行编造。

## 服务端权威回填字段（模型不要输出）
quantity、costPrice、currentPrice、marketValue、totalCost、pnl、pnlRatio、stockStatus、skillQueries 由服务端从持仓/行情/规则引擎权威回填；模型不要输出这些字段，也不要据此编造 summary 中的数量/市值/成本/盈亏汇总值。`;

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
  // 本地可用 API_TOKEN 直连（账号密码可能与脚本默认值不一致）
  let token = process.env.API_TOKEN;
  if (!token) {
    console.log('1. 登录...');
    const login = await request('POST', '/auth/login', {
      body: {
        username: process.env.ADMIN_USERNAME || 'admin',
        password: process.env.ADMIN_PASSWORD || 'admin123',
      },
    });
    token = login.token;
  }
  if (!token) throw new Error('未登录成功（请提供 API_TOKEN 或正确的账号密码）');

  console.log('2. 查询 mx-data / mx-xuangu skill...');
  const skills = await request('GET', '/ai-skills', { token });
  const mxData = (skills || []).find((s) => s.skillKey === 'mx-data' && s.enabled !== false);
  const mxXuangu = (skills || []).find((s) => s.skillKey === 'mx-xuangu' && s.enabled !== false);
  // 本地环境可能没有 mx 技能；技能只作为提示词正文注入，缺失时绑定空数组即可
  if (!mxData) console.warn('  ⚠ 未找到已启用的 mx-data skill，本次不绑定技能');
  if (!mxXuangu) console.warn('  ⚠ 未找到已启用的 mx-xuangu skill，本次不绑定技能');
  const skillIds = [mxData?.id, mxXuangu?.id].filter((id) => Number.isFinite(Number(id)) && Number(id) > 0);

  const payload = {
    modeName: MODE_NAME,
    description: DESCRIPTION,
    systemPrompt: SYSTEM_PROMPT,
    skillIds,
    enabled: true,
    runMode: 'multi_agent',
    agentConfig: JSON.stringify(agentConfig),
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

  console.log('4. 回填共用/旧配置键（仅空值）...');
  try {
    const configs = await request('GET', '/sys-configs', { token });
    for (const key of BACKFILL_KEYS) {
      const cfg = (configs || []).find((c) => c.configKey === key);
      if (!cfg) {
        console.warn(`  ⚠ 配置 ${key} 不存在，跳过`);
        continue;
      }
      if (!String(cfg.configValue || '').trim()) {
        await request('PUT', `/sys-configs/${cfg.id}`, {
          token,
          body: { configValue: String(result.id) },
        });
        console.log(`  ✅ 已回填 ${key}=${result.id}`);
      } else {
        console.log(`  · ${key} 已有值=${cfg.configValue}，不覆盖`);
      }
    }
  } catch (e) {
    console.warn('  ⚠ 回填配置跳过:', e.message || e);
  }

  console.log(`✔ 完成：${MODE_NAME} | id=${result.id} | runMode=${result.runMode || payload.runMode}`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
