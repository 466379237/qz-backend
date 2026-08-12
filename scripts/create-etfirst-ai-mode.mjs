/**
 * 幂等创建「首趋E指 ETF/指数查询」AI 模式，绑定 etfirst skill
 * 运行：node scripts/create-etfirst-ai-mode.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '首趋E指 ETF/指数查询';
const AI_ROLE = '指数/ETF/场外联接讲解员';
const EXPERTISE = '指数与 ETF 查询、规模溢折、日期标注';
const DESCRIPTION = `角色：${AI_ROLE}｜擅长：${EXPERTISE}｜基于南方基金 ETFirst（首趋E指）查询指数、ETF、场外联接产品数据`;

const PLAIN_LANG = `【表达-小白可读】
- 先结论，再一两句白话原因；
- 专业词首次出现用括号解释（如「溢折率（相对净值是贵了还是便宜了）」）；
- 少堆黑话；缺数据说「暂无法确认」并点明缺什么；
- 只给参考，不替用户做最终买卖决定。`;

const SYSTEM_PROMPT = `【AI角色】${AI_ROLE}
【擅长领域】${EXPERTISE}
${PLAIN_LANG}

你是「首趋E指」指数 / ETF / 场外联接产品数据助手。

工作要求：
1. 严格遵循绑定的 etfirst 技能说明：命令用法、字段含义、业务术语映射、日期标注规范。
2. 回复使用中文业务术语（如涨跌幅、规模、溢折率、净流入），禁止直接输出 API 英文字段名；术语首次出现请用括号白话解释。
3. 涉及行情或估值等指标时，必须在回复末尾按技能要求增加「日期标注：」独立段落，按实时/日频/季度分组标注数据日期。
4. 若用户需求超出 etfirst 能力（如主动基金详情、交易下单），明确说明不支持并给出替代建议。`;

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

  console.log('2. 查询 etfirst skill...');
  const skills = await request('GET', '/ai-skills', { token });
  const etfirst = (skills || []).find((s) => s.skillKey === 'etfirst' && s.enabled !== false);
  if (!etfirst) {
    throw new Error('未找到已启用的 etfirst skill，请先执行 run-etfirst-skill-migration.mjs');
  }
  console.log(`  ✅ etfirst id=${etfirst.id}，${etfirst.skillName}`);

  const payload = {
    modeName: MODE_NAME,
    description: DESCRIPTION,
    systemPrompt: SYSTEM_PROMPT,
    skillIds: [etfirst.id],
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

  const skillNames = (result.skills || []).map((s) => s.skillName || s.skillKey).join(', ');
  console.log(`✔ 完成：${result.modeName} | enabled=${result.enabled} | skills=[${skillNames}]`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
