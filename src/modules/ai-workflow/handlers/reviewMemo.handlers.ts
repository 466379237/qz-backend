/**
 * 复盘「备忘录上下文」rule 节点（M4）
 *
 * 职责：把 service 预先筛选好的「本次相关备忘录」拼接到复盘总览提示词末尾。
 *   - 不取数、不写库：相关性筛选在 memos.service.listRelevantForReview，
 *     与 legacy 路径共用 reviewMemoContext 的格式化函数，保证送进模型的文本一致；
 *   - 入参：ctx.prevOutput（上游 roBuildContext 输出的提示词）+ ctx.input.memos（备忘数组）；
 *   - 无备忘时原样透传提示词，不注入占位文案。
 */
import type { NodeHandler } from '../types.js';
import { appendMemoContext, buildMemoContextBlock } from '../reviewMemoContext.js';

export const reviewMemoContextHandler: NodeHandler = async (_node, ctx) => {
  const input = (ctx.input || {}) as Record<string, any>;
  const prompt = String(
    ctx.prevOutput !== undefined && ctx.prevOutput !== null
      ? ctx.prevOutput
      : (input.input ?? ''),
  );
  const memos = Array.isArray(input.memos) ? input.memos : [];
  return { output: appendMemoContext(prompt, buildMemoContextBlock(memos)) };
};
