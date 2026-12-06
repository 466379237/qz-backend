import { aiWorkflowApprovalService } from '../../../services/aiWorkflowApproval.service.js';
import { doTRecordService } from '../../../services/doTRecord.service.js';
import { loadDoTConfig } from '../../../services/doTConfig.service.js';
import { holdingReconcileService } from '../../../services/holdingReconcile.service.js';
import { toDateKey } from '../../../utils/doTCommon.js';
import { logger } from '../../../utils/logger.js';
import { latestTradingDay } from '../../../utils/tradingDays.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type WorkflowNodeDef,
} from '../types.js';
import type {
  WriteExecutionResult,
  WriteNodeHandler,
  WriteProposal,
  WriteRowOutcome,
} from '../writeContract.js';
import { DOT_CHAT_WRITE_SPEC } from '../writeCatalog.js';

/**
 * 做T 落库写节点（write.dot.createRecords）
 *
 * 数据来源优先级：
 *   1) 用户在确认卡片上改过的最终草稿（approval.decision_payload_json）；
 *   2) 暂停前的预览输出（vars.dotPreview）。
 * 落库复用 doTRecordService 同一套校验/算价/幂等，写节点只负责「取哪份数据」。
 */

function readPath(root: any, path: string): any {
  const segments = path.split('.').map((item) => item.trim()).filter(Boolean);
  let cursor = root;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

function parseJson(raw: any): any {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

/**
 * 做T 多笔的公共字段：模型可能把股票/方向放 params，只把价格数量放逐笔数组。
 * 写库前必须下沉到每一笔，否则单条记录会缺 stockCode/openPrice 等必填项。
 */
const DOT_COMMON_KEYS = [
  'stockCode', 'stockName', 'direction', 'securityType',
  'openTime', 'targetMode', 'targetRate', 'availableCash', 'alreadyExecuted',
  'triggerMode', 'validDays', 'repeatPolicy', 'maxFills',
  'triggerMonitorPrice', 'triggerPct', 'triggerTargetPrice', 'trainingOrderId',
];

function isRecord(value: any): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 取第一个非空对象数组（records / trades 等不同键名都兼容） */
function firstRecordArray(...candidates: any[]): Record<string, any>[] {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      const rows = candidate.filter(isRecord);
      if (rows.length) return rows;
    }
  }
  return [];
}

/** 公共字段补进每一笔：只补空值，逐笔自带的价格/数量优先 */
function mergeCommonFields(
  rows: Record<string, any>[],
  common: Record<string, any> | null | undefined,
): Record<string, any>[] {
  if (!isRecord(common)) return rows;
  return rows.map((row) => {
    const next: Record<string, any> = { ...row };
    for (const key of DOT_COMMON_KEYS) {
      const value = common[key];
      if (value === undefined || value === null || value === '') continue;
      if (next[key] === undefined || next[key] === null || next[key] === '') next[key] = value;
    }
    return next;
  });
}

/**
 * 从任意草稿/预览载荷里取出多笔记录
 * 兼容：{records} / {trades} / {params:{records|trades}}，
 * 顶层是单笔但带 trades 时（本次线上真实形态）也能展开成多笔。
 */
function pickRecords(source: any): Record<string, any>[] {
  if (!isRecord(source)) return [];
  const params = isRecord(source.params) ? source.params : null;
  const rows = firstRecordArray(source.records, source.trades, params?.records, params?.trades);
  return mergeCommonFields(rows, params ?? source);
}

/**
 * 登记成功后的「真验证」：拿落库后的做T 记录重跑对账，而不是直接把对账行改成已解决。
 *
 * 为什么必须重算：登记只是把用户说的交易记下来，未必能把持股差额完全解释清楚。
 * 历史实现无条件写 balanced=1、residual=0，于是「买了 1600 股、实际只多 900 股」
 * 这种明显对不上的情况也会显示成功，且把对账行永久锁成 RESOLVED（删除记录后也不会回滚）。
 *
 * 为什么吞异常：对账只用于提示与二次询问，不能反过来让已经写成功的登记失败。
 */
export interface ReconcileVerification {
  stockCode: string;
  tradeDate: string;
  balanced: boolean | null;
  residualQty: number | null;
  expectedQty: number | null;
  error?: string;
}

