import { eq, and, desc, asc, isNull, count, inArray, gte } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { scheduledPlans, weeklyPlans, scheduledAiRuns } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { scheduledPlanTrigger } from './scheduledPlanTrigger.service.js';
import { scheduledPlanExecutor } from './scheduledPlanExecutor.service.js';
import { weeklyPlanService } from './weeklyPlan.service.js';
import { deliveryRuleName, type DeliveryType } from '../constants/deliveryCalendars.js';
import type {
  CreateScheduledPlanDto,
  UpdateScheduledPlanDto,
  ScheduledRecurType,
  ScheduledTaskType,
} from '../types/index.js';
import type { ScheduledPlanRow } from './scheduledPlanExecutor.service.js';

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

/** 下一工作日（跳过周末） */
function nextWorkday(date: Date): Date {
  const result = new Date(date);
  while (isWeekend(result)) {
    result.setDate(result.getDate() + 1);
  }
  return result;
}

/** 校验 HH:mm */
function normalizeRunTime(runTime?: string | null): string | null {
  if (runTime == null || String(runTime).trim() === '') return null;
  const raw = String(runTime).trim();
  if (!/^\d{2}:\d{2}$/.test(raw)) {
    throw new Error('执行时刻格式须为 HH:mm');
  }
  const [hh, mm] = raw.split(':').map((s) => parseInt(s, 10));
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new Error('执行时刻超出有效范围');
  }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * 定时计划服务 — CRUD（调度与执行见 trigger / executor）
 */
export class ScheduledPlanService {
  /**
   * 用户无任何规则时，幂等补种默认「交易日10点 / 14点刷新热点风向」
   */
  private async ensureDefaultHotspotRule(userId: number) {
    const db = getDb();
    const totalResult = await db
      .select({ total: count() })
      .from(scheduledPlans)
      .where(and(eq(scheduledPlans.userId, userId), isNull(scheduledPlans.deletedAt)));
    if ((totalResult[0]?.total || 0) > 0) return;

    await this.create(userId, {
      name: '交易日10点刷新热点风向',
      enabled: true,
      taskType: 'HOTSPOT_REFRESH',
      recurType: 'WORKDAY',
      recurValue: 'today',
      runTime: '10:00',
    });
    await this.create(userId, {
      name: '交易日14点刷新热点风向',
      enabled: true,
      taskType: 'HOTSPOT_REFRESH',
      recurType: 'WORKDAY',
      recurValue: 'today',
      runTime: '14:00',
    });
    logger.info(`已为用户 ${userId} 种子默认热点定时规则（10:00 / 14:00）`);
  }

  /**
   * 幂等补种 3 条内置交割日规则（股指期货 / ETF期权 / 富时A50）
   * 当用户没有任何 DELIVERY 规则时插入；默认全部 enabled，保持现行为
   */
  private async ensureDefaultDeliveryRules(userId: number) {
    const db = getDb();
    const countResult = await db
      .select({ total: count() })
      .from(scheduledPlans)
      .where(
        and(
          eq(scheduledPlans.userId, userId),
          eq(scheduledPlans.recurType, 'DELIVERY'),
          isNull(scheduledPlans.deletedAt),
        ),
      );
    if ((countResult[0]?.total || 0) > 0) return;

    const types: DeliveryType[] = ['INDEX_FUTURES', 'ETF_OPTIONS', 'A50'];
    for (const type of types) {
      await this.create(userId, {
        name: deliveryRuleName(type),
        enabled: true,
        taskType: 'PLAN',
        recurType: 'DELIVERY',
        recurValue: '',
        action: 'WATCH',
        deliveryType: type,
      });
    }
    logger.info(`已为用户 ${userId} 种子内置交割日规则（${types.length} 条）`);
  }

