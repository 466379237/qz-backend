import { and, desc, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiWorkflowAuditLogs, sysConfigs, users } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';

/**
 * AI 工作流操作审计（U3 后端留痕）
 *
 * 三个设计约束：
 *   1) record() 永不抛错：审计是旁路，不能因为写审计失败把「创建/发布/回滚」本身弄失败。
 *      但也不静默吞掉——失败一律 logger.error 并带上 action/targetKey/operatorId，
 *      保证可通过日志补齐人工追溯。
 *   2) 只存摘要 + 版本 id：本表只增不改、会持续增长，正文/定义/提示词内容一律不进来。
 *   3) 查询只读：列表与详情都不返回任何大字段，排序键固定 created_at + id（有索引）。
 */

export type AuditTargetType = 'WORKFLOW' | 'PROMPT_ASSET';

export interface AuditRecordInput {
  targetType: AuditTargetType;
  targetId?: number | null;
  targetKey?: string | null;
  action: string;
  versionId?: number | null;
  versionNo?: number | null;
  fromVersionId?: number | null;
  fromVersionNo?: number | null;
  definitionHash?: string | null;
  operatorId: number;
  summary?: string | null;
}

export interface AuditListParams {
  page: number;
  pageSize: number;
  targetType?: string;
  /** 按工作流查：等价于 targetType=WORKFLOW + target_key */
  workflowKey?: string;
  action?: string;
  operatorId?: number;
  startTime?: string;
  endTime?: string;
}

