import { sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { sysConfigService } from '../../services/sysConfig.service.js';
import { logger } from '../../utils/logger.js';

/**
 * 日级配额闸门（自然日累计）
 *
 * 为什么需要：单 run 预检只看「这一次」，同一天多用户、多次触发、定时任务会累计，
 * 单次都通过，加起来可能把当天预算打穿。
 *
 * 取数口径：ai_mode_runs（真实底层调用），因为：
 *   1) 它同时覆盖 workflow run 与 legacy 老路径，是「钱实际花在哪」的唯一全集；
 *   2) 多角色一次 run 只记 1 行，真实次数在 request_log.steps 里，与配额模型同一口径；
 *   3) cost_yuan 已按模型单价算好，不需要新建计数表。
 *
 * 配置（sys_configs，默认关 = 不配置或 <=0 即不限）：
 *   ai_workflow_daily_max_llm_calls  当日累计真实调用上限
 *   ai_workflow_daily_max_cost_yuan  当日累计成本上限（元）
 *
 * 触发语义：**直接失败，不回落 legacy**（由 engine 归入 QUOTA_BLOCKED_ERROR_CODES）。
 * 回落会再花一整轮，正是要避免的「闸门拦了、legacy 花更多」。
 */

export const DAILY_LLM_CALLS_CONFIG_KEY = 'ai_workflow_daily_max_llm_calls';
export const DAILY_COST_YUAN_CONFIG_KEY = 'ai_workflow_daily_max_cost_yuan';

export interface DailyQuotaLimits {
  maxLlmCalls: number | null;
  maxCostYuan: number | null;
}

export interface DailyQuotaUsage {
  /** 自然日（YYYY-MM-DD，按数据库会话时区，即 Asia/Shanghai） */
  date: string;
  llmCalls: number;
  costYuan: number;
  /** 当日调用过的 ai_mode_runs 行数（含 legacy），便于排查 */
  runs: number;
}

export interface DailyQuotaPreflight {
  exceeded: boolean;
  /** 触发的维度；null = 未触发 */
  reason: 'llm_calls' | 'cost' | null;
  used: DailyQuotaUsage;
  limits: DailyQuotaLimits;
  /** 本次预计调用（调用方给的真实次数；未知为 null） */
  expectedLlmCalls: number | null;
  detail: string;
}

function parsePositiveNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const value = Number(String(raw).trim());
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

async function readConfigNumber(key: string): Promise<number | null> {
  try {
    const row = await sysConfigService.getByKey(key);
    return parsePositiveNumber((row as any)?.configValue);
  } catch (error: any) {
    // 配置读不到时按「不限」处理：闸门是保护措施，不能因为读配置失败把全部链路掐死
    logger.warn(`[daily-quota] 读取配置 ${key} 失败，按不限处理: ${error?.message || error}`);
    return null;
  }
}

export async function resolveDailyQuotaLimits(): Promise<DailyQuotaLimits> {
  const [maxLlmCalls, maxCostYuan] = await Promise.all([
    readConfigNumber(DAILY_LLM_CALLS_CONFIG_KEY),
    readConfigNumber(DAILY_COST_YUAN_CONFIG_KEY),
  ]);
  return { maxLlmCalls, maxCostYuan };
}

/** 当日已消耗：一次聚合查询，覆盖 workflow 与 legacy */
export async function readDailyUsage(): Promise<DailyQuotaUsage> {
  const db = getDb();
  const raw: any = await db.execute(sql`
    SELECT
      DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS day,
      COUNT(*) AS runs,
      COALESCE(SUM(GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(request_log, '$.steps')), 1))), 0) AS llm_calls,
      COALESCE(SUM(cost_yuan), 0) AS cost_yuan
    FROM ai_mode_runs
    WHERE created_at >= CURDATE() AND created_at < CURDATE() + INTERVAL 1 DAY
  `);
  // drizzle mysql2 的 execute 返回 [rows, fields]，rows 才是结果集
  // （与 stockPoolWrite.handler 同一解析口径，避免直接把 [rows, fields] 当成行）
  const rows = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
  const row = (Array.isArray(rows) ? rows[0] : rows) ?? {};
  return {
    date: String(row.day ?? ''),
    llmCalls: Number(row.llm_calls ?? 0),
    costYuan: Number(Number(row.cost_yuan ?? 0).toFixed(6)),
    runs: Number(row.runs ?? 0),
  };
}

/**
 * 日级预检。
 *
 * 调用数：used + expected > limit 才拦——预计值来自调用方真实 N×K，能提前一个都不打。
 * 成本：预检阶段没有可靠的单次成本，只在「已经超了」时拦下一次（used >= limit）。
 * 两个维度都没配置时直接返回 exceeded=false，且不查库（默认关时零开销）。
 */
export async function preflightDailyQuota(params: {
  expectedLlmCalls?: number | null;
}): Promise<DailyQuotaPreflight> {
  const limits = await resolveDailyQuotaLimits();
  const expected = typeof params.expectedLlmCalls === 'number' && Number.isFinite(params.expectedLlmCalls)
    ? Math.max(0, Math.floor(params.expectedLlmCalls))
    : null;
  const disabled: DailyQuotaPreflight = {
    exceeded: false,
    reason: null,
    used: { date: '', llmCalls: 0, costYuan: 0, runs: 0 },
    limits,
    expectedLlmCalls: expected,
    detail: '日级配额未配置（不限）',
  };
  if (limits.maxLlmCalls === null && limits.maxCostYuan === null) return disabled;

  const used = await readDailyUsage();

  if (limits.maxLlmCalls !== null) {
    const projected = used.llmCalls + (expected ?? 0);
    if (projected > limits.maxLlmCalls) {
      return {
        exceeded: true,
        reason: 'llm_calls',
        used,
        limits,
        expectedLlmCalls: expected,
        detail: `当日已用 ${used.llmCalls} 次${expected === null ? '' : ` + 本次预计 ${expected} 次 = ${projected} 次`} / 日上限 ${limits.maxLlmCalls} 次（${used.date}）`,
      };
    }
  }
  if (limits.maxCostYuan !== null && used.costYuan >= limits.maxCostYuan) {
    return {
      exceeded: true,
      reason: 'cost',
      used,
      limits,
      expectedLlmCalls: expected,
      detail: `当日已花 ${used.costYuan} 元 / 日上限 ${limits.maxCostYuan} 元（${used.date}）`,
    };
  }
  return {
    exceeded: false,
    reason: null,
    used,
    limits,
    expectedLlmCalls: expected,
    detail: `当日已用 ${used.llmCalls} 次 / ${used.costYuan} 元，未触顶`,
  };
}