  /**
   * 幂等补种默认月度规则（用户没有任何 MONTHLY 规则时）
   * 生成后经 create → previewGenerate 自动写入当月计划日历
   */
  private async ensureDefaultMonthlyRules(userId: number) {
    const db = getDb();
    const countResult = await db
      .select({ total: count() })
      .from(scheduledPlans)
      .where(
        and(
          eq(scheduledPlans.userId, userId),
          eq(scheduledPlans.recurType, 'MONTHLY'),
          isNull(scheduledPlans.deletedAt),
        ),
      );
    if ((countResult[0]?.total || 0) > 0) return;

    await this.create(userId, {
      name: '月度持仓检查',
      enabled: true,
      taskType: 'PLAN',
      recurType: 'MONTHLY',
      recurValue: '14',
      action: 'WATCH',
      content: '每月14日进行持仓检查，校验盈利模式与警戒/撤离价格',
    });
    await this.create(userId, {
      name: '下月操作计划',
      enabled: true,
      taskType: 'PLAN',
      recurType: 'MONTHLY',
      recurValue: '28',
      action: 'WATCH',
      content: '每月28日制定下月操作计划',
    });
    logger.info(`已为用户 ${userId} 种子默认月度规则`);
  }

  /**
   * AI 盯盘分析返回的统一 JSON 信封约束（四时段共用，拼在各方向模板之后）
   */
  private static readonly AI_JSON_ENVELOPE = `\n\n请严格按照以下 JSON 信封返回，只输出合法 JSON，不要用 markdown 代码围栏，不要输出任何额外说明文字：
{
  "date": "YYYY-MM-DD",
  "time": "HH:mm",
  "direction": "当前方向",
  "viewpoint": "看多|看空|中性|震荡",
  "level": "强|中|弱",
  "summary": "不超过120字的结论",
  "points": ["3到4条关键依据"],
  "risk": "不超过60字的风险提示",
  "suggestion": "不超过40字的操作建议（仅资讯性，不构成投资建议）"
}
字段缺失或暂无权威数据时写"暂无权威数据"，禁止编造数值。`;

  /**
   * AI 盯盘四时段模板（方向 → { 时段含义, 关注要点 }）
   */
  private static readonly AI_TEMPLATES: Array<{
    name: string;
    direction: string;
    runTime: string;
    focus: string;
  }> = [
    {
      name: '盘中看情绪（开盘30分钟）',
      direction: '情绪',
      runTime: '09:35',
      focus:
        '你现在是A股盘口情绪分析师。请聚焦开盘30分钟的市场情绪冷热：涨跌家数对比、涨停/跌停数量、板块异动与资金试探方向，判断资金是热是冷。结合涨跌家数与板块异动，给出开盘阶段市场情绪的关键结论与风险提示。',
    },
    {
      name: '盘中看方向（热点板块）',
      direction: '方向',
      runTime: '10:00',
      focus:
        '你现在是A股热点板块方向分析师。请聚焦半日交易后的热点板块方向：领涨板块的连续性与强度、有无明确主线、板块间是否发生轮动，判断当日市场主线方向。结合当日热点 top 板块给出主线判断与右侧建议。',
    },
    {
      name: '盘中看变化（午后资金）',
      direction: '变化',
      runTime: '13:05',
      focus:
        '你现在是A股午后资金变化分析师。请聚焦午后开盘的新资金是否进场、午后板块是否切换、量能是否放大/萎缩，判断下午行情能否延续。结合量能与板块切换给出午后延续性判断。',
    },
    {
      name: '盘中看信号（尾盘）',
      direction: '信号',
      runTime: '14:35',
      focus:
        '你现在是A股尾盘信号分析师。请聚焦尾盘半小时的有效信号：尾盘拉升/砸盘、量价配合、资金回流或流出，收敛当日判断并对次日预期作前瞻。结合当日盘面给出收敛结论与次日关注点。',
    },
  ];

