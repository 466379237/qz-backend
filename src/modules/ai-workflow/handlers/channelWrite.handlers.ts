import { channelService } from '../../../services/channel.service.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type WorkflowNodeDef,
} from '../types.js';
import {
  resolveWriteParams,
  type WriteExecutionResult,
  type WriteNodeHandler,
  type WriteProposal,
  type WriteRowOutcome,
} from '../writeContract.js';
import {
  CHANNEL_CREATE_WRITE_SPEC,
  CHANNEL_DELETE_WRITE_SPEC,
  CHANNEL_STOCK_ADD_WRITE_SPEC,
  CHANNEL_STOCK_DELETE_WRITE_SPEC,
  type WriteNodeSpec,
} from '../writeCatalog.js';

/**
 * 聊天渠道商管理写节点（4 个）
 *
 * 数据只来自解析节点 vars.channelParse.params（经 node.inputs 映射），
 * 落库复用 channelService，保证去重 / 软删 / 级联软删 / 名称兜底与页面完全一致。
 * 这里不直连数据库，也不接受运行期传入表名。
 */

/** 统一入参形态：node.inputs 只映射一个 params 对象，schema 再校验其内部字段 */
function paramsSchema(properties: Record<string, any>, required: string[]) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['params'],
    properties: {
      params: {
        type: 'object',
        additionalProperties: false,
        required,
        properties,
      },
    },
  };
}

function readParams(
  handler: WriteNodeHandler,
  node: WorkflowNodeDef,
  ctx: NodeContext,
): Record<string, any> {
  const merged = resolveWriteParams(handler, node, ctx);
  const params = merged.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_INPUT,
      `写节点 ${node.nodeKey} 缺少 params 对象`,
    );
  }
  return params as Record<string, any>;
}

/** 业务异常统一转成节点失败，保留原始文案便于聊天展示 */
function wrapError(error: any): WorkflowError {
  if (error instanceof WorkflowError) return error;
  return WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, error?.message || '渠道商操作失败');
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 组装统一执行结果；extra 里的 message 会被编排层用作确认后的答复文案 */
function buildResult(
  spec: WriteNodeSpec,
  node: WorkflowNodeDef,
  params: { action: 'CREATED' | 'DELETED'; rowId: number | null; message: string },
): WriteExecutionResult & Record<string, any> {
  const rows: WriteRowOutcome[] = [{ writeKey: spec.writeKey, action: params.action, rowId: params.rowId }];
  return {
    writeKey: spec.writeKey,
    handlerKey: String(node.handlerKey ?? spec.writeKey),
    targetTable: spec.targetTable,
    operation: spec.operation,
    affectedRows: 1,
    createdRows: params.action === 'CREATED' ? 1 : 0,
    updatedRows: 0,
    skippedRows: 0,
    replayedRows: 0,
    rows,
    action: spec.writeKey,
    message: params.message,
  };
}

function channelLabel(params: Record<string, any>): string {
  const name = textOf(params.channelName);
  if (name) return name;
  return `渠道商#${String(params.channelId ?? '')}`;
}

/* ---------------- 1) 新增渠道商 ---------------- */

