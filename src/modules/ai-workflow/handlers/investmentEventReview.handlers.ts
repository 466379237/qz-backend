import { eq } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { aiModeRuns } from '../../../db/schema.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeHandler,
} from '../types.js';

/**
 * 复盘事件语义筛选归一化节点：
 * - 校验模型输出的 eventId / decision / matchedSectorCodes 必须在本次输入允许集合内；
 * - 未返回的候选事件补 UNCERTAIN；
 * - 输出 { items, aiModeRunId }，不写业务表。
 */

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function extractJsonObject(raw: unknown, responseLog?: string): Record<string, any> {
  if (isPlainObject(raw)) return raw;
  if (Array.isArray(raw) && raw.length && isPlainObject(raw[0])) return raw[0];
  const text = String(responseLog || '').trim();
  if (!text) return {};
  try {
    const direct = JSON.parse(text);
    if (isPlainObject(direct)) return direct;
    if (Array.isArray(direct) && direct.length && isPlainObject(direct[0])) return direct[0];
  } catch { /* continue */ }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    try {
      const block = JSON.parse(fence[1].trim());
      if (isPlainObject(block)) return block;
      if (Array.isArray(block) && block.length && isPlainObject(block[0])) return block[0];
    } catch { /* continue */ }
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      const sliced = JSON.parse(text.slice(first, last + 1));
      if (isPlainObject(sliced)) return sliced;
    } catch { /* continue */ }
  }
  return {};
}

export const investmentEventReviewScreenNormalizeHandler: NodeHandler = async (_node, ctx) => {
  const prev = isPlainObject(ctx.prevOutput) ? ctx.prevOutput : {};
  const runInput = isPlainObject(ctx.input) ? ctx.input : {};
  const allowedEventIds = new Set<number>(
    (Array.isArray(runInput.allowedEventIds) ? runInput.allowedEventIds : [])
      .map((id: any) => Number(id))
      .filter((id: number) => Number.isFinite(id) && id > 0),
  );
  const allowedSectorCodes = new Set<string>(
    (Array.isArray(runInput.allowedSectorCodes) ? runInput.allowedSectorCodes : [])
      .map((c: any) => String(c || '').trim().toUpperCase())
      .filter(Boolean),
  );

  let responseLog = '';
  const aiModeRunId = Number(prev.aiModeRunId ?? 0) || null;
  if (aiModeRunId) {
    try {
      const db = getDb();
      const [run] = await db
        .select({ responseLog: aiModeRuns.responseLog })
        .from(aiModeRuns)
        .where(eq(aiModeRuns.id, aiModeRunId))
        .limit(1);
      responseLog = String(run?.responseLog ?? '');
    } catch { /* ignore */ }
  }
  if (!responseLog && typeof prev.contentDigest === 'string') responseLog = prev.contentDigest;

  const raw = extractJsonObject(prev.data ?? null, responseLog);
  if (!raw || Object.keys(raw).length === 0) {
    throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, '复盘事件筛选结果不是有效 JSON');
  }
  const rawItems = Array.isArray(raw.items) ? raw.items : (Array.isArray(raw.results) ? raw.results : []);
  const resultMap = new Map<number, Record<string, any>>();
  for (const item of rawItems) {
    if (!isPlainObject(item)) continue;
    const eventId = Number(item.eventId);
    if (!allowedEventIds.has(eventId)) continue;
    const decisionRaw = String(item.decision || '').toUpperCase();
    const decision = ['RELATED', 'NOT_RELATED', 'UNCERTAIN'].includes(decisionRaw) ? decisionRaw : 'UNCERTAIN';
    const matchedSectorCodes = (Array.isArray(item.matchedSectorCodes) ? item.matchedSectorCodes : [])
      .map((c: any) => String(c || '').trim().toUpperCase())
      .filter((c: string) => c && (allowedSectorCodes.size === 0 || allowedSectorCodes.has(c)));
    const reason = String(item.reason || '').trim().slice(0, 120);
    resultMap.set(eventId, { eventId, decision, matchedSectorCodes, reason });
  }

  const items: Array<{ eventId: number; decision: string; matchedSectorCodes: string[]; reason: string }> = [];
  for (const eventId of allowedEventIds) {
    const hit = resultMap.get(eventId);
    if (hit) {
      items.push({
        eventId,
        decision: String(hit.decision),
        matchedSectorCodes: hit.matchedSectorCodes || [],
        reason: String(hit.reason || ''),
      });
    } else {
      items.push({ eventId, decision: 'UNCERTAIN', matchedSectorCodes: [], reason: '模型未返回该事件判定' });
    }
  }

  return { output: { items, aiModeRunId } };
};