  /**
   * 补种 4 条「盘中AI分析」规则（情绪/方向/变化/信号）
   * 幂等播种：仅当该用户一条 AI_ANALYSIS 规则都不存在时才创建，已存在则跳过。
   * 注意：绝不能在每次 list 调用时「软删重建」——那会导致规则 id 每 60s 漂移，
   * 进而使 executeAiAnalysis 的 ruleId+planDate 判重失效，同一天重复生成相似分析。
   * 模板内容更新改为由用户在「定时计划」页手动删除后重新播种，此处不做自动刷新。
   */
  private async ensureDefaultAiAnalysisRules(userId: number) {
    const db = getDb();

    // 幂等判断：只要存在任意一条未删除的 AI_ANALYSIS 规则即跳过，保持 id 稳定
    const existing = await db
      .select({ id: scheduledPlans.id })
      .from(scheduledPlans)
      .where(
        and(
          eq(scheduledPlans.userId, userId),
          eq(scheduledPlans.taskType, 'AI_ANALYSIS'),
          isNull(scheduledPlans.deletedAt),
        ),
      )
      .limit(1);
    if (existing.length > 0) {
      return;
    }

    for (const tpl of ScheduledPlanService.AI_TEMPLATES) {
      await this.create(userId, {
        name: tpl.name,
        enabled: true,
        taskType: 'AI_ANALYSIS',
        recurType: 'WORKDAY',
        recurValue: '',
        runTime: tpl.runTime,
        action: 'WATCH',
        aiTemplate: tpl.focus + ScheduledPlanService.AI_JSON_ENVELOPE,
      });
    }
    logger.info(`已为用户 ${userId} 种子盘中AI分析规则（${ScheduledPlanService.AI_TEMPLATES.length} 条）`);
  }

  /**
   * 补种内置「周分析·交易日10点汇总」规则
   * 幂等：仅当该用户不存在任何未删除的 WEEKLY_ANALYSIS 规则时创建（老用户也能补种）
   */
  private async ensureDefaultWeeklyAnalysisRule(userId: number) {
    const db = getDb();
    const existing = await db
      .select({ id: scheduledPlans.id })
      .from(scheduledPlans)
      .where(
        and(
          eq(scheduledPlans.userId, userId),
          eq(scheduledPlans.taskType, 'WEEKLY_ANALYSIS'),
          isNull(scheduledPlans.deletedAt),
        ),
      )
      .limit(1);
    if (existing.length > 0) return;

    await this.create(userId, {
      name: '周分析·交易日10点汇总',
      enabled: true,
      taskType: 'WEEKLY_ANALYSIS',
      recurType: 'WORKDAY',
      recurValue: '',
      runTime: '10:00',
      action: 'WATCH',
    });
    logger.info(`已为用户 ${userId} 种子周分析定时规则（交易日 10:00）`);
  }

  /**
   * 列表（当前用户）；首次为空时自动补种默认热点 / 内置交割日 / 默认月度规则 / 盘中AI分析 / 周分析
   */
  async list(userId: number, params: { enabled?: boolean; recurType?: string; taskType?: string; name?: string } = {}) {
    await this.ensureDefaultHotspotRule(userId);
    await this.ensureDefaultDeliveryRules(userId);
    await this.ensureDefaultMonthlyRules(userId);
    await this.ensureDefaultAiAnalysisRules(userId);
    await this.ensureDefaultWeeklyAnalysisRule(userId);
    await scheduledPlanTrigger.refreshTodayStatusForUser(userId);

    const db = getDb();
    const conditions = [eq(scheduledPlans.userId, userId), isNull(scheduledPlans.deletedAt)];
    if (params.enabled !== undefined) {
      conditions.push(eq(scheduledPlans.enabled, params.enabled));
    }
    if (params.recurType) {
      conditions.push(eq(scheduledPlans.recurType, params.recurType));
    }
    if (params.taskType) {
      conditions.push(eq(scheduledPlans.taskType, params.taskType));
    }
    if (params.name) {
      conditions.push(eq(scheduledPlans.name, params.name));
    }
    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(scheduledPlans).where(where);
    const list = await db
      .select()
      .from(scheduledPlans)
      .where(where)
      .orderBy(desc(scheduledPlans.createdAt));
    return { list, total: totalResult[0]?.total || 0 };
  }

