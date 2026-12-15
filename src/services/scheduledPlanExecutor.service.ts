import { eq, and, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { scheduledPlans, weeklyPlans, scheduledAiRuns, weeklyAnalysisRuns } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { weeklyPlanService } from './weeklyPlan.service.js';
import { hotspotService, WeeklyReviewReplayError } from './hotspot.service.js';
import { hotspotSnapshotService } from '../modules/data-fetch/providers/hotspotSnapshot.provider.js';
import { hotspotFetchService } from '../modules/data-fetch/providers/hotspotFetch.provider.js';
import { marketBreadthService } from '../modules/data-fetch/providers/marketBreadth.provider.js';
import { assessAiWatchDataFreshness, isEvaluationWindow } from '../modules/data-fetch/marketSession.js';
import { getBeijingParts } from '../utils/beijingTime.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { SCHEDULED_AI_WATCH_WORKFLOW_KEY } from '../modules/ai-workflow/rollout.service.js';
import { isTradingDay, nextTradingDay } from '../utils/tradingDays.js';
import { getLatestMap, isCheckFreshForNow, markSuccess } from './stockCheckLatest.service.js';
import type { ScheduledRecurType, ScheduledTaskType } from '../types/index.js';
import type { HotspotPeriod } from './hotspot.service.js';

/** 定时计划行（执行层入参） */
export type ScheduledPlanRow = typeof scheduledPlans.$inferSelect;

/** 评估类任务收盘跳过的日志去重（key = ruleId#日期#原因，避免每 60s 刷屏） */
const evaluationSkipLogged = new Set<string>();

/** 执行选项：force=手动强制重跑；manual=手动触发（可绕过收盘/数据过时门禁） */
export interface ScheduledExecuteOptions {
  force?: boolean;
  manual?: boolean;
}

/**
 * 判断是否 MySQL 唯一键冲突（1062）
 * Drizzle 会把驱动异常包成 DrizzleQueryError，errno/code 在 cause 上，需逐层取。
 */
export function isDuplicateKeyError(e: any): boolean {
  let cur: any = e;
  for (let i = 0; i < 4 && cur; i++) {
    if (cur.errno === 1062 || cur.code === 'ER_DUP_ENTRY') return true;
    cur = cur.cause;
  }
  return false;
}

/**
 * 格式化本地日期为 YYYY-MM-DD
 */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isWeekend(date: Date): boolean {
  const day = date.getDay();
  return day === 0 || day === 6;
}

/** 前一个工作日（跳过周末） */
function prevWorkday(date: Date): Date {
  const result = new Date(date);
  do {
    result.setDate(result.getDate() - 1);
  } while (isWeekend(result));
  return result;
}

/**
 * 计算月度计划的提前提醒日
 * - 目标日为周六：本周四（-2 天）、周五（-1 天）
 * - 目标日为周日：本周四（-3 天）、周五（-2 天）
 * - 其余日期：开启 remindWorkdayBefore 时取前一个工作日
 * 为什么周末固定提前到周四/周五：周末无法操盘，必须在本周最后两个交易日给出可执行提醒
 */
export function resolveMonthlyRemindDates(target: Date, remindWorkdayBefore: boolean): Date[] {
  const day = target.getDay();
  const y = target.getFullYear();
  const m = target.getMonth();
  const d = target.getDate();
  if (day === 6) {
    return [new Date(y, m, d - 2), new Date(y, m, d - 1)];
  }
  if (day === 0) {
    return [new Date(y, m, d - 3), new Date(y, m, d - 2)];
  }
  if (!remindWorkdayBefore) return [];
  return [prevWorkday(target)];
}

/**
 * 按月计划提前预生成下月计划的窗口天数：
 * 月底前 N 天起，把下月固定计划提前落库（如 9/27 起生成 10 月计划）。
 * 为什么提前：避免服务恰好在 1 号凌晨未运行导致下月计划延迟出现。
 */
export const MONTHLY_PRE_GENERATE_DAYS = 4;

/**
 * 计算当前需要保证已生成计划的月份（month 为 0-based，与 JS Date 一致）
 * - 当月始终在内（兜底补全当月剩余任务日/提醒日）
 * - 当「今天 +N 天」已跨入下月（即月底倒数第 N 天窗口内），把下月也纳入；跨年自动进位
 * 幂等由 ensureMonthlyGenerated 按目标月是否已有记录保证，重复调用安全
 */
export function resolveGenerateMonths(
  today: Date = new Date(),
): Array<{ year: number; month: number }> {
  const months: Array<{ year: number; month: number }> = [
    { year: today.getFullYear(), month: today.getMonth() },
  ];
  const ahead = new Date(today.getFullYear(), today.getMonth(), today.getDate() + MONTHLY_PRE_GENERATE_DAYS);
  if (ahead.getFullYear() !== today.getFullYear() || ahead.getMonth() !== today.getMonth()) {
    months.push({ year: ahead.getFullYear(), month: ahead.getMonth() });
  }
  return months;
}

export interface ScheduledPlanExecuteResult {
  taskType: ScheduledTaskType;
  skipped?: boolean;
  /** 因「非盘中时段」主动跳过：调用方不应标记今日已执行（保持 PENDING，次日再跑） */
  windowSkip?: boolean;
  reason?: string;
  planId?: number;
  result?: unknown;
}

/**
 * 定时计划执行器 — 纯业务逻辑，不读写 run_status
 */
export class ScheduledPlanExecutorService {
  /**
   * 执行单条规则（热点刷新 / 写周计划）
   * @param role TASK=到期任务；REMIND=到期日前一个工作日提醒（仅 MONTHLY 启用提前提醒时）
   * @param dateStr 指定生成日期 YYYY-MM-DD（预生成用）；缺省为今天
   * @param opts force=手动强制重跑；manual=手动触发（绕过收盘/数据过时门禁）
   */
  async execute(
    userId: number,
    rule: ScheduledPlanRow,
    role: 'TASK' | 'REMIND' = 'TASK',
    dateStr?: string,
    opts?: ScheduledExecuteOptions,
  ): Promise<ScheduledPlanExecuteResult> {
    const taskType = ((rule as { taskType?: string }).taskType || 'PLAN') as ScheduledTaskType;
    // 股市评估类任务（热点刷新/盯盘/周分析）只在交易日 09:30–15:00 自动执行；
    // 收盘后/未开盘/非交易日不再补跑（手动触发由 manual 放行）
    if (taskType !== 'PLAN' && !opts?.manual && !isEvaluationWindow()) {
      const reason = '非盘中时段（未开盘/已收盘），不评估股市';
      const logKey = `${rule.id}#${getBeijingParts().dateKey}#${reason}`;
      if (!evaluationSkipLogged.has(logKey)) {
        evaluationSkipLogged.add(logKey);
        logger.info(`[scheduledPlanExecutor] 定时任务跳过：${rule.name}（${reason}）`);
      }
      return { taskType, skipped: true, windowSkip: true, reason };
    }
    if (taskType === 'HOTSPOT_REFRESH') {
      const result = await this.executeHotspotRefresh(userId, rule.recurValue || 'today');
      return { taskType, result };
    }
    if (taskType === 'AI_ANALYSIS') {
      const result = await this.executeAiAnalysis(userId, rule, opts);
      return { taskType, result };
    }
    if (taskType === 'WEEKLY_ANALYSIS') {
      const result = await this.executePeriodReview(userId, rule, 'week');
      return { taskType, result };
    }
    if (taskType === 'MONTHLY_ANALYSIS') {
      const result = await this.executePeriodReview(userId, rule, 'month');
      return { taskType, result };
    }
    return this.executePlan(userId, rule, role, dateStr);
  }

  /**
   * 月度翻页预生成：确保规则在目标月份已生成固定计划
   * - 按天幂等：目标月内已有的计划（含软删）按日期建索引，缺哪天补哪天
   *   （此前「该月只要有任意一条就整月跳过」，会导致部分生成失败或规则编辑后剩余日期永远补不上）
   * - 任务日按自然日生成，不再做周末顺延；周末目标日改用提前提醒兜底
   * - 软删记录默认视为「已处理」（日历手动删除不复活）；reviveDeleted=true 时物理删旧行后重建
   *   （仅规则被编辑/重新启用时传入，代表用户希望按最新规则重新生成）
   * - 目标月可为当月或下月（月底前 MONTHLY_PRE_GENERATE_DAYS 天窗口内提前预生成下月）
   * @param year 目标年份
   * @param month 目标月份（0-based，与 JS Date 一致）
   */
  async ensureMonthlyGenerated(
    userId: number,
    rule: ScheduledPlanRow,
    year: number,
    month: number,
    opts?: { reviveDeleted?: boolean },
  ): Promise<boolean> {
    const db = getDb();
    const month1 = month + 1; // weekly_plans.plan_month 为 1-based

    // 一次性取出该规则该月已有计划（含软删），按本地日期建索引供逐日判重
    const existingRows = await db
      .select({ id: weeklyPlans.id, planDate: weeklyPlans.planDate, deletedAt: weeklyPlans.deletedAt })
      .from(weeklyPlans)
      .where(
        and(
          eq(weeklyPlans.userId, userId),
          eq(weeklyPlans.scheduledPlanId, rule.id),
          eq(weeklyPlans.planYear, year),
          eq(weeklyPlans.planMonth, month1),
        ),
      );
    const existingByDate = new Map<string, { id: number; deletedAt: Date | null }>();
    for (const row of existingRows) {
      if (!row.planDate) continue;
      existingByDate.set(formatDate(new Date(row.planDate as any)), {
        id: row.id,
        deletedAt: (row.deletedAt as Date | null) ?? null,
      });
    }

    const todayStr = formatDate(new Date());
    const lastDay = new Date(year, month + 1, 0).getDate();
    const days = (rule.recurValue || '')
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => n >= 1 && n <= 31);

    let generated = false;

    /** 指定日期无有效计划时生成（已过期日期跳过） */
    const ensurePlanOn = async (dateStr: string, role: 'TASK' | 'REMIND') => {
      if (dateStr <= todayStr) return; // 已过期/今天，跳过（今天由调度器兜底）
      const hit = existingByDate.get(dateStr);
      if (hit) {
        // 已有有效计划：不重复生成；软删记录默认保留删除状态，避免手动删除的计划复活
        if (!hit.deletedAt || !opts?.reviveDeleted) return;
        // 规则编辑/重新启用：清掉旧的软删占位行，按规则最新内容重建
        await db.delete(weeklyPlans).where(eq(weeklyPlans.id, hit.id));
        existingByDate.delete(dateStr);
      }
      await this.execute(userId, rule, role, dateStr);
      generated = true;
    };

    for (const d of days) {
      // 任务日按自然日落地（周末不顺延）
      const target = new Date(year, month, Math.min(d, lastDay));
      await ensurePlanOn(formatDate(target), 'TASK');

      // 周末目标日提前到周四/周五提醒；工作日按开关提前一个工作日
      for (const remind of resolveMonthlyRemindDates(target, !!rule.remindWorkdayBefore)) {
        await ensurePlanOn(formatDate(remind), 'REMIND');
      }
    }
    return generated;
  }

  /**
   * 更新上次执行日期（仅展示，不参与调度）
   */
  async markLastRunDate(id: number, dateStr?: string) {
    const todayStr = dateStr || formatDate(new Date());
    const db = getDb();
    await db
      .update(scheduledPlans)
      .set({ lastRunDate: todayStr, updatedAt: new Date() } as any)
      .where(eq(scheduledPlans.id, id));
  }

  /** 热点刷新（完整 AI 查询链路） */
  /**
   * 定时刷新热点风向：只刷新板块快照，不跑 LLM 荐股分析。
   * 为什么：原实现走 hotspotService.query() 全链路（数十次妙想调用 + 多次 LLM），
   * 单轮 2~3 分钟且任一环节失败都会让图表停在旧快照；定时任务只需要行情新鲜。
   */
  private async executeHotspotRefresh(_userId: number, recurValue: string) {
    const periodRaw = (recurValue || 'today').toLowerCase();
    const periods: HotspotPeriod[] =
      periodRaw === 'all' ? ['today', 'week', 'month'] : [periodRaw as HotspotPeriod];
    const results: unknown[] = [];
    for (const period of periods) {
      try {
        const out = await hotspotFetchService.refreshPeriodLive(period);
        results.push({
          period,
          dataSource: 'live',
          chartFetchedAt: out.chartFetchedAt,
          recommendFetchedAt: out.recommendFetchedAt,
        });
      } catch (e: any) {
        // 单个周期失败不影响其余周期；保留旧快照并记录原因
        const msg = e?.message || String(e);
        logger.warn(`[scheduledPlanExecutor] 热点刷新失败 period=${period}: ${msg}`);
        results.push({ period, dataSource: 'stale_snapshot', liveError: msg });
      }
    }
    return results;
  }

  /** 写周计划 / 交割提醒 */
  private async executePlan(
    userId: number,
    rule: ScheduledPlanRow,
    role: 'TASK' | 'REMIND' = 'TASK',
    dateStr?: string,
  ): Promise<ScheduledPlanExecuteResult> {
    const today = new Date();
    // 预生成时使用指定日期；缺省为今天
    const todayStr = dateStr || formatDate(today);
    const type = rule.recurType as ScheduledRecurType;
    const id = rule.id;

    if (type === 'DELIVERY') {
      const result = await weeklyPlanService.generateReminderPlans(
        userId,
        today.getFullYear(),
        today.getMonth() + 1,
      );
      return { taskType: 'PLAN', result };
    }

    const db = getDb();
    const existing = await db
      .select({ id: weeklyPlans.id })
      .from(weeklyPlans)
      .where(
        and(
          eq(weeklyPlans.userId, userId),
          eq(weeklyPlans.scheduledPlanId, id),
          eq(weeklyPlans.planDate, todayStr as any),
        ),
      )
      .limit(1);

    // 判重含软删记录：保证「日历删除单条后不复活」以及「规则修改/重启重新预生成时跳过已删除日期」
    if (existing.length > 0) {
      return {
        taskType: 'PLAN',
        skipped: true,
        reason: '今日计划已存在',
        planId: existing[0].id,
      };
    }

    // 提醒计划：内容加前缀、颜色用警示橙，便于在日历中区分
    const isRemind = role === 'REMIND';
    const result = await weeklyPlanService.createWeeklyPlan(userId, {
      action: rule.action as 'BUY' | 'SELL' | 'WATCH',
      stockCode: rule.stockCode || '',
      stockName: rule.stockName || '',
      // 标题取规则名称，避免日历列表中无标题
      title: rule.name || rule.stockName || '',
      // 周末目标日会在周四、周五各生成一条提醒，提前天数不固定，"明日执行"不再准确
      content: isRemind
        ? `【提前提醒】请提前安排「${rule.name}」${rule.content ? '\n' + rule.content : ''}`
        : (rule.content || undefined),
      color: isRemind ? '#e6a23c' : (rule.color || '#409eff'),
      note: rule.note || undefined,
      priority: (rule.priority as 1 | 2 | 3) || 2,
      planDate: todayStr,
      source: 'SCHEDULE',
      scheduledPlanId: id,
    });

    logger.info(`定时计划已执行: id=${id}, type=${type}, date=${todayStr}, role=${role}`);
    return { taskType: 'PLAN', result };
  }

  /**
   * AI 盯盘分析（核心功能：定时分析大盘动向 + 板块热度，情绪/方向/变化/信号 四方向，仅 A 股交易日执行）
   * 数据流：大盘广度(marketBreadthService 新鲜多源链) + 板块热度(refreshForAiQuery) 注入 →
   *        LLM 按 aiTemplate 生成四方向分析 → 落库 scheduled_ai_runs → 前端「今日盯盘」卡片结构化展示。
   * - 交易日门禁：非交易日（周末+法定节假日）直接 skipped，不落库
   * - 时段门禁：收盘后/未开盘由 execute() 统一拦截（手动触发 manual 放行）
   * - 数据门禁：大盘广度/热点快照非当日或非实时时跳过，不用过期数据评估股市
   * - 判重：同一规则同一天仅执行一次（定时自动执行默认 SKIP，避免重复消耗 LLM）
   * - force：手动强制重跑时传入，先软删当日该规则旧记录再写入新版本（覆盖「今日已分析」）
   */
  private async executeAiAnalysis(userId: number, rule: ScheduledPlanRow, opts?: ScheduledExecuteOptions) {
    const db = getDb();
    const todayStr = formatDate(new Date());
    const aiTemplate = ((rule as { aiTemplate?: string | null }).aiTemplate || '').trim();

    // 交易日门禁（A 股开盘才执行）
    if (!isTradingDay(todayStr)) {
      return { status: 'SKIP', reason: '非交易日' };
    }

    // 判重：同一规则同一天只跑一次；force=true 时不做 SKIP，而是软删旧记录后重跑（手动重新执行）
    const existed = await db
      .select({ id: scheduledAiRuns.id })
      .from(scheduledAiRuns)
      .where(
        and(
          eq(scheduledAiRuns.userId, userId),
          eq(scheduledAiRuns.ruleId, rule.id),
          eq(scheduledAiRuns.planDate, todayStr as any),
          isNull(scheduledAiRuns.deletedAt),
        ),
      )
      .limit(1);
    if (existed.length > 0 && !opts?.force) {
      return { status: 'SKIP', reason: '今日已分析' };
    }
    if (!aiTemplate) {
      return { status: 'ERROR', errorMessage: '未配置AI提示词模板' };
    }

    // 手动强制重跑：软删当日已有该规则的旧结果，避免同 ruleId+planDate 出现多版本脏数据（前端按槽位取最新）
    if (opts?.force && existed.length > 0) {
      await db
        .update(scheduledAiRuns)
        .set({ deletedAt: new Date(), updatedAt: new Date() } as any)
        .where(
          and(
            eq(scheduledAiRuns.userId, userId),
            eq(scheduledAiRuns.ruleId, rule.id),
            eq(scheduledAiRuns.planDate, todayStr as any),
            isNull(scheduledAiRuns.deletedAt),
          ),
        );
      logger.info(`[scheduledPlanExecutor] 手动强制重跑 AI 盯盘：软删旧结果 ruleId=${rule.id}, date=${todayStr}`);
    }

    const now = new Date();
    const nowHm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const datetimeStr = `${todayStr} ${nowHm}`;

    // 解析大模型（复用热点风向默认模型，缺失则记录失败）
    let model: any;
    try {
      model = await hotspotService.resolveHotspotAiModel();
    } catch (e: any) {
      const msg = e?.message || String(e);
      await this.insertAiRun(userId, rule, rule.name, null, null, null, 'ERROR', msg);
      return { status: 'ERROR', errorMessage: msg };
    }

    // 组装输入：注入当日热点权威块（板块方向 top + 大盘广度），无快照则注入禁止编造提示
    const question = [
      `当前时间：${datetimeStr}`,
      `分析方向：${rule.name}`,
      '请按本方向模板完成 A 股盯盘分析，并严格返回约定 JSON 信封。',
      '重要判断规则：必须综合【大盘广度】（涨跌家数/涨停跌停/指数/成交额）与【板块热度】综合判断 viewpoint。',
      '若跌家数显著多于涨家数（或涨跌比 < 1、跌停明显增多、主要指数下跌），即便存在领涨板块，',
      'viewpoint 也不得为「看多」，应判「中性/震荡」或「看空」，并在 summary 中注明结构性行情/赚钱效应差等特征。',
      '禁止仅凭涨幅榜领涨板块判定「看多」；无大盘广度数据时标注「暂无权威数据」。',
    ].join('\n');

    // ① 大盘广度实时刷新（关键公共接口，东财盘中数据 + 完整性校验/10 次重试；失败保留旧 market.json 并继续分析）
    try {
      await marketBreadthService.refresh();
    } catch (e: any) {
      logger.warn(`[scheduledPlanExecutor] 大盘广度刷新失败，降级旧快照: ${e?.message || e}`);
    }

    // ② 今日板块/推荐快照刷新：每次定时任务均重拉板块涨跌并重新打分
    // （同日分值 upsert 覆盖为最新涨跌幅，保证热度与午后行情同步；失败降级旧快照不阻断分析）
    let hotspotRefresh: Awaited<ReturnType<typeof hotspotFetchService.refreshForAiQuery>> | null = null;
    try {
      hotspotRefresh = await hotspotFetchService.refreshForAiQuery('today');
    } catch (e: any) {
      logger.warn(`[scheduledPlanExecutor] 今日热点刷新失败，降级旧快照: ${e?.message || e}`);
    }

    // ③ 数据新鲜度门禁：大盘广度/热点快照非当日或非实时（stale_snapshot）时不评估，
    // 避免用过期数据给出误导性盯盘结论；手动触发（manual）按用户显式意图放行。
    if (!opts?.manual) {
      const freshness = assessAiWatchDataFreshness({
        now: new Date(),
        breadth: marketBreadthService.read(),
        hotspot: hotspotRefresh,
      });
      if (!freshness.fresh) {
        logger.warn(`[scheduledPlanExecutor] AI 盯盘跳过：数据过时（${freshness.reason}）ruleId=${rule.id}`);
        return { status: 'SKIP', reason: `数据过时：${freshness.reason}` };
      }
    }

    // ④ 股票级当天最新：规则绑定股票时，北京时间 15:00 后已成功检查过则跳过；
    //    方向型规则（stock_code 为空）继续沿用上面 workflow 的 rule+planDate 幂等。
    const watchStockCode = String(rule.stockCode || '').trim();
    if (watchStockCode && !opts?.force) {
      const latestMap = await getLatestMap(userId, 'SCHEDULED_AI_WATCH', [watchStockCode]);
      const latestRow = latestMap.get(watchStockCode);
      if (latestRow && isCheckFreshForNow(latestRow.validDate)) {
        logger.info(
          `[scheduledPlanExecutor] AI 盯盘跳过：当天15:00后已分析 ruleId=${rule.id}, code=${watchStockCode}`,
        );
        return { status: 'SKIP', reason: '当天15:00后已分析' };
      }
    }

    const userInput = hotspotSnapshotService.enrichUserInput(question, 'today');

    // ── M1 第 2 条：定时 AI 盯盘全量走工作流 ──────────────────────────────
    // 触发（60s 扫描）与前置刷新/后置落库仍留在本条链路：
    //   Job → executeAiAnalysis → [工作流：buildContext→llm→normalize] → insertAiRun
    // 工作流内无写副作用节点，失败直接记 ERROR，不回退 legacy 直连。
    const outcome = await this.runAiWatchWorkflow(userId, rule, {
      userInput,
      template: aiTemplate,
      modelId: Number(model.id),
      ruleName: rule.name,
      planDate: todayStr,
    });
    if (outcome.replay) {
      // 同一 (workflow, idemKey) 已有 run：说明本窗口已执行过，直接跳过，避免重复落库
      logger.info(`[scheduledPlanExecutor] AI 盯盘工作流幂等命中，跳过落库 ruleId=${rule.id}, date=${todayStr}`);
      return { status: 'SKIP', reason: '工作流幂等命中' };
    }
    if (outcome.ok && outcome.data) {
      const data = outcome.data;
      const written = await this.insertAiRun(
        userId,
        rule,
        data.direction,
        userInput,
        data.resultText,
        data.parseResult,
        data.status,
        data.status === 'ERROR' ? 'AI 返回为空' : null,
      );
      // 并发下另一路已写入同日有效行：本次结果作废，按「今日已分析」跳过
      if (!written.inserted) return { status: 'SKIP', reason: '今日已分析' };
      // 成功才登记股票级「当天最新检查」；失败不写，保证可重试
      if (watchStockCode) {
        await markSuccess({
          userId,
          scene: 'SCHEDULED_AI_WATCH',
          stockCode: watchStockCode,
          result: data.parseResult,
          runId: outcome.runId ?? null,
        });
      }
      return { status: data.status, parseResult: data.parseResult };
    }
    const msg = outcome.errorMessage || '工作流执行失败';
    logger.warn(`[scheduledPlanExecutor] AI 盯盘工作流失败（fail_fast）: ${msg}`);
    const written = await this.insertAiRun(userId, rule, rule.name, userInput, null, null, 'ERROR', msg);
    if (!written.inserted) return { status: 'SKIP', reason: '今日已分析' };
    return { status: 'ERROR', errorMessage: msg };
  }

  /**
   * 执行 scheduled_ai_watch_v1，并把节点输出收敛成落库所需字段
   * idemKey 用「用户+规则+日期」：同一时间窗重复触发只有第一次真正建 run 并调用 LLM
   */
  private async runAiWatchWorkflow(
    userId: number,
    rule: ScheduledPlanRow,
    params: Record<string, any>,
  ): Promise<{
    ok: boolean;
    replay: boolean;
    data?: any;
    errorMessage?: string;
    runId?: number;
    /** 配额类失败：调用方不能回落 legacy */
    fallbackBlocked?: 'quota_exceeded' | 'quota_preflight' | null;
  }> {
    const idemKey = `scheduled_ai_watch:${userId}:${rule.id}:${params.planDate}`;
    try {
      const outcome = await runWorkflow({
        workflowKey: SCHEDULED_AI_WATCH_WORKFLOW_KEY,
        userId,
        triggerType: 'SCHEDULED',
        input: params,
        bizKey: idemKey,
        idemKey,
      });
      if (outcome.idempotentReplay) {
        return { ok: false, replay: true };
      }
      if (outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') {
        return {
          ok: false,
          replay: false,
          runId: outcome.runId,
          errorMessage: outcome.errorMessage || `工作流状态 ${outcome.status}`,
          fallbackBlocked: outcome.fallbackBlocked ?? null,
        };
      }
      const output = (outcome.output ?? null) as Record<string, any> | null;
      if (!output || typeof output !== 'object') {
        return { ok: false, replay: false, runId: outcome.runId, errorMessage: '工作流未返回归一化结果' };
      }
      return {
        ok: true,
        replay: false,
        runId: outcome.runId,
        data: {
          direction: String(output.direction ?? rule.name),
          resultText: String(output.resultText ?? ''),
          parseResult: output.parseResult ?? null,
          status: String(output.status ?? 'ERROR'),
        },
      };
    } catch (e: any) {
      return { ok: false, replay: false, errorMessage: e?.message || String(e) };
    }
  }

  /**
   * 周分析定时汇总（每交易日 10:00 生成周度复盘报告并落库，供首页卡片读取）
   * - 交易日门禁：非交易日（周末+法定节假日）直接 skipped，不落库
   * - 每用户每天一份：当日已有记录（定时/手动）则跳过
   */
  private async executePeriodReview(userId: number, rule: ScheduledPlanRow, period: 'week' | 'month') {
    const db = getDb();
    const todayStr = formatDate(new Date());
    const periodLabel = period === 'week' ? '周复盘' : '月复盘';

    // 交易日门禁（trigger 的 WORKDAY 只排周末，法定节假日由此兜底）
    if (!isTradingDay(todayStr)) {
      return { status: 'SKIP', reason: '非交易日' };
    }

    // 月度：仅每月首个交易日生成（即使规则按天触发也只产一份）
    if (period === 'month') {
      let firstTrading = `${todayStr.slice(0, 7)}-01`;
      while (!isTradingDay(firstTrading)) firstTrading = nextTradingDay(firstTrading);
      if (todayStr !== firstTrading) {
        return { status: 'SKIP', reason: '非本月首个交易日' };
      }
    }

    // 判重：当日同周期已有记录（每用户每天每周期一份）
    const existed = await db
      .select({ id: weeklyAnalysisRuns.id })
      .from(weeklyAnalysisRuns)
      .where(
        and(
          eq(weeklyAnalysisRuns.userId, userId),
          eq(weeklyAnalysisRuns.planDate, todayStr as any),
          eq(weeklyAnalysisRuns.period, period),
          isNull(weeklyAnalysisRuns.deletedAt),
        ),
      )
      .limit(1);
    if (existed.length > 0) {
      return { status: 'SKIP', reason: `今日已生成${periodLabel}` };
    }

    try {
      // idemKey 只在定时路径传：防止同一交易日多进程/多路扫描重复调 LLM（手动路径不受影响）
      const out = await hotspotService.queryPeriodReview(
        userId,
        { period },
        { idemKey: `period_review:${userId}:${period}:${todayStr}`, triggerType: 'SCHEDULED' },
      );
      await hotspotService.savePeriodReviewRun(userId, out, {
        source: 'SCHEDULE',
        period,
        ruleId: rule.id,
        runTime: rule.runTime || null,
      });
      return { status: out.result?.parseResult ? 'DONE' : 'ERROR', dataFetchedAt: out.dataFetchedAt };
    } catch (e: any) {
      // 工作流幂等命中：当日已由另一路生成，不落 ERROR 行
      if (e instanceof WeeklyReviewReplayError) {
        logger.info(`[scheduledPlanExecutor] 周期复盘工作流幂等命中，跳过 ruleId=${rule.id}, period=${period}, date=${todayStr}`);
        return { status: 'SKIP', reason: '工作流幂等命中' };
      }
      const msg = e?.message || String(e);
      logger.error(`${periodLabel}定时生成失败 ruleId=${rule.id}: ${msg}`);
      await hotspotService
        .savePeriodReviewRun(userId, null, { source: 'SCHEDULE', period, ruleId: rule.id, runTime: rule.runTime || null, errorMessage: msg })
        .catch((e2: any) => logger.error(`${periodLabel}失败记录落库异常: ${e2?.message || e2}`));
      return { status: 'ERROR', errorMessage: msg };
    }
  }

  /**
   * 写入 AI 盯盘分析结果
   * 同日唯一性由 DB 生成列 active_uniq_key + 唯一索引兜底（见迁移 171）：
   * service 的前置判重是 check-then-act，并发触发时两路都会通过；此处撞唯一键即视为
   * 「另一路已写今日有效行」，返回 inserted=false 由调用方按 SKIP 处理，绝不补写第二行。
   */
  private async insertAiRun(
    userId: number,
    rule: ScheduledPlanRow,
    direction: string,
    input: string | null,
    result: string | null,
    parseResult: Record<string, any> | null,
    status: string,
    errorMessage: string | null,
  ): Promise<{ inserted: boolean }> {
    const db = getDb();
    const todayStr = formatDate(new Date());
    try {
      await db.insert(scheduledAiRuns).values({
        uuid: generateUuid(),
        userId,
        ruleId: rule.id,
        planDate: todayStr as any,
        runTime: (rule as { runTime?: string | null }).runTime || null,
        name: rule.name,
        direction,
        template: (rule as { aiTemplate?: string | null }).aiTemplate || null,
        input: input || null,
        result: result || null,
        parseResult: parseResult || null,
        status,
        errorMessage: errorMessage || null,
      } as any);
    } catch (e: any) {
      if (isDuplicateKeyError(e)) {
        logger.warn(`AI盯盘分析并发去重命中唯一键，跳过写入: ruleId=${rule.id}, date=${todayStr}`);
        return { inserted: false };
      }
      throw e;
    }
    logger.info(`AI盯盘分析已落库: ruleId=${rule.id}, status=${status}, direction=${direction}, date=${todayStr}`);
    return { inserted: true };
  }
}

export const scheduledPlanExecutor = new ScheduledPlanExecutorService();
