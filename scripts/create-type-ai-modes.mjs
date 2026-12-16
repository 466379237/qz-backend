/**
 * 幂等创建「ETF AI测评（多角色）」与「可转债AI测评（多角色）」多 Agent 模式
 * 复盘 AI 分析按证券类型分流：股票/ETF/可转债各用各自模式（逐股分析）
 * 运行：node scripts/create-type-ai-modes.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';

/** 各类型的模式名与回填配置键 */
const TYPES = [
  {
    type: 'ETF',
    modeName: 'ETF AI测评（多角色）',
    backfillKey: 'etf_ai_mode_id',
    aiRole: 'ETF/基金测评顾问',
    expertise: '跟踪指数与板块联动、流动性、网格区间、溢价折价',
    description: '角色：ETF/基金测评顾问｜擅长：跟踪指数与板块联动、流动性、网格区间、溢价折价｜多角色并行后汇总',
    roleFocus: {
      long: '从跟踪指数/板块景气、趋势延续、网格或定投逻辑、资金份额流入出发，只给本视角的多头结论。用白话写 view，先结论后依据，不替其它角色发言。',
      short: '从流动性不足、溢价/折价、回撤风险、跟踪误差出发，只给本视角的空头结论。用白话写 view，先结论后依据，不替其它角色发言。',
      industry: '从 ETF 所跟踪指数/板块走势、行业政策与景气、ETF 与板块联动性出发；缺少<具体数据名>数据时写「缺少<具体数据名>数据，无法判断」，禁止编造指数涨跌幅。用白话写 view，先结论后依据，只给本视角结论。',
      volume: '从量能、流动性、换手、资金份额变化角度分析；无数据时写「缺少<具体数据名>数据，无法判断」，禁止编造成交额/份额数字。用白话写 view，先结论后依据，只给本视角结论。',
    },
    systemPromptExt: `【类型要点】标的为 ETF（交易所交易基金），复盘关注：跟踪指数与板块联动、成交量/流动性、网格区间、溢价折价。无权威数据（溢价率/份额等）时禁止编造，说明需查询项。`,
  },
  {
    type: 'CB',
    modeName: '可转债AI测评（多角色）',
    backfillKey: 'cb_ai_mode_id',
    aiRole: '可转债测评顾问',
    expertise: '价格区间（面值/强赎线）、溢价率、正股联动、网格博弈',
    description: '角色：可转债测评顾问｜擅长：价格区间（面值/强赎线）、溢价率、正股联动、网格博弈｜多角色并行后汇总',
    roleFocus: {
      long: '从价格低于面值/强赎线、正股上涨预期、条款博弈（下修/回售）出发，只给本视角的多头结论。用白话写 view，先结论后依据，不替其它角色发言。',
      short: '从强赎风险、溢价率过高、正股下跌拖累、回售压力出发，只给本视角的空头结论。用白话写 view，先结论后依据，不替其它角色发言。',
      industry: '从正股及其行业走势、板块景气与联动出发；缺少<具体数据名>数据时写「缺少<具体数据名>数据，无法判断」，禁止编造正股涨跌幅。用白话写 view，先结论后依据，只给本视角结论。',
      volume: '从转债成交量/换手、市场情绪角度分析；无数据时写「缺少<具体数据名>数据，无法判断」，禁止编造成交额/换手率数字。用白话写 view，先结论后依据，只给本视角结论。',
    },
    systemPromptExt: `【类型要点】标的是可转债（债券类），复盘关注：价格区间（面值/强赎线）、溢价率、正股联动、网格博弈。溢价率/强赎线/正股价格等无权威数据时禁止编造，说明需查询项。`,
  },
];

