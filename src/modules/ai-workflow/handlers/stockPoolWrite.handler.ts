import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { aiWorkflowWriteLedger, stockPool } from '../../../db/schema.js';
import { generateUuid } from '../../../utils/uuid.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type WorkflowNodeDef,
} from '../types.js';
import {
  buildWriteRowKey,
  resolveWriteParams,
  type WriteExecutionResult,
  type WriteNodeHandler,
  type WriteProposal,
  type WriteRowAction,
  type WriteRowOutcome,
} from '../writeContract.js';
import { STOCK_POOL_WRITE_SPEC } from '../writeCatalog.js';

/**
 * 写节点：热点风向 → 股池（write.stockpool.upsertFromHotspot）
 *
 * 语义对齐 stockPoolService.ensureFromHotspot / syncPeriodRecommends：
 *   - 按 (user_id, stock_code, deleted_at IS NULL) 判重；
 *   - 已存在只补名称/来源/备注/行业，绝不覆盖用户风控字段（警戒线、成本、持仓等）；
 *   - 新建时来源固定写「热点风向」，备注默认「热点风向自动入库」。
 *
 * 与 legacy 的差异（刻意为之，已写进报告）：
 *   1) 不做 industry 的东财自动补全——网络调用不能放在数据库事务里；
 *      行业由上游（service 预取 / 本地库）显式传入 industry，事务内零网络调用。
 *   2) 行内容完全没变时记 SKIPPED 且不 update，避免无意义的 updated_at 抖动。
 *   3) 支持业务幂等键 batchKey（同交易日同批次）：同一批次重跑时整行记 REPLAYED，
 *      业务表与写账本都不增长；这是 (run, node, stockCode) 之外的第二层幂等。
 */

const SOURCE = '热点风向';
const DEFAULT_NOTE = '热点风向自动入库';
const MAX_NAME_LENGTH = 32;
const MAX_INDUSTRY_LENGTH = 512;
const MAX_BATCH_KEY_LENGTH = 128;

/** 业务幂等占位表（同交易日同批次）：只记「这批行已经被哪个 run 写过」 */
const CLAIM_TABLE = 'ai_workflow_write_claims';

type SecurityType = 'STOCK' | 'ETF' | 'CB';

interface NormalizedItem {
  code: string;
  name: string;
  type: SecurityType;
  industry: string | null;
  /** 行级备注（热点·板块名(代码)），缺省回落全局 note */
  note: string | null;
}

const PARAM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 50,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'name'],
        properties: {
          code: { type: 'string', pattern: '^\\d{6}$' },
          name: { type: 'string' },
          type: { type: 'string', enum: ['STOCK', 'ETF', 'CB'] },
          industry: { type: 'string' },
          note: { type: 'string' },
        },
      },
    },
    note: { type: 'string' },
    batchKey: { type: 'string', pattern: '^[A-Za-z0-9:._-]{1,128}$' },
  },
};

/** 判断 MySQL 唯一键冲突（Drizzle 把 errno 挂在 cause 上，需逐层取） */
function isDuplicateKeyError(e: any): boolean {
  let cur: any = e;
  for (let i = 0; i < 4 && cur; i++) {
    if (cur.errno === 1062 || cur.code === 'ER_DUP_ENTRY') return true;
    cur = cur.cause;
  }
  return false;
}

/** 入参归一化：去重、去空白、长度守卫（不做截断，超长直接失败以便回滚验证） */
function normalizeItems(raw: unknown): NormalizedItem[] {
  if (!Array.isArray(raw)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, 'items 必须是数组');
  }
  const seen = new Set<string>();
  const items: NormalizedItem[] = [];
  for (const entry of raw) {
    const code = String((entry as any)?.code ?? '').trim();
    const name = String((entry as any)?.name ?? '').trim();
    if (!code || !name) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, 'items 每项都必须有非空的 code 与 name');
    }
    if (name.length > MAX_NAME_LENGTH) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_INPUT,
        `股票名称超长（${name.length} > ${MAX_NAME_LENGTH}）: ${code}`,
      );
    }
    if (seen.has(code)) continue;
    seen.add(code);
    const rawType = String((entry as any)?.type ?? 'STOCK').toUpperCase();
    const type: SecurityType = rawType === 'ETF' || rawType === 'CB' ? rawType : 'STOCK';
    const industryRaw = (entry as any)?.industry;
    const industry = typeof industryRaw === 'string' && industryRaw.trim() ? industryRaw.trim() : null;
    if (industry && industry.length > MAX_INDUSTRY_LENGTH) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_INPUT,
        `行业字段超长（${industry.length} > ${MAX_INDUSTRY_LENGTH}）: ${code}`,
      );
    }
    const noteRaw = (entry as any)?.note;
    const rowNote = typeof noteRaw === 'string' && noteRaw.trim() ? noteRaw.trim() : null;
    items.push({ code, name, type, industry, note: rowNote });
  }
  if (!items.length) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, 'items 去重后为空');
  }
  return items;
}

