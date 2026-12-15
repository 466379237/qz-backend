import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { initToolHandlerRegistry } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { techPatternPanelService } from '../src/services/techPatternPanel.service.js';
import { getBeijingParts } from '../src/utils/beijingTime.js';
import { prevTradingDay } from '../src/utils/tradingDays.js';

/**
 * 个人复盘「主力行为（洗盘/破位）」面板服务验证
 *
 * 覆盖：
 *   1) 首次调用走工作流，返回破位价/压力线；
 *   2) 把登记表 valid_date 置为今天（模拟 15:00 后已成功）后，再次调用命中缓存、不新增 run；
 *   3) force=true 强制重跑，run 数 +1。
 *
 * 不涉及 HTTP 登录，直接用 testdev 的 userId，避免任何账号口令处理。
 *
 * 用法：npx tsx scripts/tech-pattern-panel-check.ts 159278
 */

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
    return;
  }
  failed += 1;
  console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
}

async function main(): Promise<void> {
  const code = String(process.argv[2] || '159278').trim();
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  check(gate.ok === true, '只读工具注册表自检通过', gate);

  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [users] = await conn.query(
    "SELECT id FROM users WHERE username = 'testdev' LIMIT 1",
  ) as any;
  const userId = Number(users?.[0]?.id ?? 13);
  check(userId > 0, `测试用户存在（userId=${userId}）`);

  const countRuns = async (): Promise<number> => {
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM ai_workflow_runs r
       JOIN ai_workflows w ON w.id = r.workflow_id
       WHERE w.workflow_key = 'tech_pattern_judge_v1' AND r.trigger_user_id = ?`,
      [userId],
    ) as any;
    return Number(rows?.[0]?.cnt ?? 0);
  };

  const before = await countRuns();
  const first = await techPatternPanelService.getPanelResult(userId, code, false);
  console.log('首次结果:', JSON.stringify({
    source: first.source,
    verdict: first.verdict,
    breakLine: first.breakLine,
    supportPrice: first.supportPrice,
    resistancePrice: first.resistancePrice,
    resistanceSource: first.resistanceSource,
    candidates: first.resistanceCandidates,
  }));
  check(['workflow', 'cache'].includes(first.source), '首次返回合法来源', first.source);
  check(first.breakLine != null && first.breakLine > 0, '含破位价', first.breakLine);
  check(first.resistancePrice == null || first.resistancePrice > 0, '压力线为有效价格', first.resistancePrice);
  const afterFirst = await countRuns();
  check(afterFirst >= before, 'run 计数可读', { before, afterFirst });

  // 模拟「当天 15:00 后已成功」：当前若是 15:00 前，valid_date 为 NULL，这里手工置为今天
  await conn.query(
    `UPDATE stock_check_latest SET valid_date = CURDATE()
     WHERE user_id = ? AND scene = 'TECH_PATTERN' AND stock_code = ?`,
    [userId, code],
  );

  const second = await techPatternPanelService.getPanelResult(userId, code, false);
  check(second.source === 'cache', '当天已成功时命中缓存', second.source);
  check(second.breakLine === first.breakLine, '缓存破位价与首次一致', { first: first.breakLine, second: second.breakLine });
  const afterSecond = await countRuns();
  check(afterSecond === afterFirst, '缓存命中不新增 run', { afterFirst, afterSecond });

  const forced = await techPatternPanelService.getPanelResult(userId, code, true);
  check(forced.source === 'workflow', 'force=true 强制重跑', forced.source);
  const afterForce = await countRuns();
  check(afterForce === afterSecond + 1, '强制重跑 run 数 +1', { afterSecond, afterForce });

  // AC-4：09:30 前沿用前一交易日结果（不新增 run、不调 LLM）
  const todayKey = getBeijingParts(Date.now()).dateKey;
  const prevTrade = prevTradingDay(todayKey);
  await conn.query(
    `UPDATE stock_check_latest SET valid_date = ?
     WHERE user_id = ? AND scene = 'TECH_PATTERN' AND stock_code = ?`,
    [prevTrade, userId, code],
  );
  const morningMs = Date.parse(`${todayKey}T08:00:00+08:00`);
  const beforeMorning = await countRuns();
  const morning = await techPatternPanelService.getPanelResult(userId, code, false, morningMs);
  check(morning.source === 'cache', '09:30 前命中前一交易日结果', { prevTrade, source: morning.source });
  const afterMorning = await countRuns();
  check(afterMorning === beforeMorning, '09:30 前缓存命中不新增 run', { beforeMorning, afterMorning });

  // AC-5：09:30 后盘中刷新（重新计算）
  const openMs = Date.parse(`${todayKey}T09:30:00+08:00`);
  const intraday = await techPatternPanelService.getPanelResult(userId, code, false, openMs);
  check(intraday.source === 'workflow', '09:30 后盘中刷新', intraday.source);
  const afterIntraday = await countRuns();
  check(afterIntraday === afterMorning + 1, '盘中刷新 run 数 +1', { afterMorning, afterIntraday });

  await conn.end();
  console.log(`\n结果: PASS=${passed} FAIL=${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error: any) => {
  console.error('验证失败:', error?.message || error);
  process.exit(1);
});