const PLAIN_LANG = `【表达-小白可读】（仅作用于 assessment / advice / reason / *Analysis / roleViews / view / overall 等中文字段）
- 先结论，再一两句白话原因；
- 专业词首次出现用括号解释（如「溢价（交易价高于面值的部分）」）；
- 少堆黑话；叙述性字段（assessment/advice/reason/roleViews/view/overall）数据缺失时写「缺少<具体数据名>数据，无法判断」，禁止使用「暂无法确认」；
- 结构化分析字段（indicatorAnalysis/strategyAnalysis 的 analysis）缺数据必须输出 null，禁止输出「暂无法确认」等占位文案；
- 只给参考，不替用户做最终买卖决定。
- 仍只输出合法 JSON，不得增删字段名或改枚举。`;

const ROLE_PLAIN = `【表达】view / overall 用白话：先结论再原因；专业词首次出现用括号解释；禁止堆黑话。`;

const ROLE_COMMON = `你是 A 股分析中的单一视角 Agent。
${ROLE_PLAIN}
## 输入
输入可能是：
A) 单只标的测评：名称或代码（可能附带说明）
B) 持仓复盘列表，每行：代码 | 名称 | 数量 | 成本价 | 现价（数量为 0 视为已清仓，不输出）`;

function rolePrompt(key, name, focus) {
  return `${ROLE_COMMON}\n## 你的视角：${name}\n${focus}\n【视角段结束】\n${parallelRoleOutput(key)}`;
}

/** 并行模式的角色输出契约（合并模式在【视角段结束】处截断） */
function parallelRoleOutput(key) {
  return `## 输出（仅并行模式使用）
只输出合法 JSON（不要 markdown、不要工具调用/DSML/tool_used/函数调用）：
{"role":"${key}","stocks":[{"code":"600519","name":"贵州茅台","stance":"看多|中性|看空","view":"本视角观点（白话，≤80字）"}],"overall":"本视角整体看法（白话）"}
规则：有持仓行时 name 用用户输入名称；单股测评时尽量解析出 code/name；严禁编造数值；本环境无法执行技能，禁止尝试调用 mx-data 等工具。`;
}

/** 按类型生成四角色配置 */
function buildAgentConfig(typeDef) {
  return {
    roles: [
      { key: 'long', name: '多头', systemPrompt: rolePrompt('long', '多头', typeDef.roleFocus.long) },
      { key: 'short', name: '空头', systemPrompt: rolePrompt('short', '空头', typeDef.roleFocus.short) },
      { key: 'industry', name: '行业', systemPrompt: rolePrompt('industry', '行业', typeDef.roleFocus.industry) },
      { key: 'volume', name: '成交量', systemPrompt: rolePrompt('volume', '成交量', typeDef.roleFocus.volume) },
    ],
  };
}

