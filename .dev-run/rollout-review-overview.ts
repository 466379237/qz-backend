/**
 * review_overview_v1 灰度切流助手 —— **只做准备，不会自动执行、不带定时触发**
 *
 * 设计原则：
 *   1. 默认动作是 plan/status，纯只读；任何写操作都必须显式给子命令 + --yes，否则只打印将要写什么；
 *   2. 每一步「写入 → 立即回读 → 断言」，断言失败返回非 0，不停留在「写成功」这个假象上；
 *   3. 除配置读写外不做任何动作；不改 ai_workflows.enabled（它不是切流开关，切流只看 sys_configs 三层）；
 *   4. 关闭顺序固定：关单链路 → 清白名单 → 关总开关。
 *
 * 用法（在 qz-backend 目录执行）：
 *   npx tsx .dev-run/rollout-review-overview.ts plan
 *   npx tsx .dev-run/rollout-review-overview.ts status
 *   npx tsx .dev-run/rollout-review-overview.ts step1 --yes
 *   npx tsx .dev-run/rollout-review-overview.ts step2 --yes
 *   npx tsx .dev-run/rollout-review-overview.ts step3 --yes
 *   npx tsx .dev-run/rollout-review-overview.ts rollback --yes           # 三级全下
 *   npx tsx .dev-run/rollout-review-overview.ts rollback --yes --level=1 # 只关单链路
 *   npx tsx .dev-run/rollout-review-overview.ts verify --since="2026-11-09 08:30:00"
 *
 * 鉴权：默认用 QZ_TOKEN 环境变量；未设置时按 --user 指定的 userId 现签一个 1 小时 token
 *       （PUT /configs/:key 仅 SUPER_ADMIN 可写，默认取 userId=5 ljc）。
 */
import 'dotenv/config';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import { sql } from 'drizzle-orm';
import { resolveReviewOverviewRollout } from '../src/modules/ai-workflow/rollout.service.js';

const MASTER_KEY = 'ai_workflow_enabled';
const ROLLOUT_KEY = 'ai_workflow_rollout_user_ids';
const LINK_KEY = 'ai_workflow_review_overview_enabled';
/** 本轮灰度名单：users 表实测仅两个账号，白名单用显式 id，禁止 * */
const ROLLOUT_IDS = '1,5';
const TARGET_USER_IDS = [1, 5];
/** 不在白名单内的对照账号，用于断言「未命中仍走 legacy」 */
const CONTROL_USER_ID = 99999;
const LINK_CONFIG_KEYS = [
  'ai_workflow_stock_eval_v1_enabled',
  'ai_workflow_investment_event_enabled',
  'ai_workflow_scheduled_ai_watch_enabled',
  'ai_workflow_weekly_review_enabled',
  'ai_workflow_hotspot_query_enabled',
  'ai_workflow_watchlist_purchase_enabled',
  'ai_workflow_channel_holding_enabled',
  'ai_workflow_review_overview_enabled',
  'ai_workflow_review_stock_enabled',
];

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    pass += 1;
    console.log(`  PASS ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail).slice(0, 500));
  }
}

function argOf(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}
const hasFlag = (name: string) => process.argv.includes(`--${name}`);

function tokenFor(userId: number): string {
  if (process.env.QZ_TOKEN) return process.env.QZ_TOKEN;
  return jwt.sign({ userId, username: 'rollout-ops', role: 'SUPER_ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });
}

async function api(method: 'GET' | 'PUT', path: string, body?: unknown, userId = 5) {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${tokenFor(userId)}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function readConfigs(): Promise<Record<string, string>> {
  const res = await api('GET', '/api/v1/ai-workflows/configs');
  if (res.status !== 200 || res.json?.code !== 0) {
    throw new Error(`读取配置失败：HTTP ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
  }
  const map: Record<string, string> = {};
  for (const item of res.json.data ?? []) map[String(item.key)] = String(item.value ?? '');
  return map;
}

