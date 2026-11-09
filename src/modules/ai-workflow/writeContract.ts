import { ENGINE_ERRORS, WorkflowError, type NodeContext, type WorkflowNodeDef } from './types.js';
import { validateToolParams } from './toolSchema.js';

/**
 * 写节点契约（M2 写副作用能力）
 *
 * 与另外两张表的关系（硬边界，不允许合并）：
 *   1) ai_tools / TOOL_HANDLERS  = 模型可见的只读工具面，参数由模型给，登记表在库里；
 *   2) RULE_HANDLERS             = 纯逻辑节点，不产生业务写；
 *   3) WRITE_NODE_HANDLERS       = 本文件定义的写节点，**编译期固定**，模型不可见。
 *
 * 为什么写节点不能进 ai_tools：
 *   ai_tools 的语义是「模型可以自己挑一个 toolKey 并带参数调用」，一旦登记了 WRITE，
 *   模型就有机会在任意对话轮次里直接触发写库；而写节点必须由工作流定义（人审过的 DAG）
 *   在确定的位置触发。两者混表等于把「模型可自选」和「定义期钉死」这两种信任级别抹平。
 *
 * 本文件只有类型与纯函数，不 import 数据库，保证可离线单测。
 */

/** DELETE 表示软删（deleted_at 置位），不接受物理删除 */
export type WriteOperation = 'INSERT' | 'UPSERT' | 'DELETE';

/** 影子执行提案：必须能回答「写哪张表、什么操作、几行、关键字段是什么」 */
export interface WriteProposal {
  writeKey: string;
  handlerKey: string;
  targetTable: string;
  operation: WriteOperation;
  /** 行级幂等键字段名（与 keyFields 一致，便于审计直接看到取的是哪几列） */
  keyFields: readonly string[];
  /** 每行本来会写进去的字段值（只含 allowedFields） */
  proposedRows: Array<Record<string, any>>;
  /** 预计影响行数（新建 + 更新；已存在且无需改动的行不计） */
  affectedRows: number;
  /** 预计新建 / 更新的行数，便于人工核对 */
  wouldCreate: number;
  wouldUpdate: number;
  /** 预计软删的行数（DELETE 类写节点使用） */
  wouldDelete?: number;
  summary: string;
}

export type WriteRowAction = 'CREATED' | 'UPDATED' | 'DELETED' | 'SKIPPED' | 'REPLAYED';

export interface WriteRowOutcome {
  writeKey: string;
  action: WriteRowAction;
  rowId: number | null;
}

export interface WriteExecutionResult {
  writeKey: string;
  handlerKey: string;
  targetTable: string;
  operation: WriteOperation;
  /** 本次真实写库行数（新建 + 更新；SKIPPED / REPLAYED 不计） */
  affectedRows: number;
  createdRows: number;
  updatedRows: number;
  skippedRows: number;
  /** 命中写账本、本次未执行的行数（重跑/重试/resume 的证据） */
  replayedRows: number;
  rows: WriteRowOutcome[];
}

/**
 * 写节点 handler：所有「能写什么」的信息都在这里静态声明，
 * 运行期只能给数据参数，不能改目标表/字段/幂等键。
 */
export interface WriteNodeHandler {
  /** 稳定业务键，同时作为 node.handlerKey 使用 */
  writeKey: string;
  /** 唯一目标表；handler 内部语句固定，不接受外部传入表名 */
  targetTable: string;
  operation: WriteOperation;
  /** 允许写入的列名（白名单）；handler 里任何写列都必须在此声明 */
  allowedFields: readonly string[];
  /** 行级幂等键字段；写账本的 write_key 由这些字段拼出 */
  keyFields: readonly string[];
  /** 单次节点执行最多写多少行（防止定义写错把库打穿） */
  maxRowsPerRun: number;
  /** node.config 允许出现的顶层键；其余一律定义期拒绝 */
  configKeys: readonly string[];
  /** 数据参数 JSON Schema（复用 toolSchema 子集） */
  paramSchema: any;
  /** 影子模式：只算提案，绝不写库 */
  propose(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteProposal>;
  /** 正常模式：在一个事务里写业务数据 + 写账本 */
  execute(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteExecutionResult>;
}

/**
 * 解析写节点参数
 *
 * 顺序：node.config 白名单键 → node.inputs 解析结果覆盖（运行期数据优先）。
 * config 或 inputs 里出现白名单外的键一律拒绝——防止借 config 旁路传入表名/语句。
 */
export function resolveWriteParams(
  handler: WriteNodeHandler,
  node: WorkflowNodeDef,
  ctx: NodeContext,
): Record<string, any> {
  const config = (node.config && typeof node.config === 'object' && !Array.isArray(node.config))
    ? (node.config as Record<string, any>)
    : {};

  const merged: Record<string, any> = {};
  for (const key of Object.keys(config)) {
    if (!handler.configKeys.includes(key)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        `写节点 ${node.nodeKey} 的 config 键 [${key}] 不在 handler ${handler.writeKey} 白名单内（允许: ${handler.configKeys.join(', ') || '无'}）`,
      );
    }
    merged[key] = config[key];
  }

  for (const [alias, value] of Object.entries(ctx.resolvedInputs || {})) {
    if (!handler.configKeys.includes(alias)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        `写节点 ${node.nodeKey} 的 inputs 别名 [${alias}] 不在 handler ${handler.writeKey} 白名单内`,
      );
    }
    merged[alias] = value;
  }

  const validation = validateToolParams(handler.paramSchema, merged);
  if (!validation.ok) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_INPUT,
      `写节点 ${node.nodeKey} 参数校验失败: ${validation.message}`,
    );
  }
  return merged;
}

/** 行级幂等键：由 handler 声明的 keyFields 拼出稳定字符串（截断到 128，与账本列宽一致） */
export function buildWriteRowKey(handler: WriteNodeHandler, row: Record<string, any>): string {
  const parts = handler.keyFields.map((field) => String(row[field] ?? '').trim());
  const key = parts.join('|');
  if (!key.replace(/\|/g, '')) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_INPUT,
      `写节点 ${handler.writeKey} 的行缺少幂等键字段 ${handler.keyFields.join('|')}`,
    );
  }
  return key.slice(0, 128);
}
