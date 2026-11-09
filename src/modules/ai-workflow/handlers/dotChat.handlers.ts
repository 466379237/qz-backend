import { doTChatService } from '../../../services/doTChat.service.js';
import type { NodeContext, NodeExecutionResult, NodeHandler } from '../types.js';

/**
 * 做T 聊天工作流的两个只读 rule 节点
 *
 * 定位：把原先写在前端 useDoTChat 里的「解析 → 追问 → 预览」搬到工作流里，
 * 由引擎统一审计；真正的落库仍由写节点在用户确认后执行。
 */

function upstream(ctx: NodeContext): any {
  return ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;
}

/** 解析：意图 + 抽参 + 标的识别；输出 status 供 branch 判断 */
export const dotChatParseHandler: NodeHandler = async (_node, ctx): Promise<NodeExecutionResult> => {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const text = String(input.text ?? input.question ?? '').trim();
  const draft = input.draft ?? null;
  let records = Array.isArray(input.records) ? input.records : [];

  // 追问补全：把已有草稿作为合并基准（与前端原逻辑一致）
  const result = await doTChatService.parseDraft(ctx.userId, { text, draft, records } as any);
  if (!Array.isArray(records) || records.length === 0) {
    records = result.records ?? (result.draft ? [result.draft] : []);
  }
  const status = !result.matched ? 'not_matched' : (result.missing ? 'need_more' : 'ready');

  return {
    output: {
      status,
      matched: result.matched,
      draft: result.draft,
      records: result.records,
      declaredCount: result.declaredCount,
      limit: result.limit,
      missing: result.missing,
      candidates: result.candidates,
      text,
    },
  };
};

/** 预览：与落库同一算价内核，只算不写 */
export const dotChatPreviewHandler: NodeHandler = async (_node, ctx): Promise<NodeExecutionResult> => {
  const prev = upstream(ctx) as Record<string, any>;
  const status = String(prev?.status ?? '');
  if (status === 'need_more' || status === 'not_matched') {
    // 分支未拦住的兜底：原样返回，让下游继续追问/结束，不额外报错
    return { output: prev };
  }

  const records = Array.isArray(prev?.records) ? prev.records : [];
  const draft = prev?.draft ?? null;
  const preview = records.length > 1
    ? await doTChatService.previewDraft(ctx.userId, { records })
    : await doTChatService.previewDraft(ctx.userId, draft);

  return {
    output: {
      ...prev,
      status: 'ready',
      draft,
      records,
      preview: records.length > 1 ? null : preview,
      batchPreview: records.length > 1 ? preview : null,
    },
  };
};