async function verifyReconcile(userId: number, rows: any[]): Promise<ReconcileVerification[]> {
  const seen = new Set<string>();
  const results: ReconcileVerification[] = [];
  for (const row of rows) {
    const stockCode = String(row?.stockCode ?? '').trim();
    // 与写库同一口径：openTime 统一取日期部分（Date / YYYY-MM-DD / YYYY-MM-DD HH:mm:ss 都兼容）
    const day = toDateKey(row?.openTime);
    if (!/^\d{6}$/.test(stockCode) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const key = `${stockCode}:${day}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const result = await holdingReconcileService.refresh(userId, stockCode, day);
    if (!result) {
      results.push({ stockCode, tradeDate: day, balanced: null, residualQty: null, expectedQty: null, error: '对账重算失败' });
      continue;
    }
    if (result.disabled || result.skipped) {
      results.push({
        stockCode,
        tradeDate: day,
        balanced: null,
        residualQty: null,
        expectedQty: null,
        error: result.skipReason || '对账未启用',
      });
      continue;
    }
    results.push({
      stockCode,
      tradeDate: day,
      balanced: result.balanced === true,
      residualQty: Number(result.residualQty ?? 0),
      expectedQty: Number(result.expectedQty ?? 0),
    });
  }
  return results;
}

/**
 * 把验证结果拼成人话，作为聊天回复正文。
 *
 * 口径：差额只做提示，不再决定是否写入。分次登记时第一次可能仍欠仓，
 * 这里必须明确告诉用户「还差多少、可以继续登记」，而不是让用户以为登记失败。
 */
export function buildVerifyMessage(
  base: string,
  verifications: ReconcileVerification[],
): string {
  // balanced=null 表示对账没跑成（无基数/工作流失败），不展示对账结论
  const checked = verifications.filter((item) => item.balanced !== null);
  if (!checked.length) return base;

  const describe = (item: ReconcileVerification) => {
    const residual = Number(item.residualQty ?? 0);
    const expected = Number(item.expectedQty ?? 0);
    const current = expected + residual;
    const prefix = checked.length > 1 ? `${item.stockCode} ` : '';
    if (residual < 0) {
      return `${prefix}还差 ${Math.abs(residual)} 股没说明`
        + `（按记录应有 ${expected} 股、实际 ${current} 股）`;
    }
    if (residual > 0) {
      return `${prefix}多出 ${residual} 股`
        + `（按记录应有 ${expected} 股、实际 ${current} 股，按加仓处理）`;
    }
    return `${prefix}已对平（当前 ${current} 股）`;
  };

  const shortfalls = checked.filter((item) => Number(item.residualQty ?? 0) < 0);
  if (shortfalls.length) {
    return `${base}，但持股还没对上：${shortfalls.map(describe).join('；')}。`
      + '可继续登记剩余数量，或回复「不用登记」';
  }

  const longs = checked.filter((item) => Number(item.residualQty ?? 0) > 0);
  if (longs.length) {
    return `${base}，${longs.map(describe).join('；')}`;
  }

  if (checked.length === 1) {
    return `${base}，${describe(checked[0])}`;
  }
  return `${base}，${checked.length} 只股票持股均已对平`;
}

/** 正T 可用资金预填倍数：成本 × 1.2 可满足默认 10% 现金预留 */
const BUY_CASH_COVER_RATIO = 1.2;

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 首腿日期缺省值：优先持股变动上下文里的交易日，否则取最近交易日（当天是交易日就用当天）。
 *
 * 为什么必须在这里兜底：聊天意图模型只在用户「明确说了日期」时才输出 openTime，
 * 而确认卡上的日期是选填项，用户不填时回填载荷里没有这个字段；
 * 若此处不补默认值，写节点会把 undefined 交给 validateDoTDraft，
 * 报「登记日期格式无效」并让整条子流程失败（历史上的 chat_dot_confirm_v1 FAILED 即此因）。
 *
 * 为什么不是简单的「今天」：复盘页在周末/盘后登记的是最近交易日的成交，
 * 直接用自然日会撞上「不是交易日，无法登记做 T」。
 */
function resolveDefaultOpenTime(ctx: NodeContext): string {
  const holdingDate = String((ctx.input as any)?.holdingChangeContext?.tradeDate ?? '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(holdingDate)) return `${holdingDate} 00:00:00`;
  return `${latestTradingDay()} 00:00:00`;
}

/**
 * 确认卡已不再收集「可用资金」「目标收益率」：落库前补默认值，DB 列继续有值。
 * 已经带值的（如持股变动上下文预填 / 旧确认单快照）优先，不覆盖。
 */
function fillHiddenDefaults(row: any, targetRateDefault: number, defaultOpenTime: string): any {
  if (!row || typeof row !== 'object') return row;
  const openPrice = Number(row.openPrice) || 0;
  const openQty = Number(row.openQty) || 0;
  const cash = Number(row.availableCash);
  const hasOpenTime = row.openTime !== undefined && row.openTime !== null && String(row.openTime).trim() !== '';
  return {
    ...row,
    openTime: hasOpenTime ? row.openTime : defaultOpenTime,
    targetMode: row.targetMode ?? 'RATE',
    targetRate: Number(row.targetRate) > 0 ? Number(row.targetRate) : targetRateDefault,
    availableCash: cash > 0
      ? cash
      : (row.direction === 'BUY_FIRST' && openPrice > 0 && openQty > 0
        ? roundMoney(openPrice * openQty * BUY_CASH_COVER_RATIO)
        : null),
  };
}

/** 统一补齐隐藏字段默认值（直接确认单与工作流审批两条路径共用） */
async function withHiddenDefaults(
  payload: { draft: any; records: any[]; source: string },
  defaultOpenTime: string,
) {
  const cfg = await loadDoTConfig();
  const fill = (row: any) => fillHiddenDefaults(row, cfg.threshold.targetRateDefault, defaultOpenTime);
  return {
    draft: payload.draft ? fill(payload.draft) : null,
    records: payload.records.map(fill),
    source: payload.source,
  };
}

async function resolvePayload(ctx: NodeContext): Promise<{ draft: any; records: any[]; source: string }> {
  const defaultOpenTime = resolveDefaultOpenTime(ctx);
  // 聊天确认单直接执行路径：优先读注入的最终回填载荷，绕过 approval/工作流 run
  if (ctx.confirmPayload) {
    const p = ctx.confirmPayload as any;
    const records = pickRecords(p);
    const draft = p.draft ?? (records.length === 1 ? records[0] : null);
    const text = String(p.text ?? p.question ?? '').slice(0, 60);
    return withHiddenDefaults({ draft, records, source: `聊天登记：${text}` }, defaultOpenTime);
  }

  const approval = await aiWorkflowApprovalService.findLatestByRun(ctx.runId);
  const override = approval?.decisionPayloadJson ? parseJson(approval.decisionPayloadJson) : null;
  const preview = (ctx.vars?.dotPreview ?? ctx.prevOutput ?? ctx.input) as any;

  // 兼容 {records} / {trades} / {params:{records|trades}} 三种历史形态
  const fallbackRecords = pickRecords(preview);
  // 确认卡只回填表单字段：技术字段（日期/目标口径/已成交标记）从上游草稿补回，
  // 避免用户在卡片上没动这些字段时丢失（如持股变动提示的 alreadyExecuted）。
  const mergeTechnicalFields = (row: any, index: number): any => {
    const fallback = fallbackRecords[index] ?? fallbackRecords[0] ?? {};
    return {
      ...row,
      openTime: row?.openTime ?? fallback?.openTime,
      targetMode: row?.targetMode ?? fallback?.targetMode,
      alreadyExecuted: row?.alreadyExecuted ?? fallback?.alreadyExecuted ?? false,
    };
  };
  const records = Array.isArray(override?.records)
    ? override.records.map(mergeTechnicalFields)
    : fallbackRecords.map(mergeTechnicalFields);
  const draft = override?.draft ?? preview?.draft ?? (records.length === 1 ? records[0] : null);
  const text = String(ctx.input?.text ?? ctx.input?.question ?? '').slice(0, 60);
  return withHiddenDefaults({ draft, records, source: `聊天登记：${text}` }, defaultOpenTime);
}

export const dotRecordWriteHandler: WriteNodeHandler = {
  writeKey: DOT_CHAT_WRITE_SPEC.writeKey,
  targetTable: DOT_CHAT_WRITE_SPEC.targetTable,
  operation: DOT_CHAT_WRITE_SPEC.operation,
  allowedFields: DOT_CHAT_WRITE_SPEC.allowedFields,
  keyFields: DOT_CHAT_WRITE_SPEC.keyFields,
  maxRowsPerRun: DOT_CHAT_WRITE_SPEC.maxRowsPerRun,
  configKeys: DOT_CHAT_WRITE_SPEC.configKeys,
  paramSchema: { type: 'object', additionalProperties: false, properties: {} },

  async propose(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteProposal> {
    const { draft, records } = await resolvePayload(ctx);
    const rows = records.length ? records : (draft ? [draft] : []);
    return {
      writeKey: this.writeKey,
      handlerKey: String(node.handlerKey ?? this.writeKey),
      targetTable: this.targetTable,
      operation: 'INSERT',
      keyFields: this.keyFields,
      proposedRows: rows.map((row: any) => ({
        direction: row.direction,
        stockCode: row.stockCode,
        stockName: row.stockName,
        openPrice: row.openPrice,
        openQty: row.openQty,
        openTime: row.openTime,
        targetMode: row.targetMode,
        targetRate: row.targetRate,
        source: 'CHAT',
        triggerMode: row.triggerMode ?? null,
        triggerParams: row.triggerParams ?? null,
        triggerMonitorPrice: row.triggerMonitorPrice ?? null,
        triggerPct: row.triggerPct ?? null,
        triggerTargetPrice: row.triggerTargetPrice ?? null,
        trainingOrderId: row.trainingOrderId ?? null,
      })),
      affectedRows: rows.length,
      wouldCreate: rows.length,
      wouldUpdate: 0,
      summary: `将登记 ${rows.length} 笔做T 记录`,
    };
  },

  async execute(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteExecutionResult> {
    const { draft, records, source } = await resolvePayload(ctx);
    if (!records.length && !draft) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '做T 写节点没有拿到草稿数据，无法登记');
    }

    // 对账差额只做落库后的提示，不参与写入决策：分次登记、加仓等合法场景不应被拦截
    const isBatch = records.length > 1;
    let created = 0;
    let total = 0;
    let duplicated = false;
    let detail: any = null;

    if (isBatch) {
      const result: any = await doTRecordService.createBatch(ctx.userId, { records, source: 'CHAT' });
      created = Number(result.created ?? 0);
      total = Number(result.total ?? records.length);
      duplicated = result.duplicated === true;
      detail = result;
    } else {
      const payload = { ...(records[0] ?? draft), source: 'CHAT', note: source };
      const result: any = await doTRecordService.createRecord(ctx.userId, payload);
      created = result?.duplicated ? 0 : 1;
      total = 1;
      duplicated = result?.duplicated === true;
      detail = result;
    }

    const rows: WriteRowOutcome[] = Array.from({ length: total }).map((_, index) => ({
      writeKey: this.writeKey,
      action: index < created ? 'CREATED' : 'REPLAYED',
      rowId: null,
    }));

    const result: WriteExecutionResult & Record<string, any> = {
      writeKey: this.writeKey,
      handlerKey: String(node.handlerKey ?? this.writeKey),
      targetTable: this.targetTable,
      operation: 'INSERT',
      affectedRows: created,
      createdRows: created,
      updatedRows: 0,
      skippedRows: 0,
      replayedRows: Math.max(0, total - created),
      rows,
      // 供聊天答复直接使用的业务摘要（WriteExecutionResult 之外的附加字段）
      created,
      total,
      duplicated,
      record: isBatch ? null : detail,
      batch: isBatch ? detail : null,
    };

    // 对账闭环：按落库后的记录重算「股票 + 日期」的对账，并把结果写进聊天回复
    try {
      const verifications = await verifyReconcile(
        ctx.userId,
        records.length ? records : (draft ? [draft] : []),
      );
      if (verifications.length) {
        const base = created > 0
          ? `已登记 ${created} 笔做T 记录`
          : `这批 ${total} 笔已存在，未重复登记`;
        result.verification = verifications;
        result.message = buildVerifyMessage(base, verifications);
      }
    } catch (error: any) {
      logger.warn(`[dot-write] 登记后对账验证失败: ${error?.message || error}`);
    }
    return result;
  },
};

/**
 * 确认前预检：把写节点要跑的「归一化 → 批次对账 guard → 做T 校验（交易日/停牌/可卖底仓/重复笔）」
 * 提前跑一遍，**不落库**。
 *
 * 为什么需要：审批单一旦被 decide 就作废（status 从 PENDING 变成 APPROVED），
 * 之后再在写节点报错，用户改完也没法重提，卡片和输入一起废掉
 * （run 1961 重复笔、run 2305 可卖底仓不足都是这么烧掉的）。
 *
 * 归一化复用 resolvePayload：它优先读 approval.decision_payload_json，
 * 也就是用户在卡片上改过的最终值，保证「预检的数据 = 真正要写的数据」。
 */
export async function precheckDotWrite(params: {
  userId: number;
  runId: number;
  /** 子 run 的初始入参（提供 holdingChangeContext 与预览兜底记录） */
  input?: Record<string, any> | null;
}): Promise<{ total: number; toCreate: number; duplicated: boolean; rows: any[] }> {
  const ctx = {
    runId: params.runId,
    userId: params.userId,
    input: (params.input ?? {}) as Record<string, any>,
    vars: {},
    prevOutput: null,
  } as unknown as NodeContext;

  const { draft, records } = await resolvePayload(ctx);
  const rows = records.length ? records : (draft ? [draft] : []);
  if (!rows.length) throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '做T 写节点没有拿到草稿数据，无法登记');

  // 只做字段/重复笔/可卖底仓等真实校验；对账差额在落库后由 verifyReconcile 提示
  return await doTRecordService.precheckBatch(params.userId, { records: rows, source: 'CHAT' });
}

// readPath 保留为后续扩展入参映射的工具（当前数据来自 vars/审批载荷）
void readPath;