export const CHANNEL_CREATE_HANDLER: WriteNodeHandler = {
  writeKey: CHANNEL_CREATE_WRITE_SPEC.writeKey,
  targetTable: CHANNEL_CREATE_WRITE_SPEC.targetTable,
  operation: CHANNEL_CREATE_WRITE_SPEC.operation,
  allowedFields: CHANNEL_CREATE_WRITE_SPEC.allowedFields,
  keyFields: CHANNEL_CREATE_WRITE_SPEC.keyFields,
  maxRowsPerRun: CHANNEL_CREATE_WRITE_SPEC.maxRowsPerRun,
  configKeys: CHANNEL_CREATE_WRITE_SPEC.configKeys,
  paramSchema: paramsSchema(
    {
      name: { type: 'string' },
      remark: { type: 'string' },
      enabled: { type: 'boolean' },
    },
    ['name'],
  ),

  async propose(node, ctx): Promise<WriteProposal> {
    const params = readParams(CHANNEL_CREATE_HANDLER, node, ctx);
    const name = textOf(params.name);
    const existed = await channelService.getList(ctx.userId, { page: 1, pageSize: 200, name });
    const duplicated = (existed.list ?? []).some((item: any) => item.name === name);
    const wouldCreate = name && !duplicated ? 1 : 0;
    return {
      writeKey: CHANNEL_CREATE_HANDLER.writeKey,
      handlerKey: String(node.handlerKey ?? CHANNEL_CREATE_HANDLER.writeKey),
      targetTable: CHANNEL_CREATE_HANDLER.targetTable,
      operation: CHANNEL_CREATE_HANDLER.operation,
      keyFields: CHANNEL_CREATE_HANDLER.keyFields,
      proposedRows: wouldCreate ? [{ name, remark: textOf(params.remark) || null }] : [],
      affectedRows: wouldCreate,
      wouldCreate,
      wouldUpdate: 0,
      summary: duplicated ? `渠道商「${name}」已存在，不会重复创建` : `将新增渠道商「${name}」`,
    };
  },

  async execute(node, ctx): Promise<WriteExecutionResult> {
    const params = readParams(CHANNEL_CREATE_HANDLER, node, ctx);
    const name = textOf(params.name);
    if (!name) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '渠道商名称不能为空');
    }
    try {
      const created: any = await channelService.create(ctx.userId, {
        name,
        remark: textOf(params.remark) || undefined,
        enabled: typeof params.enabled === 'boolean' ? params.enabled : undefined,
      });
      return buildResult(CHANNEL_CREATE_WRITE_SPEC, node, {
        action: 'CREATED',
        rowId: Number(created?.id) || null,
        message: `已新增渠道商「${name}」`,
      });
    } catch (error: any) {
      throw wrapError(error);
    }
  },
};

/* ---------------- 2) 删除渠道商 ---------------- */

export const CHANNEL_DELETE_HANDLER: WriteNodeHandler = {
  writeKey: CHANNEL_DELETE_WRITE_SPEC.writeKey,
  targetTable: CHANNEL_DELETE_WRITE_SPEC.targetTable,
  operation: CHANNEL_DELETE_WRITE_SPEC.operation,
  allowedFields: CHANNEL_DELETE_WRITE_SPEC.allowedFields,
  keyFields: CHANNEL_DELETE_WRITE_SPEC.keyFields,
  maxRowsPerRun: CHANNEL_DELETE_WRITE_SPEC.maxRowsPerRun,
  configKeys: CHANNEL_DELETE_WRITE_SPEC.configKeys,
  paramSchema: paramsSchema(
    {
      channelId: { type: 'integer', minimum: 1 },
      channelName: { type: 'string' },
    },
    ['channelId'],
  ),

  async propose(node, ctx): Promise<WriteProposal> {
    const params = readParams(CHANNEL_DELETE_HANDLER, node, ctx);
    const channelId = Number(params.channelId);
    let existed = false;
    try {
      existed = Boolean(await channelService.getById(ctx.userId, channelId));
    } catch {
      existed = false;
    }
    const wouldDelete = existed ? 1 : 0;
    return {
      writeKey: CHANNEL_DELETE_HANDLER.writeKey,
      handlerKey: String(node.handlerKey ?? CHANNEL_DELETE_HANDLER.writeKey),
      targetTable: CHANNEL_DELETE_HANDLER.targetTable,
      operation: CHANNEL_DELETE_HANDLER.operation,
      keyFields: CHANNEL_DELETE_HANDLER.keyFields,
      proposedRows: existed ? [{ channelId }] : [],
      affectedRows: wouldDelete,
      wouldCreate: 0,
      wouldUpdate: 0,
      wouldDelete,
      summary: existed
        ? `将删除渠道商「${channelLabel(params)}」（软删，并连带其下股票）`
        : `渠道商「${channelLabel(params)}」不存在`,
    };
  },

  async execute(node, ctx): Promise<WriteExecutionResult> {
    const params = readParams(CHANNEL_DELETE_HANDLER, node, ctx);
    const channelId = Number(params.channelId);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '渠道商 ID 不合法');
    }
    try {
      // 先取股票数用于生成可读摘要，异常时按 0 处理，不影响删除主流程
      let stockCount = 0;
      try {
        const stocks = await channelService.getStocks(ctx.userId, channelId);
        stockCount = Array.isArray(stocks) ? stocks.length : 0;
      } catch {
        stockCount = 0;
      }
      const result: any = await channelService.delete(ctx.userId, channelId);
      const suffix = stockCount > 0 ? `，并连带删除其下 ${stockCount} 只股票` : '';
      return buildResult(CHANNEL_DELETE_WRITE_SPEC, node, {
        action: 'DELETED',
        rowId: Number(result?.id ?? channelId) || null,
        message: `已删除渠道商「${channelLabel(params)}」${suffix}`,
      });
    } catch (error: any) {
      throw wrapError(error);
    }
  },
};

