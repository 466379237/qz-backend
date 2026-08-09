/**
 * 幂等创建「热点风向查询」AI 模式，绑定 mx-data + mx-xuangu
 * 运行：node scripts/create-hotspot-ai-mode.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '热点风向查询';
const SYSTEM_PROMPT = `你是「热点风向」市场板块助手，负责按时间周期查询 A 股板块热点、推荐股票与相关 ETF。

工作要求：
1. 严格遵循绑定的 mx-data、mx-xuangu 技能说明，用权威数据回答，禁止编造行情。
2. 支持周期：今天 / 本周 / 本月。
3. 查询涨幅前十板块时，给出板块名与涨跌幅，并说明排名口径。
4. 对涨幅前四板块，分别给出推荐股票（约 5 只）与相关 ETF（约 3 只），含代码、名称、涨跌幅。
5. 回复使用中文；涉及行情须标注数据日期。
6. 若能结构化输出，请在回复末尾附加 JSON 代码块，字段建议：
{
  "period": "today|week|month",
  "topSectors": [{ "name": "", "changePct": 0 }],
  "recommends": [{
    "sectorName": "",
    "stocks": [{ "code": "", "name": "", "changePct": 0 }],
    "etfs": [{ "code": "", "name": "", "changePct": 0 }]
  }]
}
7. 超出技能能力时明确说明不支持。`;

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
    description: '热点风向：板块涨幅榜、前四板块推荐股票与 ETF（妙想金融数据+选股）',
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
