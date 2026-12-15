import { sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { llmCallLogs } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';

/**
 * 大模型调用日志（llm_call_logs）
 *
 * 需求：所有调用大模型的地方都要留存调用日志，保留 7 天，超过 7 天自动销毁。
 *
 * 设计约束：
 *   1) 记录是旁路：写日志失败只 logger.warn，绝不把业务调用弄失败；
 *      统一异步落库（void insert），不阻塞模型请求返回。
 *   2) 大字段必须收口：请求/响应统一脱敏（Authorization/apiKey/token）并截断，
 *      图片 base64 一律替换为占位符，避免把 10MB 图片塞进日志表。
 *   3) 保留期写死 7 天（LLM_CALL_LOG_RETENTION_DAYS）：
 *      这是用户明确要求，不开放配置，避免被误调大导致日志无限膨胀。
 */

/** 日志保留天数：需求写死 7 天 */
export const LLM_CALL_LOG_RETENTION_DAYS = 7;
/** 单字段最大字符数（request_json / response_json），超出截断 */
const MAX_FIELD_CHARS = 64_000;
/** 单条字符串值最大字符数（如很长的 prompt），超出截断 */
const MAX_STRING_CHARS = 8_000;
/** 脱敏键名（大小写不敏感） */
const SENSITIVE_KEY_PATTERN = /^(authorization|api_?key|token|access_?token|secret)$/i;
/** 清理：单批删除条数 */
const DELETE_BATCH_SIZE = 5_000;
/** 清理：单轮最多跑多少批 */
const DELETE_MAX_BATCHES = 20;

export type LlmCallScene =
  | 'AI_MODE'
  | 'AI_PARSER'
  | 'MODEL_TEST'
  | 'CHAT'
  | 'CHAT_ORCH'
  | 'VISION'
  | 'RAG_EMBED';

export type LlmCallRequestType = 'CHAT' | 'EMBEDDING';
export type LlmCallStatus = 'SUCCESS' | 'FAILED' | 'CANCELLED';

export interface LlmCallUsageLike {
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
}

export interface LlmCallMeta {
  scene: LlmCallScene;
  /** 调用发起用户；工作流内部/定时任务拿不到时为空 */
  userId?: number | null;
  requestType?: LlmCallRequestType;
  model?: string | null;
  apiUrl?: string | null;
  /** 请求体（会脱敏 + 截断） */
  request?: unknown;
}

export interface LlmCallSuccessExtra {
  httpStatus?: number | null;
  usage?: LlmCallUsageLike | null;
  /** 响应体（会脱敏 + 截断） */
  response?: unknown;
}

export interface LlmCallHandle {
  success: (extra?: LlmCallSuccessExtra) => void;
  failure: (error: unknown) => void;
  cancelled: (error?: unknown) => void;
}

/** 把 db.execute 的两种返回形态（[rows, fields] / rows）统一成数组 */
function normalizeRows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...[truncated]` : text;
}

/**
 * 深度脱敏：
 *   - 命中敏感键名的值替换为 [redacted]；
 *   - data:image/... 的 base64 替换为 [image omitted]；
 *   - 超长字符串截断，避免单条 prompt 撑爆日志；
 *   - 限制递归深度，防止异常对象自引用。
 */
function sanitize(value: unknown, depth = 0): unknown {
  if (value == null) return value;
  if (depth > 12) return '[depth-limited]';
  if (typeof value === 'string') {
    if (/^data:image\//i.test(value)) return '[image omitted]';
    return truncate(value, MAX_STRING_CHARS);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[redacted]';
        continue;
      }
      out[key] = sanitize(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** 序列化并截断；序列化失败时回落为字符串，保证日志记录不抛错 */
function toJsonText(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    return truncate(JSON.stringify(sanitize(value)), MAX_FIELD_CHARS);
  } catch {
    try {
      return truncate(String(value), MAX_FIELD_CHARS);
    } catch {
      return null;
    }
  }
}

/** 从 axios/普通 Error 中提取可读失败信息 */
function extractError(error: unknown): { httpStatus: number | null; message: string } {
  const err = error as any;
  const httpStatus = Number(err?.response?.status) || null;
  const detail = err?.response?.data?.error?.message
    || err?.response?.data?.message
    || err?.message
    || String(error ?? 'unknown');
  return { httpStatus, message: truncate(String(detail), 1000) };
}

/** 异步写一行日志；失败只告警，不影响业务 */
function insertLogRow(row: typeof llmCallLogs.$inferInsert): void {
  void getDb()
    .insert(llmCallLogs)
    .values(row)
    .catch((error: any) => {
      logger.warn(`[llm-call-log] 写入失败: scene=${row.scene}, status=${row.status}, error=${error?.message || error}`);
    });
}

/**
 * 开始一次模型调用记录，返回成功/失败/取消三个收尾方法。
 * 三个方法都幂等：重复调用只写第一行，避免流式回调里多次 finish。
 */
export function startLlmCall(meta: LlmCallMeta): LlmCallHandle {
  const startedAt = Date.now();
  const base = {
    uuid: generateUuid(),
    userId: meta.userId ?? null,
    scene: meta.scene,
    requestType: meta.requestType ?? 'CHAT',
    model: truncate(String(meta.model ?? ''), 128),
    apiUrl: truncate(String(meta.apiUrl ?? ''), 512),
    requestJson: toJsonText(meta.request),
  };
  let settled = false;

  const finish = (status: LlmCallStatus, extra: {
    httpStatus?: number | null;
    usage?: LlmCallUsageLike | null;
    response?: unknown;
    errorMessage?: string | null;
  } = {}): void => {
    if (settled) return;
    settled = true;
    const usage = extra.usage || null;
    insertLogRow({
      ...base,
      status,
      httpStatus: extra.httpStatus ?? null,
      durationMs: Date.now() - startedAt,
      promptTokens: usage?.promptTokens ?? null,
      completionTokens: usage?.completionTokens ?? null,
      totalTokens: usage?.totalTokens ?? (usage?.promptTokens != null || usage?.completionTokens != null
        ? (Number(usage?.promptTokens ?? 0) + Number(usage?.completionTokens ?? 0))
        : null),
      responseJson: toJsonText(extra.response),
      errorMessage: extra.errorMessage ? truncate(extra.errorMessage, 1000) : null,
    });
  };

  return {
    success(extra: LlmCallSuccessExtra = {}) {
      finish('SUCCESS', extra);
    },
    failure(error: unknown) {
      const detail = extractError(error);
      finish('FAILED', { httpStatus: detail.httpStatus, errorMessage: detail.message });
    },
    cancelled(error?: unknown) {
      const detail = error ? extractError(error) : { httpStatus: null, message: 'cancelled' };
      finish('CANCELLED', { httpStatus: detail.httpStatus, errorMessage: detail.message });
    },
  };
}

export interface PurgeLlmCallLogsResult {
  retentionDays: number;
  before: number;
  deleted: number;
  after: number;
  cutoff: string;
  batches: Array<{ size: number; durationMs: number }>;
  durationMs: number;
}

async function countLlmCallLogRows(): Promise<number> {
  const rows = normalizeRows(await getDb().execute(sql`select count(*) as c from llm_call_logs`));
  return Number(rows[0]?.c ?? 0);
}

/**
 * 删除超过保留期的模型调用日志。
 * 分批删除（5000/批、单轮最多 20 批），避免一次 DELETE 长时间锁表；
 * 跑不完由下一轮（6 小时一次）继续，最终一致。
 */
export async function purgeExpiredLlmCallLogs(options?: {
  retentionDays?: number;
  batchSize?: number;
  maxBatches?: number;
}): Promise<PurgeLlmCallLogsResult> {
  const retentionDays = Math.max(1, Math.floor(options?.retentionDays ?? LLM_CALL_LOG_RETENTION_DAYS));
  const batchSize = Math.max(1, Math.floor(options?.batchSize ?? DELETE_BATCH_SIZE));
  const maxBatches = Math.max(1, Math.floor(options?.maxBatches ?? DELETE_MAX_BATCHES));
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const startedAt = Date.now();

  const before = await countLlmCallLogRows();
  let deleted = 0;
  const batches: Array<{ size: number; durationMs: number }> = [];
  for (let i = 0; i < maxBatches; i++) {
    const batchStart = Date.now();
    const rows = normalizeRows(await getDb().execute(sql`
      delete from llm_call_logs
      where created_at < ${cutoff}
      limit ${batchSize}
    `));
    const affected = Number(rows[0]?.affectedRows ?? rows[0]?.affected_rows ?? 0);
    deleted += affected;
    batches.push({ size: affected, durationMs: Date.now() - batchStart });
    if (affected < batchSize) break;
  }
  const after = await countLlmCallLogRows();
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