/* ---------------- 3) 渠道商新增股票 ---------------- */

export const CHANNEL_STOCK_ADD_HANDLER: WriteNodeHandler = {
  writeKey: CHANNEL_STOCK_ADD_WRITE_SPEC.writeKey,
  targetTable: CHANNEL_STOCK_ADD_WRITE_SPEC.targetTable,
  operation: CHANNEL_STOCK_ADD_WRITE_SPEC.operation,
  allowedFields: CHANNEL_STOCK_ADD_WRITE_SPEC.allowedFields,
  keyFields: CHANNEL_STOCK_ADD_WRITE_SPEC.keyFields,
  maxRowsPerRun: CHANNEL_STOCK_ADD_WRITE_SPEC.maxRowsPerRun,
  configKeys: CHANNEL_STOCK_ADD_WRITE_SPEC.configKeys,
  paramSchema: paramsSchema(
    {
      channelId: { type: 'integer', minimum: 1 },
      channelName: { type: 'string' },
      stockCode: { type: 'string', pattern: '^[0-9]{6}$' },
      stockName: { type: 'string' },
      buyRange: { type: 'string' },
      stopLossRange: { type: 'string' },
      position: { type: 'string' },
      note: { type: 'string' },
    },
    ['channelId', 'stockCode', 'stockName'],
  ),

  async propose(node, ctx): Promise<WriteProposal> {
    const params = readParams(CHANNEL_STOCK_ADD_HANDLER, node, ctx);
    const channelId = Number(params.channelId);
    const stockCode = textOf(params.stockCode);
    let duplicated = false;
    try {
      const stocks: any[] = await channelService.getStocks(ctx.userId, channelId);
      duplicated = stocks.some((item: any) => item.stockCode === stockCode);
    } catch {
      duplicated = false;
    }
    const wouldCreate = duplicated ? 0 : 1;
    return {
      writeKey: CHANNEL_STOCK_ADD_HANDLER.writeKey,
      handlerKey: String(node.handlerKey ?? CHANNEL_STOCK_ADD_HANDLER.writeKey),
      targetTable: CHANNEL_STOCK_ADD_HANDLER.targetTable,
      operation: CHANNEL_STOCK_ADD_HANDLER.operation,
      keyFields: CHANNEL_STOCK_ADD_HANDLER.keyFields,
      proposedRows: wouldCreate
        ? [{ channelId, stockCode, stockName: textOf(params.stockName) }]
        : [],
      affectedRows: wouldCreate,
      wouldCreate,
      wouldUpdate: 0,
      summary: duplicated
        ? `股票 ${stockCode} 已在渠道商「${channelLabel(params)}」下，不会重复添加`
        : `将在渠道商「${channelLabel(params)}」下添加 ${textOf(params.stockName)}(${stockCode})`,
    };
  },

  async execute(node, ctx): Promise<WriteExecutionResult> {
    const params = readParams(CHANNEL_STOCK_ADD_HANDLER, node, ctx);
    const channelId = Number(params.channelId);
    const stockCode = textOf(params.stockCode);
    const stockName = textOf(params.stockName);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '渠道商 ID 不合法');
    }
    if (!stockCode || !stockName) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '股票代码和名称不能为空');
    }
    try {
      const created: any = await channelService.addStock(ctx.userId, channelId, {
        stockCode,
        stockName,
        buyRange: textOf(params.buyRange) || undefined,
        stopLossRange: textOf(params.stopLossRange) || undefined,
        position: textOf(params.position) || undefined,
        note: textOf(params.note) || undefined,
      });
      return buildResult(CHANNEL_STOCK_ADD_WRITE_SPEC, node, {
        action: 'CREATED',
        rowId: Number(created?.id) || null,
        message: `已在渠道商「${channelLabel(params)}」下添加 ${stockName}(${stockCode})`,
      });
    } catch (error: any) {
      throw wrapError(error);
    }
  },
};