function resolveNote(params: Record<string, any>): string {
  return typeof params.note === 'string' && params.note.trim() ? params.note.trim() : DEFAULT_NOTE;
}

/** 行级备注优先，缺省回落全局 note（legacy 的备注是「热点·板块(代码)」） */
function noteOf(item: NormalizedItem, fallback: string): string {
  return item.note || fallback;
}

/** 业务幂等键：空/超长直接拒绝，避免把长文本塞进唯一索引 */
function resolveBatchKey(params: Record<string, any>): string | null {
  const raw = params.batchKey;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const key = String(raw).trim();
  if (key.length > MAX_BATCH_KEY_LENGTH) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `batchKey 超长（${key.length} > ${MAX_BATCH_KEY_LENGTH}）`);
  }
  return key;
}

/** 读取该批次已占位的写行（影子提案用；只在事务外只读） */
async function loadBatchClaims(db: any, batchKey: string, nodeKey: string): Promise<Set<string>> {
  const raw: any = await db.execute(
    sql`select write_key from ${sql.raw(CLAIM_TABLE)} where batch_key = ${batchKey} and node_key = ${nodeKey}`,
  );
  const rows = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
  return new Set((Array.isArray(rows) ? rows : []).map((row: any) => String(row.write_key ?? '')));
}

/** 事务内预读：该行是否已被同批次的其他 run 写过 */
async function hasBatchClaim(tx: any, batchKey: string, nodeKey: string, writeKey: string): Promise<boolean> {
  const raw: any = await tx.execute(
    sql`select id from ${sql.raw(CLAIM_TABLE)} where batch_key = ${batchKey} and node_key = ${nodeKey} and write_key = ${writeKey} limit 1`,
  );
  const rows = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
  return Array.isArray(rows) && rows.length > 0;
}

/** 事务内占用批次行；唯一键冲突说明并发批次抢先写入，整笔回滚 */
async function claimBatchRow(
  tx: any,
  params: { batchKey: string; nodeKey: string; writeKey: string; runId: number; action: WriteRowAction; rowId: number | null },
): Promise<void> {
  const now = new Date();
  try {
    await tx.execute(
      sql`insert into ${sql.raw(CLAIM_TABLE)}
          (uuid, batch_key, node_key, write_key, target_table, run_id, action, row_id, created_at, updated_at)
          values (${generateUuid()}, ${params.batchKey}, ${params.nodeKey}, ${params.writeKey},
                  ${STOCK_POOL_WRITE_SPEC.targetTable}, ${params.runId}, ${params.action},
                  ${params.rowId}, ${now}, ${now})`,
    );
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.NODE_FAILED,
        `批次幂等键冲突（batch=${params.batchKey} key=${params.writeKey}）：已整笔回滚，由并发 run 负责写入`,
      );
    }
    throw e;
  }
}

function assertRowLimit(node: WorkflowNodeDef, count: number): void {
  if (count > STOCK_POOL_WRITE_SPEC.maxRowsPerRun) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_INPUT,
      `写节点 ${node.nodeKey} 行数 ${count} 超过上限 ${STOCK_POOL_WRITE_SPEC.maxRowsPerRun}`,
    );
  }
}

/** 计算「已存在行需要打的补丁」；返回空对象代表无需改动（SKIPPED） */
function buildPatch(existing: any, item: NormalizedItem, note: string): Record<string, any> {
  const patch: Record<string, any> = {};
  if (existing.stockName !== item.name) patch.stockName = item.name;
  // 仅当来源为空时写热点来源，避免覆盖用户手工来源
  if (!existing.stockSource) patch.stockSource = SOURCE;
  if (note && !existing.note) patch.note = note;
  // 类型只在目标为 ETF 时纠正，避免把 ETF 改回 STOCK
  if (item.type === 'ETF' && existing.securityType !== 'ETF') patch.securityType = 'ETF';
  if (item.industry && !existing.industry) patch.industry = item.industry;
  return patch;
}

