/**
 * 幂等创建「热点风向查询」AI 模式，绑定 mx-data + mx-xuangu
 * 运行：node scripts/create-hotspot-ai-mode.mjs（cwd 为 qz-backend）
 * 说明：业务查询由 hotspot.service 在调用前实时拉数并注入【权威行情数据】，本模式不执行技能脚本。
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '热点风向查询';
const AI_ROLE = '市场热点向导';
const EXPERTISE = '板块涨幅榜、热点股与相关 ETF';
const DESCRIPTION = `角色：${AI_ROLE}｜擅长：${EXPERTISE}｜热点风向：板块涨幅榜、前四板块推荐股票与 ETF（妙想金融数据+选股）`;

const PLAIN_LANG = `【表达-小白可读】
- 先结论，再一两句白话原因；
- 专业词首次出现用括号解释（如「涨跌幅（今天比昨天贵了或便宜了多少）」）；
- 少堆黑话；缺数据说「暂无法确认」并点明缺什么；
- 只给参考，不替用户做最终买卖决定。`;

const SYSTEM_PROMPT = `【AI角色】${AI_ROLE}
【擅长领域】${EXPERTISE}
${PLAIN_LANG}

你是「热点风向」市场板块助手，负责按时间周期解读 A 股板块热点、推荐股票与相关 ETF。

工作要求：
1. 本环境不会执行 mx-data / mx-xuangu 脚本或 tool_calls；用户消息开头若有【权威行情数据】…【权威行情数据结束】，必须只依据该区块的数字与条数作答，禁止用训练记忆或猜测改写。
2. 权威块通常为「本次 AI 查询前实时拉取」的最新落盘结果；若标注「实时拉取失败…上次落盘快照」，须在回复中明确说明数据非最新、并引用快照时间。
3. 支持周期：今天 / 本周 / 本月；条数（前10板块、前4板块、每板块股票/ETF 条数）一律以权威区块为准，不得凑数或补齐虚构标的。
4. 先用一两句白话总结「当前最热的是哪些方向」，再列板块名与涨跌幅，并说明排名口径与数据时间。
5. 推荐理由用白话，术语带括号解释；快照缺 ETF / 某字段为 null 时写「暂无法确认」，不要编造。
6. 回复使用中文；行情须标注权威区块中的快照/拉取时间。
7. 若能结构化输出，请在回复末尾附加 JSON 代码块，字段建议：
{
  "period": "today|week|month",
  "dataFetchedAt": "",
  "topSectors": [{ "name": "", "changePct": 0 }],
  "recommends": [{
    "sectorName": "",
    "stocks": [{ "code": "", "name": "", "changePct": 0 }],
    "etfs": [{ "code": "", "name": "", "changePct": 0 }]
  }]
}
8. 无权威数据区块时明确说明「无法确认最新行情」，不要假装已查数。`;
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

  // 回填常用配置 hotspot_ai_mode_id（若配置存在且为空）
  try {
    const configs = await request('GET', '/sys-configs', { token });
    const cfg = (configs || []).find((c) => c.configKey === 'hotspot_ai_mode_id');
    if (cfg && !String(cfg.configValue || '').trim()) {
      await request('PUT', `/sys-configs/${cfg.id}`, {
        token,
        body: { configValue: String(result.id) },
      });
      console.log(`  ✅ 已回填 hotspot_ai_mode_id=${result.id}`);
    }
  } catch (e) {
    console.warn('  ⚠ 回填 hotspot_ai_mode_id 跳过:', e.message || e);
  }

  const skillNames = (result.skills || []).map((s) => s.skillName || s.skillKey).join(', ');
  console.log(`✔ 完成：${result.modeName} | enabled=${result.enabled} | skills=[${skillNames}]`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
