import {
  STOCK_POOL_WRITE_HANDLER,
} from './handlers/stockPoolWrite.handler.js';
import type { WriteNodeHandler } from './writeContract.js';

export {
  getWriteSpec,
  WRITE_HANDLER_CONFIG_KEYS,
  WRITE_NODE_SPECS,
  type WriteNodeSpec,
} from './writeCatalog.js';

/**
 * 写节点注册表（编译期固定）
 *
 * 谁能加：只能改源码新增 handler 并在这里注册，走代码评审；数据库 / 配置 / 节点 config
 * 都无法新增条目，也无法改目标表。
 *
 * 为什么不做成 ai_tools 那样「可登记」：ai_tools 是「模型可自选工具」的信任级别，
 * 写节点是「定义期钉死」的信任级别。两者混表等于把「模型能不能自己决定写库」
 * 这道边界抹平，所以这里刻意用另一张表、另一条执行路径。
 */
export const WRITE_NODE_HANDLERS: Record<string, WriteNodeHandler> = {
  [STOCK_POOL_WRITE_HANDLER.writeKey]: STOCK_POOL_WRITE_HANDLER,
};

/** 按 handlerKey 取写节点；未注册返回 undefined（调用方负责 2001） */
export function getWriteHandler(handlerKey: string): WriteNodeHandler | undefined {
  return WRITE_NODE_HANDLERS[String(handlerKey ?? '').trim()];
}