function planRow(item: NormalizedItem, note: string) {
  return {
    stockCode: item.code,
    stockName: item.name,
    securityType: item.type,
    stockSource: SOURCE,
    note,
    industry: item.industry,
  };
}

/**
 * 事务内占用账本行。
 * 已存在 → 该行本次不执行（重跑 / 重试 / resume）。
 * 唯一键冲突（并发写同一 run+node+key）→ 抛错让整笔事务回滚，避免双写。
 */
async function claimLedgerRow(
  tx: any,
  params: {
    runId: number;
    nodeKey: string;
    writeKey: string;
    action: WriteRowAction;
    rowId: number | null;
    detail: Record<string, any>;
  },
): Promise<{ claimed: boolean; ledgerId: number | null }> {
  const now = new Date();
  try {
    const inserted = await tx
      .insert(aiWorkflowWriteLedger)
      .values({
        uuid: generateUuid(),
        runId: params.runId,
        nodeKey: params.nodeKey,
        writeKey: params.writeKey,
        targetTable: STOCK_POOL_WRITE_SPEC.targetTable,
        operation: STOCK_POOL_WRITE_SPEC.operation,
        action: params.action,
        rowId: params.rowId,
        affectedRows: params.action === 'SKIPPED' ? 0 : 1,
        detailJson: JSON.stringify(params.detail),
        createdAt: now,
        updatedAt: now,
      })
      .$returningId();
    return { claimed: true, ledgerId: inserted[0]?.id ?? null };
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.NODE_FAILED,
        `写账本冲突（run=${params.runId} node=${params.nodeKey} key=${params.writeKey}）：已整笔回滚，避免重复写入`,
      );
    }
    throw e;
  }
}

