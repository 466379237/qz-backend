import { aiWorkflowApprovalService } from '../../../services/aiWorkflowApproval.service.js';
import { logger } from '../../../utils/logger.js';
import type { NodeContext, NodeExecutionResult, NodeHandler, WorkflowNodeDef } from '../types.js';

/**
 * 读取人工确认回填参数（approvalPayload）
 *
 * 场景：渠道商类写节点只从 node.config / node.inputs 取参数，不读 approval.decisionPayloadJson。
 * 工作流里需要在 approval 之后把「用户在确认表单上改过的参数」转成变量，再喂给写节点：
 *   approval → approvalPayload(outputs:["confirmation"]) → write(inputs:{params:"vars.confirmation.params"})
 *
 * 口径：
 *   1) 只读本 run 最新一条 approval 的 decision_payload_json，不接收节点 config；
 *   2) 没有回填载荷时返回空 params，由写节点的 schema 校验明确报错（不静默写默认值）；
 *   3) 解析失败按空对象处理并记 warn，避免把整条流程卡死。
 */
export const approvalPayloadHandler: NodeHandler = async (
  _node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> => {
  let payload: Record<string, any> = {};
  try {
    const approval = await aiWorkflowApprovalService.findLatestByRun(ctx.runId);
    const raw = approval?.decisionPayloadJson;
    if (raw) {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, any>;
      }
    }
  } catch (error: any) {
    logger.warn(`[ai-workflow] 读取确认回填参数失败 runId=${ctx.runId}: ${error?.message || error}`);
  }
  return { output: { params: payload } };
};