async function putConfig(key: string, value: string): Promise<Record<string, string>> {
  const res = await api('PUT', `/api/v1/ai-workflows/configs/${key}`, { value });
  if (res.status !== 200 || res.json?.code !== 0) {
    throw new Error(`写入 ${key}=${value} 失败：HTTP ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
  }
  return readConfigs();
}

async function scalar<T = any>(query: any): Promise<T> {
  const raw: any = await getDb().execute(query);
  const rows = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
  return (Array.isArray(rows) ? rows[0] : rows) as T;
}

async function decisions() {
  const out: Record<string, { useWorkflow: boolean; reason: string }> = {};
  for (const id of [...TARGET_USER_IDS, CONTROL_USER_ID]) {
    out[String(id)] = await resolveReviewOverviewRollout(id);
  }
  return out;
}

async function snapshot(label: string) {
  const cfg = await readConfigs();
  console.log(`\n[${label}] 配置回显`);
  for (const key of [MASTER_KEY, ROLLOUT_KEY, LINK_KEY]) {
    console.log(`  ${key} = ${JSON.stringify(cfg[key] ?? null)}`);
  }
  console.log(`  其它链路开关：${LINK_CONFIG_KEYS.filter((k) => k !== LINK_KEY).map((k) => `${k}=${cfg[k]}`).join(', ')}`);
  return cfg;
}

function printPlan() {
  console.log(`
===== review_overview_v1 灰度切流（计划，不会执行任何写入）=====
时间窗：周一 2026-11-09 08:30–09:00（待最终确认；脚本无自动/定时执行）
白名单：${ROLLOUT_IDS}（users 表实测仅 id=1 admin、id=5 ljc 两个账号）

开启顺序（每步单独执行、逐步回读）：
  step1  ${MASTER_KEY} = true      → 断言 true；白名单仍空、单链路仍 false ⇒ 判定 rollout_empty（legacy）
  step2  ${ROLLOUT_KEY} = "${ROLLOUT_IDS}" → 断言 "${ROLLOUT_IDS}"；单链路仍 false ⇒ 判定 review_overview_disabled（legacy）
  step3  ${LINK_KEY} = true        → 断言 true；id 1/5 判定 enabled（走工作流），99999 仍 not_in_rollout

回滚顺序（三级，按影响面从小到大）：
  level1 ${LINK_KEY} = false       → 判定 review_overview_disabled
  level2 ${ROLLOUT_KEY} = ""       → 判定 rollout_empty
  level3 ${MASTER_KEY} = false     → 判定 workflow_disabled

说明：切流只看 sys_configs 三层（总开关 AND 白名单 AND 单链路）；
      ai_workflows.enabled 不是切流开关，本脚本不读写它。
`);
}

async function cmdStatus() {
  const cfg = await snapshot('status');
  const dec = await decisions();
  console.log(`  判定：${JSON.stringify(dec)}`);
  const usage = await scalar<any>(sql`
    SELECT COUNT(*) AS runs,
           COALESCE(SUM(GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(request_log, '$.steps')), 1))), 0) AS calls,
           COALESCE(SUM(cost_yuan), 0) AS cost
    FROM ai_mode_runs
    WHERE created_at >= CURDATE() AND created_at < CURDATE() + INTERVAL 1 DAY
  `);
  console.log(`  今日 ai_mode_runs：${JSON.stringify(usage)}`);
  check('三层开关为初始态（false / 空 / false）', cfg[MASTER_KEY] === 'false' && (cfg[ROLLOUT_KEY] ?? '') === '' && cfg[LINK_KEY] === 'false', {
    master: cfg[MASTER_KEY],
    rollout: cfg[ROLLOUT_KEY],
    link: cfg[LINK_KEY],
  });
}

async function cmdStep1() {
  const before = await readConfigs();
  check('前置：白名单为空（打开总开关后仍走 legacy）', (before[ROLLOUT_KEY] ?? '') === '', before[ROLLOUT_KEY]);
  check('前置：review_overview 单链路仍为 false', before[LINK_KEY] === 'false', before[LINK_KEY]);
  if (!hasFlag('yes')) {
    console.log(`[dry-run] 将写入 ${MASTER_KEY} = "true"；加 --yes 才会执行`);
    return;
  }
  const cfg = await putConfig(MASTER_KEY, 'true');
  check('回读：总开关 = "true"', cfg[MASTER_KEY] === 'true', cfg[MASTER_KEY]);
  check('回读：白名单仍为空', (cfg[ROLLOUT_KEY] ?? '') === '', cfg[ROLLOUT_KEY]);
  check('回读：review_overview 单链路仍 false', cfg[LINK_KEY] === 'false', cfg[LINK_KEY]);
  const dec = await decisions();
  check('判定：id 1/5 仍为 rollout_empty（未切流）', TARGET_USER_IDS.every((id) => dec[String(id)].reason === 'rollout_empty' && !dec[String(id)].useWorkflow), dec);
}

async function cmdStep2() {
  const before = await readConfigs();
  check('前置：总开关已为 "true"', before[MASTER_KEY] === 'true', before[MASTER_KEY]);
  if (!hasFlag('yes')) {
    console.log(`[dry-run] 将写入 ${ROLLOUT_KEY} = "${ROLLOUT_IDS}"；加 --yes 才会执行`);
    return;
  }
  const cfg = await putConfig(ROLLOUT_KEY, ROLLOUT_IDS);
  check(`回读：白名单 = "${ROLLOUT_IDS}"`, cfg[ROLLOUT_KEY] === ROLLOUT_IDS, cfg[ROLLOUT_KEY]);
  check('回读：review_overview 单链路仍 false', cfg[LINK_KEY] === 'false', cfg[LINK_KEY]);
  const dec = await decisions();
  check('判定：id 1/5 为 review_overview_disabled（仍 legacy）', TARGET_USER_IDS.every((id) => dec[String(id)].reason === 'review_overview_disabled'), dec);
  check('判定：对照账号仍 not_in_rollout', dec[String(CONTROL_USER_ID)].reason === 'not_in_rollout', dec);
}

async function cmdStep3() {
  const before = await readConfigs();
  check('前置：总开关 = "true"', before[MASTER_KEY] === 'true', before[MASTER_KEY]);
  check(`前置：白名单含 ${ROLLOUT_IDS}`, before[ROLLOUT_KEY] === ROLLOUT_IDS, before[ROLLOUT_KEY]);
  if (!hasFlag('yes')) {
    console.log(`[dry-run] 将写入 ${LINK_KEY} = "true"；加 --yes 才会执行`);
    return;
  }
  const cfg = await putConfig(LINK_KEY, 'true');
  check('回读：单链路开关 = "true"', cfg[LINK_KEY] === 'true', cfg[LINK_KEY]);
  const dec = await decisions();
  check('判定：id 1/5 = enabled（真正走工作流）', TARGET_USER_IDS.every((id) => dec[String(id)].useWorkflow === true && dec[String(id)].reason === 'enabled'), dec);
  check('判定：对照账号仍 not_in_rollout', dec[String(CONTROL_USER_ID)].useWorkflow === false && dec[String(CONTROL_USER_ID)].reason === 'not_in_rollout', dec);
  console.log('  下一步：观察 W0（30 分钟 ≥5 次真实调用），见 runbook 第 5、6 节');
}

async function cmdRollback() {
  const level = argOf('level');
  const levels = level ? [Number(level)] : [1, 2, 3];
  for (const lv of levels) {
    const key = lv === 1 ? LINK_KEY : lv === 2 ? ROLLOUT_KEY : MASTER_KEY;
    const value = lv === 1 ? 'false' : lv === 2 ? '' : 'false';
    if (!hasFlag('yes')) {
      console.log(`[dry-run] level${lv}：将写入 ${key} = ${JSON.stringify(value)}；加 --yes 才会执行`);
      continue;
    }
    const cfg = await putConfig(key, value);
    check(`level${lv} 回读：${key} = ${JSON.stringify(value)}`, (cfg[key] ?? '') === value, cfg[key]);
    const dec = await decisions();
    const expectReason = lv === 1 ? 'review_overview_disabled' : lv === 2 ? 'rollout_empty' : 'workflow_disabled';
    check(`level${lv} 判定：id 1/5 = ${expectReason}`, TARGET_USER_IDS.every((id) => dec[String(id)].reason === expectReason && !dec[String(id)].useWorkflow), dec);
  }
}

/** 回滚后四步确认（第 2 步真实 HTTP 请求需人工触发，脚本只做配置/库表三项） */
async function cmdVerify() {
  const since = argOf('since') ?? new Date(Date.now() - 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const cfg = await snapshot('回滚确认');
  check('① 配置回显：review_overview 单链路 = "false"', cfg[LINK_KEY] === 'false', cfg[LINK_KEY]);
  const newRuns = await scalar<any>(sql`
    SELECT COUNT(*) AS n FROM ai_workflow_runs
    WHERE workflow_id = 728 AND created_at >= ${since}
  `);
  check('③ ai_workflow_runs 无新增（期望 0 行）', Number(newRuns?.n ?? -1) === 0, { since, newRuns });
  const modeRows = await scalar<any>(sql`
    SELECT COUNT(*) AS n FROM ai_mode_runs WHERE created_at >= ${since} AND mode_id = 4
  `);
  console.log(`  ④ 自 ${since} 起 mode_id=4 的新行数：${Number(modeRows?.n ?? 0)}（需人工真实请求后 >0 才算通过）`);
  console.log('  ② 真实请求 HTTP 200 + 响应结构不变：需人工用白名单账号触发一次复盘总览');
  console.log('  补充：日志不应再出现「复盘总览工作流」；ai_workflow_runs 的 RUNNING 数不应增加');
}

async function main() {
  const cmd = (process.argv[2] ?? 'plan').toLowerCase();
  printPlan();
  if (cmd === 'plan') return;
  await initDatabase();
  if (cmd === 'status') await cmdStatus();
  else if (cmd === 'step1') await cmdStep1();
  else if (cmd === 'step2') await cmdStep2();
  else if (cmd === 'step3') await cmdStep3();
  else if (cmd === 'rollback') await cmdRollback();
  else if (cmd === 'verify') await cmdVerify();
  else throw new Error(`未知子命令：${cmd}`);
  console.log(`\n===== 汇总: PASS ${pass} / FAIL ${fail} =====`);
}

main()
  .catch((error) => {
    console.error('执行异常：', error?.message ?? error);
    fail += 1;
  })
  .finally(async () => {
    try {
      await (getDb() as any).$client.end();
    } catch {
      // 未初始化数据库时忽略
    }
    process.exit(fail > 0 ? 1 : 0);
  });