export const STOCK_POOL_WRITE_HANDLER: WriteNodeHandler = {
  writeKey: STOCK_POOL_WRITE_SPEC.writeKey,
  targetTable: STOCK_POOL_WRITE_SPEC.targetTable,
  operation: STOCK_POOL_WRITE_SPEC.operation,
  allowedFields: STOCK_POOL_WRITE_SPEC.allowedFields,
  keyFields: STOCK_POOL_WRITE_SPEC.keyFields,
  maxRowsPerRun: STOCK_POOL_WRITE_SPEC.maxRowsPerRun,
  configKeys: STOCK_POOL_WRITE_SPEC.configKeys,
  paramSchema: PARAM_SCHEMA,

  /**
   * 影子提案：只读查询判 create/update，绝不写库。
   * 返回的是完整提案（表、操作、影响行数、每行关键字段值），不是空壳。
   */
  async propose(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteProposal> {
    const params = resolveWriteParams(STOCK_POOL_WRITE_HANDLER, node, ctx);
    const items = normalizeItems(params.items);
    assertRowLimit(node, items.length);
    const note = resolveNote(params);
    const batchKey = resolveBatchKey(params);

    const db = getDb();
    const claimed = batchKey ? await loadBatchClaims(db, batchKey, node.nodeKey) : new Set<string>();
    const codes = items.map((item) => item.code);
    const existingRows = await db
      .select({
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
        securityType: stockPool.securityType,
        stockSource: stockPool.stockSource,
        note: stockPool.note,
        industry: stockPool.industry,
      })
      .from(stockPool)
      .where(
        and(
          eq(stockPool.userId, ctx.userId),
          inArray(stockPool.stockCode, codes),
          isNull(stockPool.deletedAt),
        ),
      );
    const existingMap = new Map(existingRows.map((row) => [row.stockCode, row]));

    let wouldCreate = 0;
    let wouldUpdate = 0;
    let wouldReplay = 0;
    const proposedRows = items.map((item) => {
      const writeKey = buildWriteRowKey(STOCK_POOL_WRITE_HANDLER, { stockCode: item.code });
      if (claimed.has(writeKey)) {
        wouldReplay += 1;
        return { stockCode: item.code, action: 'REPLAY', reason: '同批次已写入' };
      }
      const rowNote = noteOf(item, note);
      const existing = existingMap.get(item.code);
      if (!existing) {
        wouldCreate += 1;
        return { ...planRow(item, rowNote), action: 'CREATE' };
      }
      const patch = buildPatch(existing, item, rowNote);
      if (Object.keys(patch).length) {
        wouldUpdate += 1;
        return { stockCode: item.code, action: 'UPDATE', ...patch };
      }
      return { stockCode: item.code, action: 'SKIP' };
    });

    return {
      writeKey: STOCK_POOL_WRITE_SPEC.writeKey,
      handlerKey: String(node.handlerKey ?? STOCK_POOL_WRITE_SPEC.writeKey),
      targetTable: STOCK_POOL_WRITE_SPEC.targetTable,
      operation: STOCK_POOL_WRITE_SPEC.operation,
      keyFields: STOCK_POOL_WRITE_SPEC.keyFields,
      proposedRows,
      affectedRows: wouldCreate + wouldUpdate,
      wouldCreate,
      wouldUpdate,
      summary:
        `将向 ${STOCK_POOL_WRITE_SPEC.targetTable} 写入 ${wouldCreate + wouldUpdate} 行` +
        `（新建 ${wouldCreate} / 更新 ${wouldUpdate} / 跳过 ${items.length - wouldCreate - wouldUpdate - wouldReplay}` +
        `${wouldReplay ? ` / 批次重放 ${wouldReplay}` : ''}）`,
    };
  },

  /**
   * 正常执行：一个事务里「业务写入 + 账本占位」，任何一步失败整笔回滚。
   * 事务边界刻意不包含任何网络调用，避免长事务持锁。
   */
  async execute(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteExecutionResult> {
    const params = resolveWriteParams(STOCK_POOL_WRITE_HANDLER, node, ctx);
    const items = normalizeItems(params.items);
    assertRowLimit(node, items.length);
    const note = resolveNote(params);
    const batchKey = resolveBatchKey(params);

    const db = getDb();
    return db.transaction(async (tx) => {
      const rows: WriteRowOutcome[] = [];
      let createdRows = 0;
      let updatedRows = 0;
      let skippedRows = 0;
      let replayedRows = 0;

      for (const item of items) {
        const writeKey = buildWriteRowKey(STOCK_POOL_WRITE_HANDLER, { stockCode: item.code });
        const rowNote = noteOf(item, note);

        // 0) 业务幂等：同交易日同批次已写过该行 → 直接 REPLAYED，不碰业务表也不记 run 账本
        if (batchKey && await hasBatchClaim(tx, batchKey, node.nodeKey, writeKey)) {
          replayedRows += 1;
          rows.push({ writeKey, action: 'REPLAYED', rowId: null });
          continue;
        }

        // 1) 账本预读：命中说明本 run 已经写过这一行（重跑/重试/resume）
        const ledgerHit = await tx
          .select({ id: aiWorkflowWriteLedger.id })
          .from(aiWorkflowWriteLedger)
          .where(
            and(
              eq(aiWorkflowWriteLedger.runId, ctx.runId),
              eq(aiWorkflowWriteLedger.nodeKey, node.nodeKey),
              eq(aiWorkflowWriteLedger.writeKey, writeKey),
            ),
          )
          .limit(1);
        if (ledgerHit.length) {
          replayedRows += 1;
          rows.push({ writeKey, action: 'REPLAYED', rowId: null });
          continue;
        }

        // 2) 业务判重（事务内读，保证与写入同一快照）
        const [existing] = await tx
          .select()
          .from(stockPool)
          .where(
            and(
              eq(stockPool.userId, ctx.userId),
              eq(stockPool.stockCode, item.code),
              isNull(stockPool.deletedAt),
            ),
          )
          .limit(1);

        let action: WriteRowAction;
        let rowId: number | null = null;
        let detail: Record<string, any>;

        if (existing) {
          const patch = buildPatch(existing, item, rowNote);
          if (Object.keys(patch).length) {
            await tx
              .update(stockPool)
              .set({ ...patch, updatedAt: new Date() } as any)
              .where(eq(stockPool.id, existing.id));
            action = 'UPDATED';
            updatedRows += 1;
            detail = { stockCode: item.code, patch };
          } else {
            action = 'SKIPPED';
            skippedRows += 1;
            detail = { stockCode: item.code, reason: '字段无需变更' };
          }
          rowId = existing.id;
        } else {
          // 本行由本次语句生成的 uuid，用于事后判定「插入」还是「命中既有行」：
          // ODKU 的 affectedRows 在本项目的连接参数下不可靠——实测 1=插入、1=命中但无变更、2=命中且有变更，
          // 光看 1/2 会把「并发退化更新」误记成 CREATED（影子提案与账本都会失真）。
          const insertUuid = generateUuid();
          const inserted = await tx
            .insert(stockPool)
            .values({
              uuid: insertUuid,
              userId: ctx.userId,
              stockCode: item.code,
              stockName: item.name,
              securityType: item.type,
              stockSource: SOURCE,
              note: rowNote,
              industry: item.industry,
            } as any)
            // 缺口 1：利用库级唯一约束（user_id, stock_code, 仅未软删）兜住跨 run 并发。
            // 预读没读到行、但唯一键已被并发事务占用时，退化成本行的 UPDATE：
            //   - 只补空字段 / 纠正 ETF 类型，语义与 buildPatch 一致，不覆盖用户风控字段；
            //   - id = LAST_INSERT_ID(id) 让并发分支也能拿到 rowId。
            .onDuplicateKeyUpdate({
              set: {
                id: sql`LAST_INSERT_ID(id)`,
                stockName: sql`VALUES(stock_name)`,
                stockSource: sql`IF(stock_source IS NULL OR stock_source = '', VALUES(stock_source), stock_source)`,
                note: sql`IF(note IS NULL OR note = '', VALUES(note), note)`,
                securityType: sql`IF(VALUES(security_type) = 'ETF' AND security_type <> 'ETF', 'ETF', security_type)`,
                industry: sql`IF(industry IS NULL OR industry = '', VALUES(industry), industry)`,
                updatedAt: new Date(),
              },
            });
          const header: any = Array.isArray(inserted) ? inserted[0] : inserted;
          const affected = Number(header?.affectedRows ?? 0);
          rowId = Number(header?.insertId ?? 0) || null;

          // 反查 uuid：命中既有行时 ODKU 不会改 uuid，因此 uuid 相同 = 本次插入
          let createdByThisStatement = false;
          if (rowId) {
            const [owned] = await tx
              .select({ uuid: stockPool.uuid })
              .from(stockPool)
              .where(eq(stockPool.id, rowId))
              .limit(1);
            createdByThisStatement = !!owned && owned.uuid === insertUuid;
          }

          if (createdByThisStatement) {
            action = 'CREATED';
            createdRows += 1;
            detail = planRow(item, rowNote);
          } else if (affected === 2) {
            // 并发窗口：另一个 run 抢先插入，本次落成更新且确实改动了字段
            action = 'UPDATED';
            updatedRows += 1;
            detail = { stockCode: item.code, reason: '并发插入退化为更新' };
          } else {
            // 命中既有行且字段无变化（并发写入内容一致），按幂等命中处理
            action = 'SKIPPED';
            skippedRows += 1;
            detail = { stockCode: item.code, reason: '并发命中既有行，字段无需变更' };
          }
        }

        // 3) 账本落位（与业务写入同一事务；失败则整笔回滚）
        await claimLedgerRow(tx, {
          runId: ctx.runId,
          nodeKey: node.nodeKey,
          writeKey,
          action,
          rowId,
          detail,
        });

        // 4) 业务幂等占位：同批次下次重跑直接 REPLAYED（跨 run 生效）
        if (batchKey) {
          await claimBatchRow(tx, { batchKey, nodeKey: node.nodeKey, writeKey, runId: ctx.runId, action, rowId });
        }

        rows.push({ writeKey, action, rowId });
      }

      return {
        writeKey: STOCK_POOL_WRITE_SPEC.writeKey,
        handlerKey: String(node.handlerKey ?? STOCK_POOL_WRITE_SPEC.writeKey),
        targetTable: STOCK_POOL_WRITE_SPEC.targetTable,
        operation: STOCK_POOL_WRITE_SPEC.operation,
        affectedRows: createdRows + updatedRows,
        createdRows,
        updatedRows,
        skippedRows,
        replayedRows,
        rows,
      };
    });
  },
};