  /**
   * 查询某日 AI 盯盘分析结果（按 runTime 升序）
   * @param date YYYY-MM-DD，缺省今天
   */
  async getAiRuns(userId: number, date?: string) {
    const db = getDb();
    const planDate = date || formatDate(new Date());
    const rows = await db
      .select()
      .from(scheduledAiRuns)
      .where(
        and(
          eq(scheduledAiRuns.userId, userId),
          eq(scheduledAiRuns.planDate, planDate as any),
          isNull(scheduledAiRuns.deletedAt),
        ),
      )
      .orderBy(asc(scheduledAiRuns.runTime));
    return rows;
  }

  /**
   * 软删所有"同名同配置"规则（name + recurType + recurValue 精确匹配），返回删除条数
   */
  async softDeleteBatch(userId: number, data: { name: string; recurType: string; recurValue?: string }) {
    const db = getDb();
    const conditions = [
      eq(scheduledPlans.userId, userId),
      eq(scheduledPlans.name, data.name),
      eq(scheduledPlans.recurType, data.recurType as any),
      isNull(scheduledPlans.deletedAt),
    ];
    if (data.recurValue !== undefined) {
      conditions.push(eq(scheduledPlans.recurValue, data.recurValue));
    }
    const where = and(...conditions);
    const rows = await db.select({ id: scheduledPlans.id }).from(scheduledPlans).where(where);
    if (rows.length > 0) {
      const ids = rows.map((r) => r.id);
      await db
        .update(scheduledPlans)
        .set({ deletedAt: new Date(), deletedBy: String(userId), updatedAt: new Date() } as any)
        .where(inArray(scheduledPlans.id, ids));
      // 双向联动：清理这些规则已生成、未到期的计划
      const todayStr = formatDate(new Date());
      await db
        .update(weeklyPlans)
        .set({ deletedAt: new Date(), deletedBy: String(userId), updatedAt: new Date() } as any)
        .where(
          and(
            eq(weeklyPlans.userId, userId),
            inArray(weeklyPlans.scheduledPlanId, ids),
            isNull(weeklyPlans.deletedAt),
            eq(weeklyPlans.status, 'PENDING'),
            gte(weeklyPlans.planDate, todayStr as any),
          ),
        );
      // 若包含交割日规则，刷新当月交割日提醒
      if (data.recurType === 'DELIVERY') {
        const now = new Date();
        await weeklyPlanService.generateReminderPlans(userId, now.getFullYear(), now.getMonth() + 1);
      }
    }
    logger.info(`定时计划批量删除 ${rows.length} 条: name=${data.name}, type=${data.recurType}`);
    return { deleted: rows.length, ids: rows.map((r) => r.id) };
  }

  /**
   * 按 ID 查询（校验归属）
   */
  async getById(userId: number, id: number) {
    const db = getDb();
    const rows = await db
      .select()
      .from(scheduledPlans)
      .where(
        and(
          eq(scheduledPlans.id, id),
          eq(scheduledPlans.userId, userId),
          isNull(scheduledPlans.deletedAt),
        ),
      )
      .limit(1);
    return rows[0] || null;
  }