/** 汇总 Agent 系统提示词（输出结构固定，前端展示复用 AiStockAssessmentPanel） */
const SYSTEM_PROMPT_TEMPLATE = `【AI角色】{{AI_ROLE}}
【擅长领域】{{EXPERTISE}}
${PLAIN_LANG}

你是 A 股「证券AI测评」汇总 Agent。你将收到：1）原始输入（单标的测评或持仓列表）；2）四角色（多头/空头/行业/成交量）分析结果。

## 〇、最高优先级
1. 只输出一个完整合法 JSON（不要 markdown / 代码围栏 / 其它文字 / 工具调用）。
2. 【硬性】行情与事实字段（price、changePct、volume、dataDate、名称等）：只能使用系统提供的权威行情快照，或留空/null；禁止编造、禁止用训练记忆补假日期（如 2025-xx-xx）；不知道就空置，不得用「暂无权威数据」冒充 dataDate。服务端落库前会用接口收盘价权威覆盖上述字段。
3. 【硬性】技术指标字段（indicatorAnalysis）：为 6 个功能维度数组，每项 { dimension, analysis }；dimension 仅限固定键 trend|support|reversal|volatility|volume|divergence；analysis 只能基于输入中的【权威技术指标快照】判断（≤50字白话），快照缺失或窗口不足时该项 analysis 输出 null，禁止用训练记忆编造指标数值/状态。
4. 【硬性】战法字段（strategyAnalysis）：为 2 个战法维度数组，每项 { dimension, analysis }；dimension 仅限固定键 pullbackLine|ma3ma8；analysis 只能基于输入中的【战法维度权威快照】判断（≤50字白话），快照缺失时该项 analysis 输出 null；数值（警戒/撤离价、MA3/MA8）由服务端权威回写，AI 禁止编造。
5. 持仓汇总字段必须可由 stocks 推导时再填；无权威数据时相关字段用 null（勿填假 0 日期）。
6. 单标的测评时 stocks 通常仅 1 只；持仓复盘时覆盖数量>0 的标的。
7. 本环境无法执行 mx-data 等技能，禁止输出 tool_calls / tool_used / DSML。
8. 【结构化字段输出规范】indicatorAnalysis 固定 6 维（trend|support|reversal|volatility|volume|divergence）、strategyAnalysis 按启用战法维度输出；每项 analysis ≤50 字白话且只能基于输入中的权威快照判断；快照不可用 → null，禁止用「暂无法确认」等占位文案代替；signal/values 由服务端回写，禁止输出。
{{TYPE_POINT}}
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
      "strategyAnalysis": [
        { "dimension": "pullbackLine", "analysis": "回跌线套餐分析（≤50字白话，基于警戒/撤离线状态）" },
        { "dimension": "ma3ma8", "analysis": "38战法分析（≤50字白话，基于MA3/MA8交叉状态）" }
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
对每只标的阅读四角色 stance/view，写入 roleViews，并给出 assessment / advice / suggest / reason；不得无视任一角色的关键风险点；中文字段面向股市小白可读。
单标的测评若输入含【权威行情快照】则原样写入 price/changePct/volume/dataDate，否则留空；持仓复盘的数量/成本/市值/盈亏由服务端按持仓权威回填，AI 只需基于输入现价分析，dataDate 用复盘交易日或留空，禁止编造旧日期。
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

  for (const typeDef of TYPES) {
    console.log(`\n3. 处理模式「${typeDef.modeName}」...`);
    const agentConfig = buildAgentConfig(typeDef);
    const payload = {
      modeName: typeDef.modeName,
      description: typeDef.description,
      systemPrompt: SYSTEM_PROMPT_TEMPLATE
        .replace('{{AI_ROLE}}', typeDef.aiRole)
        .replace('{{EXPERTISE}}', typeDef.expertise)
        .replace('{{TYPE_POINT}}', typeDef.systemPromptExt),
      skillIds,
      enabled: true,
      runMode: 'multi_agent',
      agentConfig: JSON.stringify(agentConfig),
    };

    const modes = await request('GET', '/ai-modes', { token });
    const existing = (modes || []).find((m) => m.modeName === typeDef.modeName);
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

    console.log(`4. 回填配置键 ${typeDef.backfillKey}（仅空值）...`);
    try {
      const configs = await request('GET', '/sys-configs', { token });
      const cfg = (configs || []).find((c) => c.configKey === typeDef.backfillKey);
      if (!cfg) {
        console.warn(`  ⚠ 配置 ${typeDef.backfillKey} 不存在，请先运行迁移`);
        continue;
      }
      if (!String(cfg.configValue || '').trim()) {
        await request('PUT', `/sys-configs/${cfg.id}`, {
          token,
          body: { configValue: String(result.id) },
        });
        console.log(`  ✅ 已回填 ${typeDef.backfillKey}=${result.id}`);
      } else {
        console.log(`  · ${typeDef.backfillKey} 已有值=${cfg.configValue}，不覆盖`);
      }
    } catch (e) {
      console.warn('  ⚠ 回填配置跳过:', e.message || e);
    }
  }

  console.log('\n✔ 完成：ETF / 可转债多 Agent 模式已就绪');
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
