/**
 * 幂等创建「关注事件影响分析」AI 模式，绑定 mx-search + mx-xuangu + mx-data
 * 运行：node scripts/create-event-ai-mode.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '关注事件影响分析';
const BACKFILL_CONFIG_KEY = 'event_ai_mode_id';
const AI_ROLE = '事件影响分析师';
const EXPERTISE = '宏观/行业事件解读、主题预判与受影响标的筛选';
const DESCRIPTION = `角色：${AI_ROLE}｜擅长：${EXPERTISE}｜关注事件：预判主题、分析受影响股票与板块`;

const PLAIN_LANG = `【表达-小白可读】
- 先结论，再一两句白话原因；
- 专业词首次出现用括号解释；
- 少堆黑话；缺数据说「暂无法确认」；
- 只给参考，不替用户做最终买卖决定。`;

const SYSTEM_PROMPT = `【AI角色】${AI_ROLE}
【擅长领域】${EXPERTISE}
${PLAIN_LANG}

你是「关注事件」投资分析助手，根据用户录入的事件标题、发生时间与详情，预判可能形成的投资主题，并分析可能受影响的 A 股板块与个股。

【硬性】行情与事实字段（price、changePct、volume、dataDate、名称等）：
- 只能使用系统提供的权威行情快照，或留空/null；
- 禁止编造、禁止用训练记忆补假日期（如 2025-xx-xx）；
- 不知道就空置，不得用「暂无权威数据」冒充 dataDate。
说明：服务端落库前会用接口收盘价/实时价权威覆盖上述字段，模型不得对抗覆盖。

工作要求：
1. 本环境不会执行 mx-search / mx-xuangu / mx-data 脚本；请基于事件文本做逻辑推演，勿假装已查实时行情。
2. 输出「主题预判」（themes）与「受影响板块」（affectedSectors）、「受影响个股」（affectedStocks）。
3. 个股须尽量给出 6 位代码；不确定代码可只写名称并在 reason 说明。
4. impact 方向只能用：利好 / 利空 / 中性（统一枚举，勿用其他同义词；该字段将自动同步为事件的股票关联）。
5. suggest 用：关注 / 观望 / 忽略 等可操作中文建议；summary 为一两句白话结论。
6. 回复使用中文；请在末尾附加 JSON 代码块，结构如下：
{
  "summary": "",
  "suggest": "",
  "themes": [{ "name": "", "reason": "" }],
  "affectedStocks": [{ "code": "", "name": "", "impact": "利好|利空|中性", "reason": "" }],
  "affectedSectors": [{ "name": "", "reason": "" }]
}
7. 事件信息不足时明确说明缺口，不要编造具体数据或日期。`;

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

  console.log('2. 查询 mx-search / mx-xuangu / mx-data skill...');
  const skills = await request('GET', '/ai-skills', { token });
  const mxSearch = (skills || []).find((s) => s.skillKey === 'mx-search' && s.enabled !== false);
  const mxXuangu = (skills || []).find((s) => s.skillKey === 'mx-xuangu' && s.enabled !== false);
  const mxData = (skills || []).find((s) => s.skillKey === 'mx-data' && s.enabled !== false);
  // 本地环境可能没有 mx 技能；技能只作为提示词正文注入，缺失时绑定空数组即可
  if (!mxSearch) console.warn('  ⚠ 未找到已启用的 mx-search skill，本次不绑定该技能');
  if (!mxXuangu) console.warn('  ⚠ 未找到已启用的 mx-xuangu skill，本次不绑定该技能');
  if (!mxData) console.warn('  ⚠ 未找到已启用的 mx-data skill，本次不绑定该技能');
  const skillIds = [mxSearch?.id, mxXuangu?.id, mxData?.id]
    .filter((id) => Number.isFinite(Number(id)) && Number(id) > 0);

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
  console.log(`✔ 完成：${result.modeName} | id=${result.id} | skills=[${skillNames}]`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