/** 审计列表的瘦投影：不含任何正文/定义字段 */
const AUDIT_PROJECTION = {
  id: aiWorkflowAuditLogs.id,
  targetType: aiWorkflowAuditLogs.targetType,
  targetId: aiWorkflowAuditLogs.targetId,
  targetKey: aiWorkflowAuditLogs.targetKey,
  action: aiWorkflowAuditLogs.action,
  versionId: aiWorkflowAuditLogs.versionId,
  versionNo: aiWorkflowAuditLogs.versionNo,
  fromVersionId: aiWorkflowAuditLogs.fromVersionId,
  fromVersionNo: aiWorkflowAuditLogs.fromVersionNo,
  definitionHash: aiWorkflowAuditLogs.definitionHash,
  operatorId: aiWorkflowAuditLogs.operatorId,
  operatorName: aiWorkflowAuditLogs.operatorName,
  summary: aiWorkflowAuditLogs.summary,
  createdAt: aiWorkflowAuditLogs.createdAt,
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 时间过滤口径：
 *   - startTime / endTime 传 `YYYY-MM-DD` 时按自然日处理，endTime 含当天（转成 < 次日 0 点）；
 *   - 传完整时间戳时按字面值比较（gte / lt）。
 * 非法值直接忽略该边界，不让审计查询因为一个脏参数 400。
 */
function parseBoundary(raw: string | undefined, isEnd: boolean): Date | null {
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

class AiWorkflowAuditService {
  /**
   * 写一条审计。**永不抛错**。
   *
   * 操作人姓名在写入时快照（用户后续改名不影响历史可读）；
   * 查名字失败不阻断，operator_name 留空即可。
   */
  async record(input: AuditRecordInput): Promise<void> {
    try {
      const db = getDb();
      let operatorName: string | null = null;
      try {
        const [row] = await db
          .select({ displayName: users.displayName, username: users.username })
          .from(users)
          .where(eq(users.id, input.operatorId))
          .limit(1);
        operatorName = row?.displayName ?? row?.username ?? null;
      } catch (error: any) {
        logger.warn(`[audit] 查询操作人姓名失败 operatorId=${input.operatorId}: ${error?.message || error}`);
      }

      await db.insert(aiWorkflowAuditLogs).values({
        uuid: generateUuid(),
        targetType: input.targetType,
        targetId: input.targetId ?? null,
        targetKey: input.targetKey ? String(input.targetKey).slice(0, 64) : null,
        action: input.action,
        versionId: input.versionId ?? null,
        versionNo: input.versionNo ?? null,
        fromVersionId: input.fromVersionId ?? null,
        fromVersionNo: input.fromVersionNo ?? null,
        definitionHash: input.definitionHash ?? null,
        operatorId: input.operatorId ?? 0,
        operatorName: operatorName ? operatorName.slice(0, 64) : null,
        summary: input.summary ? String(input.summary).slice(0, 255) : null,
      } as any);
    } catch (error: any) {
      // 不能静默：结构化上下文写日志，便于按 run 日志补齐审计
      logger.error(
        `[audit] 审计写入失败（主流程不受影响）: action=${input.action} `
        + `target=${input.targetType}:${input.targetKey ?? input.targetId ?? '-'} `
        + `version=${input.versionNo ?? '-'} operator=${input.operatorId} err=${error?.message || error}`,
      );
    }
  }

  /** 分页列表：按工作流 / 时间范围 / 操作人 / 动作过滤 */
  async list(params: AuditListParams) {
    const db = getDb();
    const conds: any[] = [];
    if (params.targetType) conds.push(eq(aiWorkflowAuditLogs.targetType, String(params.targetType)));
    if (params.workflowKey) {
      conds.push(eq(aiWorkflowAuditLogs.targetType, 'WORKFLOW'));
      conds.push(eq(aiWorkflowAuditLogs.targetKey, String(params.workflowKey)));
    }
    if (params.action) conds.push(eq(aiWorkflowAuditLogs.action, String(params.action)));
    if (params.operatorId != null && Number.isFinite(params.operatorId) && params.operatorId > 0) {
      conds.push(eq(aiWorkflowAuditLogs.operatorId, Number(params.operatorId)));
    }
    const start = parseBoundary(params.startTime, false);
    const end = parseBoundary(params.endTime, true);
    if (start) conds.push(gte(aiWorkflowAuditLogs.createdAt, start));
    if (end) conds.push(lt(aiWorkflowAuditLogs.createdAt, end));

    const where = conds.length ? and(...conds) : undefined;
    const page = Math.max(1, Math.floor(params.page || 1));
    const pageSize = Math.max(1, Math.floor(params.pageSize || 20));
    const offset = (page - 1) * pageSize;

    const base: any = db.select(AUDIT_PROJECTION).from(aiWorkflowAuditLogs);
    const list = await (where ? base.where(where) : base)
      .orderBy(desc(aiWorkflowAuditLogs.createdAt), desc(aiWorkflowAuditLogs.id))
      .limit(pageSize)
      .offset(offset);

    const countBase: any = db.select({ total: sql<number>`count(*)` }).from(aiWorkflowAuditLogs);
    const countRows = await (where ? countBase.where(where) : countBase);

    return { items: list, total: Number(countRows[0]?.total ?? 0), page, pageSize };
  }

  /** 单条详情（同样不含大字段） */
  async getById(id: number) {
    const db = getDb();
    const [row] = await db
      .select(AUDIT_PROJECTION)
      .from(aiWorkflowAuditLogs)
      .where(eq(aiWorkflowAuditLogs.id, id))
      .limit(1);
    return row ?? null;
  }
}

export const aiWorkflowAuditService = new AiWorkflowAuditService();

// ---------------------------------------------------------------- 归档 / TTL

export const AUDIT_RETENTION_CONFIG_KEY = 'ai_workflow_audit_retention_days';
/**
 * 默认保留 365 天。
 * 依据：审计留痕的用途是「谁在什么时候改了哪个版本」，内部追溯通常按年度；
 * 本表每次草稿/发布/回滚/提示词变更才写 1 行，按日常几十行的量级一年不到十万行，
 * 365 天既能覆盖年度追溯，也不会让表无限膨胀。运营可在 sys_configs 覆盖。
 */
export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
/** 单批删除条数：避免一次删太多行长时间锁表 */
const AUDIT_DELETE_BATCH_SIZE = 5000;
/** 单轮最多跑多少批（5000 × 20 = 单轮上限 10 万行），跑不完下一轮继续 */
const AUDIT_DELETE_MAX_BATCHES = 20;

export interface PurgeAuditLogsResult {
  retentionDays: number;
  /** 清理前总行数 */
  before: number;
  /** 本轮删除行数 */
  deleted: number;
  /** 清理后总行数 */
  after: number;
  /** 保留边界（早于该时间的行会被删） */
  cutoff: string;
  /** 每批删除条数与耗时，用于排查慢批 */
  batches: Array<{ size: number; durationMs: number }>;
  /** 本轮总耗时 */
  durationMs: number;
}

/** 把 db.execute 的两种返回形态（[rows, fields] / rows）统一成数组 */
function normalizeRows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}

async function countAuditRows(): Promise<number> {
  const rows = normalizeRows(await getDb().execute(sql`select count(*) as c from ai_workflow_audit_logs`));
  return Number(rows[0]?.c ?? 0);
}

/** 读取保留天数：配置缺失/非法时回落默认值，避免清理任务因脏配置停摆 */
export async function resolveAuditRetentionDays(): Promise<number> {
  try {
    const [row] = await getDb()
      .select({ configValue: sysConfigs.configValue })
      .from(sysConfigs)
      .where(and(
        eq(sysConfigs.configKey, AUDIT_RETENTION_CONFIG_KEY),
        eq(sysConfigs.enabled, true),
        isNull(sysConfigs.deletedAt),
      ))
      .limit(1);
    const parsed = Number(row?.configValue);
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  } catch {
    // 配置表不可用时按默认值执行，不阻断清理
  }
  return DEFAULT_AUDIT_RETENTION_DAYS;
}

/**
 * 删除超过保留期的审计行。
 *
 * 分批删除的原因：审计表只增不改，长期运行后可能积累百万行；
 * 一次性 DELETE 会长时间持锁、撑大 undo/redo。每批默认 5000 行、单轮最多 20 批，
 * 跑不完由下一轮（6 小时一次）继续，最终一致。
 *
 * @param options 仅测试用：显式指定保留天数 / 批大小 / 批数上限
 */
export async function purgeExpiredAuditLogs(options?: {
  retentionDays?: number;
  batchSize?: number;
  maxBatches?: number;
}): Promise<PurgeAuditLogsResult> {
  const retentionDays = options?.retentionDays ?? await resolveAuditRetentionDays();
  const batchSize = Math.max(1, Math.floor(options?.batchSize ?? AUDIT_DELETE_BATCH_SIZE));
  const maxBatches = Math.max(1, Math.floor(options?.maxBatches ?? AUDIT_DELETE_MAX_BATCHES));
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const startedAt = Date.now();

  const before = await countAuditRows();
  let deleted = 0;
  const batches: Array<{ size: number; durationMs: number }> = [];
  for (let i = 0; i < maxBatches; i++) {
    const batchStart = Date.now();
    const rows = normalizeRows(await getDb().execute(sql`
      delete from ai_workflow_audit_logs
      where created_at < ${cutoff}
      limit ${batchSize}
    `));
    const affected = Number(rows[0]?.affectedRows ?? rows[0]?.affected_rows ?? 0);
    deleted += affected;
    batches.push({ size: affected, durationMs: Date.now() - batchStart });
    if (affected < batchSize) break;
  }
  const after = await countAuditRows();
  return {
    retentionDays,
    before,
    deleted,
    after,
    cutoff: cutoff.toISOString(),
    batches,
    durationMs: Date.now() - startedAt,
  };
}
