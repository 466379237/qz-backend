import { and, desc, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  aiModeRuns,
  aiModeSkills,
  aiModes,
  aiSkills,
  aiWorkflowRuns,
  aiWorkflows,
  sysAlertLogs,
} from '../db/schema.js';

/**
 * AI 执行监控（只读聚合）
 *
 * 数据口径（与用户确认）：
 *   1) Skills 是绑定在智能体上的静态内容，没有独立执行记录表；
 *      技能使用统计 = 智能体每运行一次，其绑定的技能各计一次使用
 *      （ai_skills × ai_mode_skills × ai_mode_runs 间接推导，不改执行链路）；
 *   2) 工作流 LLM 节点内部同样落 ai_mode_runs 记录，因此技能口径天然涵盖工作流侧调用；
 *   3) 时间范围与审计服务同口径：YYYY-MM-DD 按自然日处理（endTime 含当天），
 *      完整时间戳按字面值比较；非法值忽略该边界。
 *
 * 全部为瘦投影查询：不 select 任何 mediumtext 大字段。
 */

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** 时间边界解析：与 aiWorkflowAudit.service.parseBoundary 保持一致（该函数未导出，这里复刻同口径） */
function parseTimeBoundary(raw: string | undefined, isEnd: boolean): Date | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (DATE_ONLY.test(text)) {
    const date = new Date(`${text}T00:00:00`);
    if (Number.isNaN(date.getTime())) return null;
    if (isEnd) date.setDate(date.getDate() + 1);
    return date;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export interface TimeRangeParams {
  startTime?: string;
  endTime?: string;
}

/** 单来源用量聚合（workflow / mode 共用同一结构） */
export interface UsageSummary {
  /** 执行次数 */
  runs: number;
  /** 成功次数（workflow=SUCCESS，mode=success） */
  successRuns: number;
  /** 输入 tokens 合计 */
  promptTokens: number;
  /** 输出 tokens 合计 */
  completionTokens: number;
  /** 成本合计（元）：全部记录未配单价时为 null */
  costYuan: number | null;
  /** 平均耗时（毫秒），无记录时为 null */
  avgDurationMs: number | null;
}

function emptySummary(): UsageSummary {
  return {
    runs: 0,
    successRuns: 0,
    promptTokens: 0,
    completionTokens: 0,
    costYuan: null,
    avgDurationMs: null,
  };
}

export interface MonitorOverview {
  workflow: UsageSummary;
  mode: UsageSummary;
  total: {
    runs: number;
    successRuns: number;
    /** 成功率（0~1），无记录时为 null */
    successRate: number | null;
    /** 输入+输出 tokens 合计 */
    totalTokens: number;
    /** 两来源成本合计，均未配单价时为 null */
    costYuan: number | null;
    /** 平均耗时（毫秒，按总耗时/总次数），无记录时为 null */
    avgDurationMs: number | null;
  };
}

export interface WorkflowRunQuery extends TimeRangeParams {
  page: number;
  pageSize: number;
  workflowId?: number;
  /** SUCCESS / RUNNING / FAILED ... */
  status?: string;
  /** 模糊匹配 runNo / bizKey / 工作流名称 */
  keyword?: string;
}

export interface ModeRunQuery extends TimeRangeParams {
  page: number;
  pageSize: number;
  modeId?: number;
  /** success / running / error ... */
  status?: string;
  /** 模糊匹配智能体名称 / 输入内容 */
  keyword?: string;
}

export interface SkillUsageQuery extends TimeRangeParams {
  /** 模糊匹配技能 key / 名称 */
  keyword?: string;
}

export interface AlertQuery {
  /** 返回条数，默认 20，上限 100 */
  limit?: number;
  /** 告警类型精确匹配（如 WORKFLOW_QUOTA_EXCEEDED） */
  alertType?: string;
}

class AiMonitorService {
  /**
   * 总览统计：时间范围内两个来源各自的次数 / 成功 / tokens / 成本 / 平均耗时。
   * 两条聚合 SQL 都是窄列聚合，无大字段，无 filesort 风险。
   */
  async getOverview(params: TimeRangeParams): Promise<MonitorOverview> {
    const db = getDb();
    const wfStart = parseTimeBoundary(params.startTime, false);
    const wfEnd = parseTimeBoundary(params.endTime, true);

    const wfConds: any[] = [];
    if (wfStart) wfConds.push(gte(aiWorkflowRuns.startedAt, wfStart));
    if (wfEnd) wfConds.push(lt(aiWorkflowRuns.startedAt, wfEnd));
    const modeConds: any[] = [];
    if (wfStart) modeConds.push(gte(aiModeRuns.createdAt, wfStart));
    if (wfEnd) modeConds.push(lt(aiModeRuns.createdAt, wfEnd));

    const [wfRow] = await db
      .select({
        runs: sql<number>`count(*)`,
        successRuns: sql<number>`coalesce(sum(case when ${aiWorkflowRuns.status} = 'SUCCESS' then 1 else 0 end), 0)`,
        promptTokens: sql<number>`coalesce(sum(${aiWorkflowRuns.promptTokens}), 0)`,
        completionTokens: sql<number>`coalesce(sum(${aiWorkflowRuns.completionTokens}), 0)`,
        totalCost: sql<number | null>`sum(${aiWorkflowRuns.costYuan})`,
        totalDurationMs: sql<number>`coalesce(sum(${aiWorkflowRuns.durationMs}), 0)`,
      })
      .from(aiWorkflowRuns)
      .where(wfConds.length ? and(...wfConds) : undefined);

    const [modeRow] = await db
      .select({
        runs: sql<number>`count(*)`,
        successRuns: sql<number>`coalesce(sum(case when ${aiModeRuns.status} = 'success' then 1 else 0 end), 0)`,
        promptTokens: sql<number>`coalesce(sum(${aiModeRuns.promptTokens}), 0)`,
        completionTokens: sql<number>`coalesce(sum(${aiModeRuns.completionTokens}), 0)`,
        totalCost: sql<number | null>`sum(${aiModeRuns.costYuan})`,
        totalDurationMs: sql<number>`coalesce(sum(${aiModeRuns.durationMs}), 0)`,
      })
      .from(aiModeRuns)
      .where(modeConds.length ? and(...modeConds) : undefined);

    const toSummary = (row: any): UsageSummary => {
      const runs = Number(row?.runs ?? 0);
      if (runs <= 0) return emptySummary();
      return {
        runs,
        successRuns: Number(row.successRuns ?? 0),
        promptTokens: Number(row.promptTokens ?? 0),
        completionTokens: Number(row.completionTokens ?? 0),
        costYuan: row.totalCost == null ? null : Number(row.totalCost),
        avgDurationMs: Math.round(Number(row.totalDurationMs ?? 0) / runs),
      };
    };

    const workflow = toSummary(wfRow);
    const mode = toSummary(modeRow);

    const runs = workflow.runs + mode.runs;
    const successRuns = workflow.successRuns + mode.successRuns;
    const costParts = [workflow.costYuan, mode.costYuan].filter((v): v is number => v != null);
    // 平均耗时按「总耗时 / 总次数」加权，而不是两个来源平均值的再平均
    const totalDurationMs =
      (workflow.avgDurationMs ?? 0) * workflow.runs + (mode.avgDurationMs ?? 0) * mode.runs;

    return {
      workflow,
      mode,
      total: {
        runs,
        successRuns,
        successRate: runs > 0 ? successRuns / runs : null,
        totalTokens: workflow.promptTokens + workflow.completionTokens + mode.promptTokens + mode.completionTokens,
        costYuan: costParts.length ? costParts.reduce((a, b) => a + b, 0) : null,
        avgDurationMs: runs > 0 ? Math.round(totalDurationMs / runs) : null,
      },
    };
  }

  /**
   * 全局工作流执行列表（带工作流名称，跨工作流查询）。
   * 与 aiWorkflowRunService.listRunsLean 的差异：join 名称 + 时间范围 + 关键字模糊。
   */
  async listWorkflowRuns(params: WorkflowRunQuery) {
    const db = getDb();
    const conds: any[] = [];
    if (params.workflowId != null && Number.isFinite(params.workflowId)) {
      conds.push(eq(aiWorkflowRuns.workflowId, params.workflowId));
    }
    if (params.status) conds.push(eq(aiWorkflowRuns.status, params.status));
    const keyword = params.keyword?.trim();
    if (keyword) {
      const pattern = `%${keyword}%`;
      conds.push(
        sql`(${aiWorkflowRuns.runNo} like ${pattern} or ${aiWorkflowRuns.bizKey} like ${pattern} or ${aiWorkflows.workflowName} like ${pattern} or ${aiWorkflows.workflowKey} like ${pattern})`,
      );
    }
    const start = parseTimeBoundary(params.startTime, false);
    const end = parseTimeBoundary(params.endTime, true);
    if (start) conds.push(gte(aiWorkflowRuns.startedAt, start));
    if (end) conds.push(lt(aiWorkflowRuns.startedAt, end));
    const where = conds.length ? and(...conds) : undefined;

    const page = Math.max(1, Math.floor(params.page || 1));
    const pageSize = Math.max(1, Math.floor(params.pageSize || 20));
    const offset = (page - 1) * pageSize;

    // left join：即使工作流被软删（deleted_at 非空但行仍在）也不丢执行记录
    const projection = {
      id: aiWorkflowRuns.id,
      workflowId: aiWorkflowRuns.workflowId,
      workflowName: aiWorkflows.workflowName,
      workflowKey: aiWorkflows.workflowKey,
      runNo: aiWorkflowRuns.runNo,
      triggerType: aiWorkflowRuns.triggerType,
      bizKey: aiWorkflowRuns.bizKey,
      status: aiWorkflowRuns.status,
      totalSteps: aiWorkflowRuns.totalSteps,
      llmCalls: aiWorkflowRuns.llmCalls,
      toolCalls: aiWorkflowRuns.toolCalls,
      promptTokens: aiWorkflowRuns.promptTokens,
      completionTokens: aiWorkflowRuns.completionTokens,
      costYuan: aiWorkflowRuns.costYuan,
      durationMs: aiWorkflowRuns.durationMs,
      errorCodeName: aiWorkflowRuns.errorCodeName,
      errorMessage: aiWorkflowRuns.errorMessage,
      startedAt: aiWorkflowRuns.startedAt,
      finishedAt: aiWorkflowRuns.finishedAt,
    };

    const base: any = db.select(projection).from(aiWorkflowRuns).leftJoin(
      aiWorkflows,
      eq(aiWorkflowRuns.workflowId, aiWorkflows.id),
    );
    const list = await (where ? base.where(where) : base)
      .orderBy(desc(aiWorkflowRuns.startedAt), desc(aiWorkflowRuns.id))
      .limit(pageSize)
      .offset(offset);

    const countBase: any = db
      .select({ total: sql<number>`count(*)` })
      .from(aiWorkflowRuns)
      .leftJoin(aiWorkflows, eq(aiWorkflowRuns.workflowId, aiWorkflows.id));
    const [countRow] = await (where ? countBase.where(where) : countBase);
    return { list, total: Number(countRow?.total ?? 0) };
  }

  /**
   * 全局智能体执行列表（带智能体名称）。
   * aiMode.provider.getRuns 只支持单 modeId，这里补跨智能体视角；
   * 列表不 select request_log / response_log / parse_result 大字段（口径同 aiMode.provider）。
   */
  async listModeRuns(params: ModeRunQuery) {
    const db = getDb();
    const conds: any[] = [];
    if (params.modeId != null && Number.isFinite(params.modeId)) {
      conds.push(eq(aiModeRuns.modeId, params.modeId));
    }
    if (params.status) conds.push(eq(aiModeRuns.status, params.status));
    const keyword = params.keyword?.trim();
    if (keyword) {
      const pattern = `%${keyword}%`;
      conds.push(
        sql`(${aiModes.modeName} like ${pattern} or ${aiModeRuns.inputContent} like ${pattern})`,
      );
    }
    const start = parseTimeBoundary(params.startTime, false);
    const end = parseTimeBoundary(params.endTime, true);
    if (start) conds.push(gte(aiModeRuns.createdAt, start));
    if (end) conds.push(lt(aiModeRuns.createdAt, end));
    const where = conds.length ? and(...conds) : undefined;

    const page = Math.max(1, Math.floor(params.page || 1));
    const pageSize = Math.max(1, Math.floor(params.pageSize || 20));
    const offset = (page - 1) * pageSize;

    // left join：智能体软删后历史运行记录仍展示名称
    const projection = {
      id: aiModeRuns.id,
      modeId: aiModeRuns.modeId,
      modeName: aiModes.modeName,
      modelName: aiModeRuns.modelName,
      inputDigest: sql<string | null>`substring(${aiModeRuns.inputContent}, 1, 120)`,
      status: aiModeRuns.status,
      parseStatus: aiModeRuns.parseStatus,
      promptTokens: aiModeRuns.promptTokens,
      completionTokens: aiModeRuns.completionTokens,
      costYuan: aiModeRuns.costYuan,
      durationMs: aiModeRuns.durationMs,
      errorMessage: aiModeRuns.errorMessage,
      createdAt: aiModeRuns.createdAt,
    };

    const base: any = db.select(projection).from(aiModeRuns).leftJoin(
      aiModes,
      eq(aiModeRuns.modeId, aiModes.id),
    );
    const list = await (where ? base.where(where) : base)
      .orderBy(desc(aiModeRuns.createdAt), desc(aiModeRuns.id))
      .limit(pageSize)
      .offset(offset);

    const countBase: any = db
      .select({ total: sql<number>`count(*)` })
      .from(aiModeRuns)
      .leftJoin(aiModes, eq(aiModeRuns.modeId, aiModes.id));
    const [countRow] = await (where ? countBase.where(where) : countBase);
    return { list, total: Number(countRow?.total ?? 0) };
  }

  /**
   * 技能使用统计（间接推导口径）：
   *   使用次数 = 时间范围内「绑定了该技能的智能体」的运行次数合计；
   *   一次运行会为其绑定的每个技能各计一次使用。
   * 时间条件放在 LEFT JOIN ON 中，保证 0 使用的技能也出现在结果里。
   */
  async getSkillUsage(params: SkillUsageQuery) {
    const db = getDb();
    const start = parseTimeBoundary(params.startTime, false);
    const end = parseTimeBoundary(params.endTime, true);

    // 运行记录的时间筛选条件挂在 join on 上，而不是 where（否则无使用记录的技能会被整体过滤掉）
    const runJoinConds: any[] = [eq(aiModeRuns.modeId, aiModeSkills.modeId)];
    if (start) runJoinConds.push(gte(aiModeRuns.createdAt, start));
    if (end) runJoinConds.push(lt(aiModeRuns.createdAt, end));

    const conds: any[] = [isNull(aiSkills.deletedAt)];
    const keyword = params.keyword?.trim();
    if (keyword) {
      const pattern = `%${keyword}%`;
      conds.push(sql`(${aiSkills.skillKey} like ${pattern} or ${aiSkills.skillName} like ${pattern})`);
    }

    const rows = await db
      .select({
        skillId: aiSkills.id,
        skillKey: aiSkills.skillKey,
        skillName: aiSkills.skillName,
        category: aiSkills.category,
        enabled: aiSkills.enabled,
        /** 绑定该技能的智能体数（现存绑定关系，含已停用智能体） */
        modeCount: sql<number>`count(distinct ${aiModeSkills.modeId})`,
        /** 使用次数 = 绑定智能体的运行次数合计 */
        runCount: sql<number>`count(${aiModeRuns.id})`,
        successRuns: sql<number>`coalesce(sum(case when ${aiModeRuns.status} = 'success' then 1 else 0 end), 0)`,
        promptTokens: sql<number>`coalesce(sum(${aiModeRuns.promptTokens}), 0)`,
        completionTokens: sql<number>`coalesce(sum(${aiModeRuns.completionTokens}), 0)`,
        totalCost: sql<number | null>`sum(${aiModeRuns.costYuan})`,
        totalDurationMs: sql<number>`coalesce(sum(${aiModeRuns.durationMs}), 0)`,
      })
      .from(aiSkills)
      .leftJoin(aiModeSkills, eq(aiModeSkills.skillId, aiSkills.id))
      .leftJoin(aiModeRuns, and(...runJoinConds))
      .where(and(...conds))
      .groupBy(aiSkills.id)
      // 使用次数多的排前面；并列按技能 key 稳定排序
      .orderBy(desc(sql`count(${aiModeRuns.id})`), aiSkills.skillKey);

    return rows.map((row: any) => {
      const runCount = Number(row.runCount ?? 0);
      return {
        skillId: row.skillId,
        skillKey: row.skillKey,
        skillName: row.skillName,
        category: row.category,
        enabled: Boolean(row.enabled),
        modeCount: Number(row.modeCount ?? 0),
        runCount,
        successRuns: Number(row.successRuns ?? 0),
        promptTokens: Number(row.promptTokens ?? 0),
        completionTokens: Number(row.completionTokens ?? 0),
        costYuan: row.totalCost == null ? null : Number(row.totalCost),
        avgDurationMs: runCount > 0 ? Math.round(Number(row.totalDurationMs ?? 0) / runCount) : null,
      };
    });
  }

  /**
   * 系统告警列表（瘦投影，按发生时间倒序）
   * 供执行监控页的「系统告警」卡片展示；告警写入由 systemAlert.service 负责。
   */
  async listAlerts(params: AlertQuery = {}) {
    const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 100);
    const conds: any[] = [];
    if (params.alertType) conds.push(eq(sysAlertLogs.alertType, params.alertType));

    const rows = await getDb()
      .select({
        id: sysAlertLogs.id,
        alertType: sysAlertLogs.alertType,
        level: sysAlertLogs.level,
        source: sysAlertLogs.source,
        workflowKey: sysAlertLogs.workflowKey,
        runId: sysAlertLogs.runId,
        errorCode: sysAlertLogs.errorCode,
        message: sysAlertLogs.message,
        occurredAt: sysAlertLogs.occurredAt,
      })
      .from(sysAlertLogs)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(sysAlertLogs.occurredAt), desc(sysAlertLogs.id))
      .limit(limit);

    return rows.map((row: any) => ({
      ...row,
      id: Number(row.id),
      runId: row.runId == null ? null : Number(row.runId),
      occurredAt: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : String(row.occurredAt ?? ''),
    }));
  }
}

export const aiMonitorService = new AiMonitorService();
