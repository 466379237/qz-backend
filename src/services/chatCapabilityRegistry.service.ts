import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiWorkflows, aiWorkflowVersions } from '../db/schema.js';
import { aiToolService } from './aiTool.service.js';
import { sysConfigService } from './sysConfig.service.js';
import { logger } from '../utils/logger.js';
import type { WorkflowDefinition } from '../modules/ai-workflow/types.js';

/**
 * 聊天可调用能力注册表
 *
 * 口径（与方案一致）：
 *   1) 工作流：PUBLISHED + 有 currentVersionId + 未删除 + bizScene='CHAT'；排除 bizScene=SYSTEM 与排除清单；
 *      为什么只收 CHAT：业务链路（stock_eval_v1 / investment_event_v1 / review_* / hotspot_* 等）
 *      的入参由各自 service 组装（prompt / modeId / modelId）并自行传 expectedLlmCalls，
 *      聊天只带 question/text 调用时既满足不了入参契约，也会因静态预检按保守上界被拒；
 *      把它们放进候选只会变成「可路由、跑不了」。
 *      bizScene='CHAT' 就是「登记为可被聊天调用」的标记，新增聊天能力必须以该场景 seed。
 *   2) 工具：ai_enabled=1 + ACTIVE + READ + read_only=1（复用 aiToolService）；
 *   3) 安全闸：含 writeEffect 节点的工作流，必须存在 approval 节点，且所有写节点都能从某条 approval 可达；
 *      不满足的一律不进候选（宁可少用，也不让聊天绕过写确认）。
 */

export interface ChatWorkflowCapability {
  key: string;
  name: string;
  description: string;
  versionId: number;
  definition: WorkflowDefinition;
}

export interface ChatToolCapability {
  key: string;
  name: string;
  description: string;
  inputSchema: any;
}

export interface ChatCapabilityCatalog {
  workflows: ChatWorkflowCapability[];
  tools: ChatToolCapability[];
}

function splitKeys(raw: unknown): string[] {
  return String(raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 从 from 出发能到达的节点集合（含 from 自身） */
function reachableFrom(startKey: string, edges: Array<{ from: string; to: string }>): Set<string> {
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }
  const visited = new Set<string>([startKey]);
  const queue = [startKey];
  while (queue.length) {
    const current = queue.shift() as string;
    for (const next of adj.get(current) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}

/** 写安全校验：有写节点时，必须能从某个 approval 节点到达所有写节点 */
function isWriteSafe(definition: WorkflowDefinition): boolean {
  const nodes = definition.nodes ?? [];
  const edges = definition.edges ?? [];
  const writeNodes = nodes.filter((node) => node.writeEffect === true);
  if (!writeNodes.length) return true;
  const approvals = nodes.filter((node) => node.nodeType === 'approval');
  if (!approvals.length) return false;
  const reachable = new Set<string>();
  for (const approval of approvals) {
    for (const key of reachableFrom(approval.nodeKey, edges)) reachable.add(key);
  }
  return writeNodes.every((node) => reachable.has(node.nodeKey));
}

class ChatCapabilityRegistryService {
  /** 读取排除清单：chat_excluded_workflow_keys（逗号分隔） */
  private async excludedWorkflowKeys(): Promise<Set<string>> {
    const row: any = await sysConfigService.getByKey('chat_excluded_workflow_keys');
    const raw = row && !row.deletedAt ? row.configValue : '';
    return new Set(splitKeys(raw));
  }

  /** 汇总当前可被聊天调用的工作流与工具 */
  async list(): Promise<ChatCapabilityCatalog> {
    const db = getDb();
    const excluded = await this.excludedWorkflowKeys();

    const workflowRows = await db
      .select({
        workflowKey: aiWorkflows.workflowKey,
        workflowName: aiWorkflows.workflowName,
        description: aiWorkflows.description,
        bizScene: aiWorkflows.bizScene,
        currentVersionId: aiWorkflows.currentVersionId,
      })
      .from(aiWorkflows)
      .where(and(eq(aiWorkflows.status, 'PUBLISHED'), isNull(aiWorkflows.deletedAt)));

    const workflows: ChatWorkflowCapability[] = [];
    for (const row of workflowRows) {
      const versionId = row.currentVersionId == null ? null : Number(row.currentVersionId);
      if (!versionId) continue;
      if (String(row.bizScene ?? '') !== 'CHAT') continue;
      if (excluded.has(row.workflowKey)) continue;

      const [version] = await db
        .select({ definition: aiWorkflowVersions.definition })
        .from(aiWorkflowVersions)
        .where(eq(aiWorkflowVersions.id, versionId))
        .limit(1);
      if (!version) continue;
      const definition = version.definition as WorkflowDefinition;
      if (!definition || !Array.isArray(definition.nodes)) continue;
      if (!isWriteSafe(definition)) {
        logger.warn(`[chat-capability] 工作流 ${row.workflowKey} 含未受 approval 保护的写节点，已从聊天候选中排除`);
        continue;
      }

      workflows.push({
        key: row.workflowKey,
        name: row.workflowName,
        description: String(row.description ?? '').trim(),
        versionId,
        definition,
      });
    }

    const toolList = await aiToolService.getList({ pageSize: 200, aiEnabled: true, status: 'ACTIVE' });
    const tools: ChatToolCapability[] = (toolList.list ?? [])
      .filter((tool) => tool.riskLevel === 'READ' && tool.readOnly)
      .map((tool) => ({
        key: tool.toolKey,
        name: tool.toolName,
        description: String(tool.description ?? '').trim(),
        inputSchema: null,
      }));

    // 工具入参 schema 需要详情接口才有；这里一次性补齐，数量受 ai_enabled 限制，成本可控
    for (const tool of tools) {
      const detail = await aiToolService.getDetail(tool.key);
      tool.inputSchema = detail?.inputSchema ?? {};
    }

    return { workflows, tools };
  }
}

export const chatCapabilityRegistry = new ChatCapabilityRegistryService();