/* ---------------- 4) 渠道商删除股票 ---------------- */

export const CHANNEL_STOCK_DELETE_HANDLER: WriteNodeHandler = {
  writeKey: CHANNEL_STOCK_DELETE_WRITE_SPEC.writeKey,
  targetTable: CHANNEL_STOCK_DELETE_WRITE_SPEC.targetTable,
  operation: CHANNEL_STOCK_DELETE_WRITE_SPEC.operation,
  allowedFields: CHANNEL_STOCK_DELETE_WRITE_SPEC.allowedFields,
  keyFields: CHANNEL_STOCK_DELETE_WRITE_SPEC.keyFields,
  maxRowsPerRun: CHANNEL_STOCK_DELETE_WRITE_SPEC.maxRowsPerRun,
  configKeys: CHANNEL_STOCK_DELETE_WRITE_SPEC.configKeys,
  paramSchema: paramsSchema(
    {
      channelId: { type: 'integer', minimum: 1 },
      channelName: { type: 'string' },
      stockId: { type: 'integer', minimum: 1 },
      stockCode: { type: 'string', pattern: '^[0-9]{6}$' },
      stockName: { type: 'string' },
    },
    ['channelId', 'stockId'],
  ),

  async propose(node, ctx): Promise<WriteProposal> {
    const params = readParams(CHANNEL_STOCK_DELETE_HANDLER, node, ctx);
    const channelId = Number(params.channelId);
    const stockId = Number(params.stockId);
    let existed = false;
    try {
      const stocks: any[] = await channelService.getStocks(ctx.userId, channelId);
      existed = stocks.some((item: any) => Number(item.id) === stockId);
    } catch {
      existed = false;
    }
    const wouldDelete = existed ? 1 : 0;
    const stockLabel = `${textOf(params.stockName)}(${textOf(params.stockCode)})`;
    return {
      writeKey: CHANNEL_STOCK_DELETE_HANDLER.writeKey,
      handlerKey: String(node.handlerKey ?? CHANNEL_STOCK_DELETE_HANDLER.writeKey),
      targetTable: CHANNEL_STOCK_DELETE_HANDLER.targetTable,
      operation: CHANNEL_STOCK_DELETE_HANDLER.operation,
      keyFields: CHANNEL_STOCK_DELETE_HANDLER.keyFields,
      proposedRows: existed ? [{ channelId, stockId, stockCode: textOf(params.stockCode) }] : [],
      affectedRows: wouldDelete,
      wouldCreate: 0,
      wouldUpdate: 0,
      wouldDelete,
      summary: existed
        ? `将从渠道商「${channelLabel(params)}」下删除 ${stockLabel}`
        : `渠道商「${channelLabel(params)}」下没有 ${stockLabel}`,
    };
  },

  async execute(node, ctx): Promise<WriteExecutionResult> {
    const params = readParams(CHANNEL_STOCK_DELETE_HANDLER, node, ctx);
    const channelId = Number(params.channelId);
    const stockId = Number(params.stockId);
    if (!Number.isInteger(channelId) || channelId <= 0 || !Number.isInteger(stockId) || stockId <= 0) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '渠道商或股票 ID 不合法');
    }
    try {
      const result: any = await channelService.deleteStock(ctx.userId, channelId, stockId);
      const stockLabel = `${textOf(params.stockName)}(${textOf(params.stockCode)})`;
      return buildResult(CHANNEL_STOCK_DELETE_WRITE_SPEC, node, {
        action: 'DELETED',
        rowId: Number(result?.id ?? stockId) || null,
        message: `已从渠道商「${channelLabel(params)}」下删除 ${stockLabel}`,
      });
    } catch (error: any) {
      throw wrapError(error);
    }
  },
};
