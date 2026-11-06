import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeExecutionResult,
  type WorkflowNodeDef,
} from '../types.js';
import { getWriteHandler } from '../writeRegistry.js';

/**
 * 写节点执行入口（M2）
 *
 * 三处硬校验，缺一不可：
 *   1) 必须显式 writeEffect=true —— 否则即使 handlerKey 在写表里也不执行，
 *      防止「定义漏标 writeEffect」导致影子模式失效；
 *   2) handlerKey 必须命中编译期写注册表 —— 数据库/配置无法注册新写能力；
 *   3) 与 ai_tools 完全隔离 —— 写节点不经过 executeTool，不读 ai_tools 表，
 *      也不受「只读工具门禁」影响；反过来，门禁的只读约束也不会被本节点放宽。
 */
export async function executeWriteNode(
  node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> {
  if (node.writeEffect !== true) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      `节点 ${node.nodeKey} 命中写注册表但未声明 writeEffect=true：写节点必须显式声明，否则影子模式无法拦截`,
    );
  }
  const handlerKey = String(node.handlerKey ?? '').trim();
  const handler = getWriteHandler(handlerKey);
  if (!handler) {
    throw WorkflowError.from(
      ENGINE_ERRORS.MISSING_HANDLER,
      `写节点 handler 未注册: ${node.nodeKey} / ${handlerKey}（写能力只能通过源码注册，不能由配置新增）`,
    );
  }
  const result = await handler.execute(node, ctx);
  return { output: result };
}