  /**
   * 校验并规范化 recurValue
   */
  private normalizeRecur(
    taskType: ScheduledTaskType,
    recurType: ScheduledRecurType,
    recurValue?: string,
  ): string {
    if (taskType === 'HOTSPOT_REFRESH') {
      if (recurType !== 'WORKDAY') {
        throw new Error('刷新热点风向仅支持交易日周期');
      }
      const period = (recurValue || 'today').trim().toLowerCase();
      if (!['today', 'week', 'month', 'all'].includes(period)) {
        throw new Error('热点周期须为 today / week / month / all');
      }
      return period;
    }

    // AI 盯盘分析：仅支持交易日周期，recurValue 无意义
    if (taskType === 'AI_ANALYSIS') {
      if (recurType !== 'WORKDAY') {
        throw new Error('盘中AI分析仅支持交易日周期');
      }
      return '';
    }

    if (recurType === 'DELIVERY') return '';
    if (recurType === 'WORKDAY') return '';
    if (recurType === 'WEEKLY') {
      const raw = (recurValue || '').trim();
      if (!raw) throw new Error('每周计划须选择至少一个星期');
      const days = raw.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => n >= 1 && n <= 7);
      if (days.length === 0) throw new Error('每周计划星期取值无效（1-7）');
      return [...new Set(days)].sort((a, b) => a - b).join(',');
    }
    if (recurType === 'MONTHLY') {
      const raw = (recurValue || '').trim();
      if (!raw) throw new Error('每月计划须选择至少一个日期');
      const days = raw
        .split(',')
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => n >= 1 && n <= 31);
      if (days.length === 0) throw new Error('每月计划日期须为 1-31');
      return [...new Set(days)].sort((a, b) => a - b).join(',');
    }
    throw new Error('不支持的周期类型');
  }

  /**
   * 新建
   */
  async create(userId: number, data: CreateScheduledPlanDto) {
    const db = getDb();
    const taskType: ScheduledTaskType = data.taskType || 'PLAN';
    // AI 盯盘分析 / 周分析汇总强制交易日周期
    const recurType: ScheduledRecurType =
      taskType === 'AI_ANALYSIS' || taskType === 'WEEKLY_ANALYSIS' ? 'WORKDAY' : data.recurType;
    const recurValue = this.normalizeRecur(taskType, recurType, data.recurValue);
    const runTime = normalizeRunTime(data.runTime);
    if ((taskType === 'HOTSPOT_REFRESH' || taskType === 'AI_ANALYSIS' || taskType === 'WEEKLY_ANALYSIS') && !runTime) {
      throw new Error('该任务类型须指定执行时刻');
    }
    const isNoStockTask = taskType === 'HOTSPOT_REFRESH' || taskType === 'AI_ANALYSIS' || taskType === 'WEEKLY_ANALYSIS';
    const action = data.action || 'WATCH';
    const todayStr = formatDate(new Date());

    const insertData: Record<string, any> = {
      uuid: generateUuid(),
      userId,
      name: data.name,
      enabled: data.enabled !== false,
      taskType,
      recurType,
      recurValue,
      runTime,
      remindWorkdayBefore: isNoStockTask ? false : data.remindWorkdayBefore === true,
      action: isNoStockTask ? 'WATCH' : action,
      stockCode: isNoStockTask ? '' : (data.stockCode || ''),
      stockName: isNoStockTask ? '' : (data.stockName || ''),
      content: isNoStockTask ? null : (data.content || null),
      priority: data.priority || 2,
      color: data.color || '#409eff',
      note: data.note || null,
      runStatus: 'PENDING',
      statusDate: todayStr,
    };

    // AI 盯盘分析：透传内置提示词模板
    if (data.aiTemplate !== undefined) {
      insertData.aiTemplate = data.aiTemplate;
    }

    // 内置交割日规则专用：透传 deliveryType，区分 3 条交割日规则；空值表示用户自建全量交割日提醒
    if (data.deliveryType !== undefined) {
      insertData.deliveryType = data.deliveryType;
    }

    const result = await db.insert(scheduledPlans).values(insertData as any).$returningId();
    const id = result[0]?.id;
    logger.info(`定时计划已创建: id=${id}, name=${data.name}, task=${taskType}, type=${recurType}`);

    // 保存成功后自动预生成当月剩余任务日计划（失败仅日志，不影响规则创建）
    try {
      await this.previewGenerate(userId, id);
    } catch (error: any) {
      logger.warn(`定时计划预生成失败 id=${id}: ${error.message}`);
    }

    return this.getById(userId, id);
  }

  /**
   * 预生成当月剩余任务日计划（保存规则后立即可见于日历）
   * 仅 PLAN + MONTHLY 生效；HOTSPOT 及其余周期返回 []
   * 对每个未过期的任务日生成 TASK 计划；开启提醒时同时生成到期日前一个工作日的 REMIND 计划
   */
  async previewGenerate(userId: number, ruleId: number) {
    const rule = await this.getById(userId, ruleId);
    if (!rule) throw new Error('定时计划不存在');
    const taskType = ((rule as { taskType?: string }).taskType || 'PLAN') as ScheduledTaskType;
    if (taskType === 'HOTSPOT_REFRESH' || rule.recurType !== 'MONTHLY') return [];

    const today = new Date();
    const todayStr = formatDate(today);
    const year = today.getFullYear();
    const month = today.getMonth();
    const lastDay = new Date(year, month + 1, 0).getDate();
    const days = (rule.recurValue || '')
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => n >= 1 && n <= 31);

    const created: unknown[] = [];
    for (const d of days) {
      const target = new Date(year, month, Math.min(d, lastDay));
      const due = nextWorkday(target); // 周末顺延
      const dueStr = formatDate(due);
      if (dueStr <= todayStr) continue; // 已过期/今天，跳过（今天由调度器兜底）

      const taskOut = await scheduledPlanExecutor.execute(userId, rule, 'TASK', dueStr);
      created.push(taskOut);

      if (rule.remindWorkdayBefore) {
        const remind = new Date(due);
        remind.setDate(due.getDate() - 1);
        while (isWeekend(remind)) {
          remind.setDate(remind.getDate() - 1);
        }
        const remindStr = formatDate(remind);
        if (remindStr > todayStr) {
          const remindOut = await scheduledPlanExecutor.execute(userId, rule, 'REMIND', remindStr);
          created.push(remindOut);
        }
      }
    }
    logger.info(`定时计划预生成完成: id=${ruleId}, 生成 ${created.length} 条`);
    return created;
  }

  /**
   * 双向联动：规则启停/删除/修改时，同步处理其已生成到计划日历的计划
   * - clean：软删该规则已生成、未到期（planDate>=今天）的 PENDING 计划
   * - regenerate：启用 + PLAN + WEEKLY/MONTHLY 时重新预生成
   * - DELIVERY 规则：额外触发 generateReminderPlans，让当月 POS_CTRL 按新启停即时刷新
   */
  private async syncGeneratedPlans(
    userId: number,
    rule: ScheduledPlanRow,
    opts: { clean: boolean; regenerate: boolean },
  ) {
    const db = getDb();
    const taskType = (rule.taskType || 'PLAN') as ScheduledTaskType;

    if (opts.clean) {
      const todayStr = formatDate(new Date());
      const targets = await db
        .select({ id: weeklyPlans.id })
        .from(weeklyPlans)
        .where(
          and(
            eq(weeklyPlans.userId, userId),
            eq(weeklyPlans.scheduledPlanId, rule.id),
            isNull(weeklyPlans.deletedAt),
            eq(weeklyPlans.status, 'PENDING'),
            gte(weeklyPlans.planDate, todayStr as any),
          ),
        );
      if (targets.length > 0) {
        const ids = targets.map((p) => p.id);
        await db
          .update(weeklyPlans)
          .set({ deletedAt: new Date(), deletedBy: String(userId), updatedAt: new Date() } as any)
          .where(inArray(weeklyPlans.id, ids));
        logger.info(`双向联动清理规则已生成计划 ${targets.length} 条: ruleId=${rule.id}`);
      }
    }

    if (
      opts.regenerate
      && rule.enabled !== false
      && taskType === 'PLAN'
      && (rule.recurType === 'WEEKLY' || rule.recurType === 'MONTHLY')
    ) {
      await this.previewGenerate(userId, rule.id);
    }

    // 交割日规则：即时刷新当月交割日提醒（内部按启用规则过滤并清理/重建 POS_CTRL）
    if (rule.recurType === 'DELIVERY') {
      const now = new Date();
      await weeklyPlanService.generateReminderPlans(userId, now.getFullYear(), now.getMonth() + 1);
    }
  }

  /**
   * 更新
   */
  async update(userId: number, id: number, data: UpdateScheduledPlanDto) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('定时计划不存在');

    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.name !== undefined) updateData.name = data.name;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    if (data.action !== undefined) updateData.action = data.action;
    if (data.stockCode !== undefined) updateData.stockCode = data.stockCode || '';
    if (data.stockName !== undefined) updateData.stockName = data.stockName || '';
    if (data.content !== undefined) updateData.content = data.content;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.color !== undefined) updateData.color = data.color;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.runTime !== undefined) updateData.runTime = normalizeRunTime(data.runTime);
    // 交割日规则：透传 deliveryType
    if (data.deliveryType !== undefined) updateData.deliveryType = data.deliveryType;
    // AI 盯盘分析：透传内置提示词模板
    if (data.aiTemplate !== undefined) updateData.aiTemplate = data.aiTemplate;
    if (data.remindWorkdayBefore !== undefined) {
      updateData.remindWorkdayBefore = data.remindWorkdayBefore === true;
    }

    // 记录是否发生了影响“已生成计划”的变化（周期/日期/提醒/启停）
    const scheduleChanged =
      data.enabled !== undefined
      || data.recurType !== undefined
      || data.recurValue !== undefined
      || data.remindWorkdayBefore !== undefined
      || data.taskType !== undefined;

    const nextTask = (data.taskType || (existing as any).taskType || 'PLAN') as ScheduledTaskType;
    const nextType = (data.recurType || existing.recurType) as ScheduledRecurType;
    if (
      data.taskType !== undefined
      || data.recurType !== undefined
      || data.recurValue !== undefined
    ) {
      updateData.taskType = nextTask;
      updateData.recurType = nextType;
      updateData.recurValue = this.normalizeRecur(
        nextTask,
        nextType,
        data.recurValue !== undefined ? data.recurValue : existing.recurValue,
      );
      if (nextTask === 'HOTSPOT_REFRESH') {
        updateData.action = 'WATCH';
        updateData.stockCode = '';
        updateData.stockName = '';
        const finalRunTime = data.runTime !== undefined
          ? normalizeRunTime(data.runTime)
          : normalizeRunTime((existing as any).runTime);
        if (!finalRunTime) throw new Error('刷新热点风向须指定执行时刻');
        updateData.runTime = finalRunTime;
      }
    }

    await db.update(scheduledPlans).set(updateData as any).where(eq(scheduledPlans.id, id));
    logger.info(`定时计划已更新: id=${id}`);

    // 双向联动：仅当影响已生成计划时才做清理+重生成，避免无谓的全量重建
    if (scheduleChanged) {
      const rule = await this.getById(userId, id);
      if (rule) {
        const nextEnabled = data.enabled !== undefined ? data.enabled : rule.enabled;
        await this.syncGeneratedPlans(userId, rule as ScheduledPlanRow, {
          clean: true,
          regenerate: !!nextEnabled,
        });
      }
    }

    return this.getById(userId, id);
  }

  /**
   * 启停（双向联动：停用清理未到期计划，启用重新预生成）
   */
  async setEnabled(userId: number, id: number, enabled: boolean) {
    const rule = await this.getById(userId, id);
    if (!rule) throw new Error('定时计划不存在');
    const updated = await this.update(userId, id, { enabled });
    // 已由 update 内 scheduleChanged 触发联动
    return updated;
  }

  /**
   * 软删（双向联动：连带清理其已生成未到期计划）
   */
  async softDelete(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('定时计划不存在');
    const db = getDb();
    await db
      .update(scheduledPlans)
      .set({ deletedAt: new Date(), deletedBy: String(userId), updatedAt: new Date() } as any)
      .where(eq(scheduledPlans.id, id));
    // 双向联动：清理已生成未到期计划（含 DELIVERY 规则的当月交割日提醒）
    await this.syncGeneratedPlans(userId, existing as ScheduledPlanRow, {
      clean: true,
      regenerate: false,
    });
    logger.info(`定时计划已删除: id=${id}`);
    return { id, deleted: true };
  }
}

export const scheduledPlanService = new ScheduledPlanService();
