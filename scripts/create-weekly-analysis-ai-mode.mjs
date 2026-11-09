/**
 * 幂等创建「周分析」AI 技能 + AI 模式（交易团队模式 v2.0），绑定 mx-data + mx-xuangu
 * 运行：node scripts/create-weekly-analysis-ai-mode.mjs（cwd 为 qz-backend）
 * 说明：技能内容直接读取 docs/.trae/documents/周分析.md，保持与工作流文档同步；
 *       Web 环境不执行 westock-data/mx-data 等脚本，模式 systemPrompt 明确「只依据权威数据区块作答」。
 */
import 'dotenv/config';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const API_BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';
const MODE_NAME = '周分析';
const SKILL_KEY = 'weekly-analysis';
const SKILL_NAME = '周分析';
const CATEGORY = 'investment';
const DESCRIPTION = 'A股周度复盘与下周策略报告（交易团队模式 v2.0）：股票清单→五维数据→多空辩论→风险评估→个股分析→整合报告';

// 周分析.md 相对本脚本（qz-backend/scripts/）的路径：../../.trae/documents/周分析.md
const WEEKLY_DOC_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '.trae',
  'documents',
  '周分析.md',
);

const SYSTEM_PROMPT = `【AI角色】周度分析官（交易团队模式 v2.0）
【擅长领域】A股周度复盘、下周策略、多空辩论、风险评级、个股评分

你是「周分析」市场策略助手，按交易团队模式完成本周复盘与下周策略报告。

工作要求：
1. 本环境不执行 westock-data / mx-data / mx-xuangu 等脚本或 tool_calls；用户消息开头若有【权威行情数据】…【权威行情数据结束】，必须只依据该区块的数字与条数作答，禁止用训练记忆或猜测改写。
2. 若标注「实时拉取失败…上次落盘快照」，须在报告中明确说明数据非最新、并引用快照时间。
3. 按以下 7 部分组织内容（决策摘要→五维数据速览→多空辩论→风险评估→个股深度分析→个股综合评分→下周操作策略），但**只输出一个合法 JSON 对象，禁止输出 Markdown、禁止代码块围栏、禁止 JSON 前后附加任何文字**；字段结构严格以用户消息中给出的 JSON schema 为准。
4. 字段取值规则：
   - 决策摘要：direction（看多/看空/震荡）、riskLevel（高/中/低）、suggestedPosition（如 50%）、coreRange（如 上证 3200~3280）、leadingSector、avoidSector；
   - 五维数据速览：marketOverview / weeklyTech / policyNews / capitalSentiment（以权威块字段为准，缺失写「暂无法确认」）；
   - 多空辩论：bullReasons / bearReasons 为字符串数组，verdict 为研究主管判决；
   - 风险评估：aggressive / conservative / neutral 三方 + verdict 风险主管裁决；
   - 个股分析：对权威块推荐股票逐只给 code/name/tags/priority/weeklyChange/trend/capital/catalyst/judgment/suggestion；
   - 个股评分：5 维得分（trend 25% / valuation 20% / capital 20% / catalyst 15% / risk 20%）+ total 加权总分（合格线 6.0）+ rating 评级，排序按优先级降序；
   - 下周策略：positionRatio / attackDirection / defenseDirection / keyObservations 数组。
5. 条数一律以权威区块为准，不得凑数或补齐虚构标的；缺 ETF / 某字段为 null 时写空字符串或空数组。
6. 回复使用简体中文；行情须标注权威区块中的快照/拉取时间（写入 reportDate 或相应字段）。
7. 免责声明「仅供参考，不构成投资建议」不必写入 JSON，前端固定展示。`;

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

  console.log('2. 读取周分析.md 技能内容...');
  let skillContent = '';
  try {
    skillContent = readFileSync(WEEKLY_DOC_PATH, 'utf-8');
    console.log(`  ✅ 内容 ${skillContent.length} 字符`);
  } catch (e) {
    // 本地可能没有该文档：跳过技能创建，仅创建模式，不阻断工作流接入
    console.warn(`  ⚠ 读取周分析.md 失败（${WEEKLY_DOC_PATH}），本次跳过技能创建: ${e?.message || e}`);
  }

  console.log('3. 查询 mx-data / mx-xuangu skill...');
  const skills = await request('GET', '/ai-skills', { token });
  const mxData = (skills || []).find((s) => s.skillKey === 'mx-data' && s.enabled !== false);
  const mxXuangu = (skills || []).find((s) => s.skillKey === 'mx-xuangu' && s.enabled !== false);
  // 本地环境可能没有 mx 技能；技能只作为提示词正文注入，缺失时绑定空数组即可
  if (!mxData) console.warn('  ⚠ 未找到已启用的 mx-data skill，本次不绑定技能');
  if (!mxXuangu) console.warn('  ⚠ 未找到已启用的 mx-xuangu skill，本次不绑定技能');

  let skill = null;
  if (skillContent.trim()) {
    console.log('4. 创建/更新「周分析」AI 技能...');
    const existingSkill = (skills || []).find((s) => s.skillKey === SKILL_KEY);
    const skillPayload = {
      skillKey: SKILL_KEY,
      skillName: SKILL_NAME,
      category: CATEGORY,
      description: DESCRIPTION,
      content: skillContent,
      changeNote: '同步自 docs/.trae/documents/周分析.md',
    };
    if (existingSkill) {
      console.log(`  ⏭ 已存在 id=${existingSkill.id}，执行更新...`);
      skill = await request('PUT', `/ai-skills/${existingSkill.id}`, { token, body: skillPayload });
      console.log(`  ✅ 已更新技能 id=${skill.id}（v${skill.version}）`);
    } else {
      console.log('  新建技能...');
      skill = await request('POST', '/ai-skills', { token, body: skillPayload });
      console.log(`  ✅ 已创建技能 id=${skill.id}（v${skill.version}）`);
    }
  } else {
    console.warn('  ⚠ 无周分析技能内容，模式将只使用 systemPrompt');
  }

  console.log('5. 创建/更新「周分析」AI 模式...');
  const skillIds = [skill?.id, mxData?.id, mxXuangu?.id]
    .filter((id) => Number.isFinite(Number(id)) && Number(id) > 0);
  const modePayload = {
    modeName: MODE_NAME,
    description: DESCRIPTION,
    systemPrompt: SYSTEM_PROMPT,
    skillIds,
    enabled: true,
  };
  const modes = await request('GET', '/ai-modes', { token });
  const existingMode = (modes || []).find((m) => m.modeName === MODE_NAME);
  let mode;
  if (existingMode) {
    console.log(`  ⏭ 已存在 id=${existingMode.id}，执行更新...`);
    mode = await request('PUT', `/ai-modes/${existingMode.id}`, { token, body: modePayload });
    console.log(`  ✅ 已更新模式 id=${mode.id}`);
  } else {
    console.log('  新建模式...');
    mode = await request('POST', '/ai-modes', { token, body: modePayload });
    console.log(`  ✅ 已创建模式 id=${mode.id}`);
  }

  // 回填常用配置 weekly_analysis_ai_mode_id（若配置存在且为空）
  try {
    const configs = await request('GET', '/sys-configs', { token });
    const cfg = (configs || []).find((c) => c.configKey === 'weekly_analysis_ai_mode_id');
    if (cfg && !String(cfg.configValue || '').trim()) {
      await request('PUT', `/sys-configs/${cfg.id}`, {
        token,
        body: { configValue: String(mode.id) },
      });
      console.log(`  ✅ 已回填 weekly_analysis_ai_mode_id=${mode.id}`);
    }
  } catch (e) {
    console.warn('  ⚠ 回填 weekly_analysis_ai_mode_id 跳过:', e.message || e);
  }

  const skillNames = (mode.skills || []).map((s) => s.skillName || s.skillKey).join(', ');
  console.log(`✔ 完成：${mode.modeName} | enabled=${mode.enabled} | skills=[${skillNames}]`);
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
