import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiWorkflowAuditLogs, users } from '../db/schema.js';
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
