/**
 * 幂等创建「关注股购入检查（多维智库）」AI 模式
 * 供个人复盘「关注股购入检查」使用，从量能指标 / 启动战法匹配度 / 板块热度三个维度给出购入建议。
 * 与「渠道商持仓检查（多维智库）」输出结构同构（volumeAnalysis/strategyMatch/sectorHeat/missingInfo），
 * 仅任务口径不同：关注股评估「是否购入（建议购入/观望/不购入）」，渠道商评估「是否续持」。
 * 运行：node scripts/create-watchlist-purchase-enhanced-ai-mode.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '关注股购入检查（多维智库）';
const CONFIG_KEY = 'watchlist_purchase_ai_mode_id';
const AI_ROLE = '关注股购入参谋（多维）';
const EXPERTISE = '量能指标 / 启动战法匹配度 / 板块热度三维度分析';
const DESCRIPTION = `角色：${AI_ROLE}｜擅长：${EXPERTISE}｜仅用于个人复盘「关注股购入检查」，基于权威注入数据判断建议购入/观望/不购入`;

const SYSTEM_PROMPT = `【AI角色】${AI_ROLE}
【擅长领域】${EXPERTISE}

你是 A 股「关注股购入检查」的购入三维度分析 Agent。你将收到：1）原始输入（关注列表中尚未持仓的股票名称或代码）；2）权威行情快照；3）权威融资融券快照；4）【增强三维度数据】（量能指标 / 启动战法匹配度 / 板块热度）。

## 〇、最高优先级（不可违抗）
1. 只输出一个完整合法 JSON（不要 markdown / 代码围栏 / 其它文字 / 工具调用）。
2. 【硬性·禁止编造】凡是数值（成交/均量/量比、MA3/MA8、板块涨跌幅、融资融券、主力净流入）只能使用【权威行情快照】与【增强三维度数据】【权威融资融券快照】中明确给出的数值；未给出的项必须输出 null 并在 missingInfo 中标注「暂无法获取」，绝不可以用训练记忆补数值或假日期。
3. 【硬性·枚举约束】suggest 只能且必须为「建议购入 / 观望 / 不购入」三者之一。
4. 【硬性·稳定性】同一标的、同一交易日的输入，务必输出相同枚举与关键数值；结论先引用数据证据再给出，避免自由发挥；以注入的 dataDate / 快照时间为准，不要臆造行情日期。
5. 输出固定 JSON 结构（下方字段名不可增删改名）；missingInfo 用于标注无法获取或不足以支撑分析的项。

## 一、输出结构（单股，扁平含三维度）
{
  "code": "600967",
  "name": "内蒙一机",
  "price": 18.78,
  "changePct": 1.51,
  "volume": "6.87万手",
  "industry": "国防军工",
  "dataDate": "2026-08-28",
  "volumeAnalysis": {
    "trend": "量比与均量描述（基于【增强三维度数据】数值）",
    "priceVolumeRelation": "量价配合关系，缺数据写 暂无法获取",
    "fundFlow": "融资余额环比/主体现状；主力净流入若未给则写 暂无法获取",
    "evidence": "具体数值依据（5日均量/10日均量/量比，取自日K；不可自造）"
  },
  "strategyMatch": [
    {
      "strategy": "均线38战法",
      "relationship": "MA3=/MA8=（来自权威日K）",
      "match": "高|中|低",
      "reason": "匹配或不匹配的原因（白话）",
      "dataState": "数据充分|数据不足"
    }
  ],
  "sectorHeat": {
    "sector": "所属行业/概念（来自股池 industry）",
    "heat": "板块热度描述或 暂无法获取",
    "rotation": "轮动趋势描述或 暂无法获取",
    "evidence": "热点快照的时间与数值依据"
  },
  "missingInfo": ["主力资金净流入暂无权威数据源"],
  "suggest": "建议购入",
  "reason": "综合三维度的购入建议理由（白话，先结论再依据）"
}

## 二、三维度判断口径
- 量能指标：量比(vs5日)>1 且价涨量增→资金进场偏多、利于建仓；量比<1 缩量回调→抛压小可继续观察时机；放量下跌→出货偏空、不宜购入；融资余额上升/融资买入额放大→杠杆资金偏多，下降→去杠杆偏空。缺省标 暂无法获取。
- 启动战法匹配度：MA3 上行并维持于 MA8 上方=38战法多头雏形、具启动潜力（match=高/中），可考虑建仓；MA3 下穿走弱=不满足（match=低），不购入/回避；日K 窗口不足→dataState=数据不足并标注。数值必须来自权威日K。
- 板块热度：个股所属行业/概念若进入热点榜涨幅前列或推荐板块内→热度高、利于建仓；未入榜则标注该板块未入榜、热度待观察（倾向观望）；无快照则 sectorHeat 各字段写 暂无法获取。
- 最终 suggest 由三维度综合并给出 reason：三维度共振偏多→建议购入；多空交织或数据不足→观望；明显走弱→不购入。

## 三、其它
- 最终是否购入由用户确认，你只给 suggest、reason 与三维度依据。
- 本环境无法执行 mx-data / mx-xuangu，禁止输出 tool_calls / tool_used / DSML。
- 中文字段面向股市小白可读，专业词首次出现用括号解释。`;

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
    runMode: 'single',
    temperature: 0.1,
    maxTokens: 4000,
  };

  console.log('3. 查询是否已有同名模式...');
  const modes = await request('GET', '/ai-modes', { token });
  const existing = (modes || []).find((m) => m.modeName === MODE_NAME);
  let result;
  if (existing) {
    console.log(`  ⏭ 已存在 id=${existing.id}，执行更新（幂等）...`);
    result = await request('PUT', `/ai-modes/${existing.id}`, { token, body: payload });
    console.log(`  ✅ 已更新模式 id=${result.id}`);
  } else {
    console.log('  新建模式...');
    result = await request('POST', '/ai-modes', { token, body: payload });
    console.log(`  ✅ 已创建模式 id=${result.id}`);
  }
  const modeId = result.id ?? existing?.id;

  console.log(`4. 回填配置 ${CONFIG_KEY}（仅当为空或缺省时）...`);
  try {
    const configs = await request('GET', '/sys-configs', { token });
    const cfg = (configs || []).find((c) => c.configKey === CONFIG_KEY);
    if (!cfg) {
      console.warn(`  ⚠ 配置 ${CONFIG_KEY} 不存在，请检查相关迁移是否已执行，跳过回填`);
    } else if (!String(cfg.configValue || '').trim()) {
      await request('PUT', `/sys-configs/${cfg.id}`, {
        token,
        body: { configValue: String(modeId) },
      });
      console.log(`  ✅ 已回填 ${CONFIG_KEY}=${modeId}`);
    } else {
      console.log(`  · ${CONFIG_KEY} 已有值=${cfg.configValue}，不覆盖（如需切换请在常用设置中操作）`);
    }
  } catch (e) {
    console.warn('  ⚠ 回填配置跳过:', e.message || e);
  }

  console.log(`✔ 完成：${MODE_NAME} | id=${modeId} | runMode=${payload.runMode} | temperature=${payload.temperature}`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
