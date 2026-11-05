import type { NodeHandler } from '../types.js';

/**
 * rule 节点 handler 白名单注册表（拆解 T17 的 B3 雏形）
 *
 * 硬约束：
 *   1) handler 只能在编译期注册进这张表，`ai_workflow_nodes.config` 只能带标量参数；
 *   2) 引擎加载工作流时按 handler_key 反查本表，未注册的 key 直接 2001 拒绝；
 *   3) B4 会在此表上补 stockEvalBuildContext / stockEvalAuthorityBackfill /
 *      placeholderSanitize / outputContractValidate；B3 只提供 noop 与 echo 供测试与串联。
 */

const TRUNCATE_LIMIT = 2000;

function safeStringify(value: unknown, limit = TRUNCATE_LIMIT): string {
  try {
    const text = JSON.stringify(value);
    if (!text) return String(value ?? '');
    return text.length > limit ? `${text.slice(0, limit)}...[TRUNCATED]` : text;
  } catch {
    return '[UNSERIALIZABLE]';
  }
}

export const RULE_HANDLERS: Record<string, NodeHandler> = {
  /** 空操作：用于 start→rule(noop)→end 这类连通性验证与占位节点 */
  noop: async () => ({ output: { ok: true } }),

  /** 原样透传上游输出（无上游时透传本次执行入参），便于串联排查 */
  echo: async (_node, ctx) => ({
    output: ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input,
  }),

  /** 文本摘要：把上游输出压成一个短字符串，避免大对象在 trace 里反复放大 */
  digest: async (_node, ctx) => {
    const target = ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;
    return { output: { digest: safeStringify(target, 500) } };
  },
};

export function getRuleHandler(handlerKey: string): NodeHandler | undefined {
  return RULE_HANDLERS[String(handlerKey ?? '').trim()];
}
