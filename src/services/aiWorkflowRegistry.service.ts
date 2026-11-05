import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiWorkflows, aiWorkflowNodes, aiWorkflowVersions } from '../db/schema.js';

/**
 * AI 工作流注册表只读查询（拆解 T27/T28）
 *
 * 口径：
 *   1) 只读，不提供任何写方法（发布/启停/删除一律不在本服务）；
 *   2) 列表瘦投影：不含 definition / config 大字段，仅带版本号与节点数；
 *   3) 节点结构只在详情接口按单个 versionId 读取，避免列表阶段放大字段。
 */
export interface WorkflowListItem {
  id: number;
  workflowKey: string;
  workflowName: string;
  description: string | null;
  bizScene: string;
  status: string;
  enabled: boolean;
  currentVersionId: number | null;
  currentVersionNo: number | null;
  nodeCount: number;
  updatedAt: Date;
}

class AiWorkflowRegistryService {
  /** 工作流列表（瘦投影 + 当前版本号 + 节点数，两次批量查询避免 N+1） */
  async listWorkflows(): Promise<WorkflowListItem[]> {
    const db = getDb();
    const rows = await db
      .select({
        id: aiWorkflows.id,
        workflowKey: aiWorkflows.workflowKey,
        workflowName: aiWorkflows.workflowName,
        description: aiWorkflows.description,
        bizScene: aiWorkflows.bizScene,
        status: aiWorkflows.status,
        enabled: aiWorkflows.enabled,
        currentVersionId: aiWorkflows.currentVersionId,
        updatedAt: aiWorkflows.updatedAt,
      })
      .from(aiWorkflows)
      .where(isNull(aiWorkflows.deletedAt))
      .orderBy(desc(aiWorkflows.updatedAt), desc(aiWorkflows.id));

    const versionIds = rows
      .map((r) => (r.currentVersionId == null ? null : Number(r.currentVersionId)))
      .filter((v): v is number => v != null);
    if (!versionIds.length) {
      return rows.map((r) => ({ ...r, currentVersionNo: null, nodeCount: 0 }));
    }

    const versionRows = await db
      .select({ id: aiWorkflowVersions.id, versionNo: aiWorkflowVersions.versionNo })
      .from(aiWorkflowVersions)
      .where(inArray(aiWorkflowVersions.id, versionIds));
    const versionNoMap = new Map(versionRows.map((v) => [Number(v.id), Number(v.versionNo)]));

    const nodeCountRows = await db
      .select({ versionId: aiWorkflowNodes.versionId, count: sql<number>`count(*)` })
      .from(aiWorkflowNodes)
      .where(inArray(aiWorkflowNodes.versionId, versionIds))
      .groupBy(aiWorkflowNodes.versionId);
    const nodeCountMap = new Map(nodeCountRows.map((r) => [Number(r.versionId), Number(r.count)]));

    return rows.map((r) => {
      const vid = r.currentVersionId == null ? null : Number(r.currentVersionId);
      return {
        ...r,
        currentVersionNo: vid == null ? null : (versionNoMap.get(vid) ?? null),
        nodeCount: vid == null ? 0 : (nodeCountMap.get(vid) ?? 0),
      };
    });
  }

  /**
   * 工作流详情：版本清单 + 指定版本（默认当前生效版本）的节点与边。
   * idOrKey 支持数字 id 或稳定业务键（如 stock_eval_v1）。
   */
  async getWorkflowDetail(idOrKey: string, versionId?: number) {
    const db = getDb();
    const key = String(idOrKey ?? '').trim();
    if (!key) return null;
    const asId = Number(key);
    const where = Number.isFinite(asId) && asId > 0
      ? and(eq(aiWorkflows.id, asId), isNull(aiWorkflows.deletedAt))
      : and(eq(aiWorkflows.workflowKey, key), isNull(aiWorkflows.deletedAt));
    const [workflow] = await db.select().from(aiWorkflows).where(where).limit(1);
    if (!workflow) return null;

    const versions = await db
      .select({
        id: aiWorkflowVersions.id,
        versionNo: aiWorkflowVersions.versionNo,
        status: aiWorkflowVersions.status,
        definitionHash: aiWorkflowVersions.definitionHash,
        remark: aiWorkflowVersions.remark,
        publishedAt: aiWorkflowVersions.publishedAt,
        createdAt: aiWorkflowVersions.createdAt,
      })
      .from(aiWorkflowVersions)
      .where(and(eq(aiWorkflowVersions.workflowId, Number(workflow.id)), isNull(aiWorkflowVersions.deletedAt)))
      .orderBy(desc(aiWorkflowVersions.versionNo));

    // 选中版本：显式 versionId（须属于该工作流）→ 当前生效版本 → 最新版本
    let selected = versionId
      ? versions.find((v) => Number(v.id) === Number(versionId))
      : null;
    if (!selected && workflow.currentVersionId != null) {
      selected = versions.find((v) => Number(v.id) === Number(workflow.currentVersionId)) ?? null;
    }
    if (!selected && versions.length) selected = versions[0];

    let selectedVersion: Record<string, any> | null = null;
    let nodes: any[] = [];
    let edges: any[] = [];
    if (selected) {
      const [versionRow] = await db
        .select({ id: aiWorkflowVersions.id, versionNo: aiWorkflowVersions.versionNo, definition: aiWorkflowVersions.definition })
        .from(aiWorkflowVersions)
        .where(eq(aiWorkflowVersions.id, Number(selected.id)))
        .limit(1);
      const definition: any = versionRow?.definition ?? null;
      edges = Array.isArray(definition?.edges) ? definition.edges : [];

      // 节点表是执行事实源；历史版本可能未落节点表，回退 definition.nodes
      const nodeRows = await db
        .select({
          nodeKey: aiWorkflowNodes.nodeKey,
          nodeType: aiWorkflowNodes.nodeType,
          nodeName: aiWorkflowNodes.nodeName,
          handlerKey: aiWorkflowNodes.handlerKey,
          seq: aiWorkflowNodes.seq,
          timeoutMs: aiWorkflowNodes.timeoutMs,
          maxRetry: aiWorkflowNodes.maxRetry,
          nextNodeKey: aiWorkflowNodes.nextNodeKey,
          config: aiWorkflowNodes.config,
        })
        .from(aiWorkflowNodes)
        .where(eq(aiWorkflowNodes.versionId, Number(selected.id)))
        .orderBy(asc(aiWorkflowNodes.seq), asc(aiWorkflowNodes.id));
      nodes = nodeRows.length
        ? nodeRows
        : (Array.isArray(definition?.nodes) ? definition.nodes : []);
      selectedVersion = { id: Number(selected.id), versionNo: Number(selected.versionNo), status: selected.status };
    }

    return {
      workflow: {
        id: Number(workflow.id),
        workflowKey: workflow.workflowKey,
        workflowName: workflow.workflowName,
        description: workflow.description,
        bizScene: workflow.bizScene,
        status: workflow.status,
        enabled: workflow.enabled,
        currentVersionId: workflow.currentVersionId == null ? null : Number(workflow.currentVersionId),
        updatedAt: workflow.updatedAt,
      },
      versions,
      selectedVersion,
      nodes,
      edges,
    };
  }
}

export const aiWorkflowRegistryService = new AiWorkflowRegistryService();
