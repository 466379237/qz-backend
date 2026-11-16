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
  /** E1：未发布的草稿版本（有则前端显示「待发布」），不影响引擎执行 */
  draftVersionId: number | null;
  draftVersionNo: number | null;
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

    // 草稿版本单独查一次（不参与 nodeCount，避免把草稿节点算成线上规模）
    const draftRows = await db
      .select({
        workflowId: aiWorkflowVersions.workflowId,
        id: aiWorkflowVersions.id,
        versionNo: aiWorkflowVersions.versionNo,
      })
      .from(aiWorkflowVersions)
      .where(and(
        inArray(aiWorkflowVersions.workflowId, rows.map((r) => Number(r.id))),
        eq(aiWorkflowVersions.status, 'DRAFT'),
        isNull(aiWorkflowVersions.deletedAt),
      ))
      .orderBy(asc(aiWorkflowVersions.versionNo));
    const draftMap = new Map<number, { id: number; versionNo: number }>();
    for (const row of draftRows) {
      draftMap.set(Number(row.workflowId), { id: Number(row.id), versionNo: Number(row.versionNo) });
    }

    const draftFields = (id: number) => {
      const draft = draftMap.get(id);
      return {
        draftVersionId: draft?.id ?? null,
        draftVersionNo: draft?.versionNo ?? null,
      };
    };

    if (!versionIds.length) {
      return rows.map((r) => ({ ...r, currentVersionNo: null, nodeCount: 0, ...draftFields(Number(r.id)) }));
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
        ...draftFields(Number(r.id)),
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

    // E2 版本列表：状态 / 版本号 / 节点数 / 创建时间 / 是否当前版本 / 是否可回滚
    const versionIds = versions.map((v) => Number(v.id));
    const nodeCountRows = versionIds.length
      ? await db
        .select({ versionId: aiWorkflowNodes.versionId, count: sql<number>`count(*)` })
        .from(aiWorkflowNodes)
        .where(inArray(aiWorkflowNodes.versionId, versionIds))
        .groupBy(aiWorkflowNodes.versionId)
      : [];
    const nodeCountMap = new Map(nodeCountRows.map((r) => [Number(r.versionId), Number(r.count)]));
    // 早期版本可能没有节点表镜像，回退 definition.nodes 长度
    const defLenRows = versionIds.length
      ? await db
        .select({
          id: aiWorkflowVersions.id,
          len: sql<number>`coalesce(json_length(${aiWorkflowVersions.definition}, '$.nodes'), 0)`,
        })
        .from(aiWorkflowVersions)
        .where(inArray(aiWorkflowVersions.id, versionIds))
      : [];
    const defLenMap = new Map(defLenRows.map((r) => [Number(r.id), Number(r.len)]));

    const currentVersionId = workflow.currentVersionId == null ? null : Number(workflow.currentVersionId);
    const currentVersionNo = currentVersionId == null
      ? null
      : Number(versions.find((v) => Number(v.id) === currentVersionId)?.versionNo ?? 0) || null;
    const versionItems = versions.map((v) => {
      const id = Number(v.id);
      const fromNodeRows = nodeCountMap.get(id) ?? 0;
      return {
        ...v,
        nodeCount: fromNodeRows > 0 ? fromNodeRows : (defLenMap.get(id) ?? 0),
        isCurrent: currentVersionId === id,
        /** 可回滚 = 曾发布过（published_at 非空）且不是草稿；当前版本无需回滚 */
        rollbackable: v.publishedAt != null && v.status !== 'DRAFT',
      };
    });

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
    /** 链路级配额/图版本：编辑器「读出来再保存/试运行」必须原样带走，
     *  否则 limits 丢失会回落到全局默认（ai_workflow_max_llm_calls），与线上生效值不一致 */
    let limits: Record<string, any> | null = null;
    let schemaVersion: number | null = null;
    if (selected) {
      const [versionRow] = await db
        .select({ id: aiWorkflowVersions.id, versionNo: aiWorkflowVersions.versionNo, definition: aiWorkflowVersions.definition })
        .from(aiWorkflowVersions)
        .where(eq(aiWorkflowVersions.id, Number(selected.id)))
        .limit(1);
      const definition: any = versionRow?.definition ?? null;
      edges = Array.isArray(definition?.edges) ? definition.edges : [];
      limits = definition?.limits && typeof definition.limits === 'object' ? definition.limits : null;
      schemaVersion = Number.isFinite(Number(definition?.schemaVersion)) ? Number(definition.schemaVersion) : null;

      // 节点表是执行事实源；历史版本可能未落节点表，回退 definition.nodes
      // 画布坐标与 v2 契约字段（outputs/inputs/onError/...）只存在于 definition.nodes，节点表无对应列，
      // 因此按 nodeKey 从 definition 合并回投影，避免「读出来再保存」时丢掉 v2 字段。
      const defNodes: any[] = Array.isArray(definition?.nodes) ? definition.nodes : [];
      const defNodeMap = new Map<string, Record<string, any>>();
      for (const item of defNodes) {
        if (!item) continue;
        defNodeMap.set(String(item.nodeKey), item as Record<string, any>);
      }
      /** v2 节点字段：只在 definition 中显式存在时才合并（不凭空补默认值，已发布版本读回保持原样） */
      const NODE_V2_MERGE_KEYS = ['outputs', 'inputs', 'onError', 'maxAttempts', 'fallbackOutput', 'writeEffect', 'parentBatchKey', 'rewindTo', 'maxRewindAttempts'] as const;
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
        ? nodeRows.map((row) => {
            const defNode = defNodeMap.get(String(row.nodeKey));
            if (!defNode) return row;
            const merged: Record<string, any> = { ...row };
            const position = defNode.position;
            if (position) {
              const x = Number(position.x);
              const y = Number(position.y);
              if (Number.isFinite(x) && Number.isFinite(y)) merged.position = { x, y };
            }
            for (const key of NODE_V2_MERGE_KEYS) {
              if (defNode[key] !== undefined) merged[key] = defNode[key];
            }
            return merged;
          })
        : defNodes;
      selectedVersion = { id: Number(selected.id), versionNo: Number(selected.versionNo), status: selected.status };
    }

    // 草稿版本（versions 已按 versionNo 倒序，取第一条 DRAFT）；E1 编辑器据此判断能否继续编辑
    const draftVersion = versions.find((v) => v.status === 'DRAFT') ?? null;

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
        currentVersionNo,
        updatedAt: workflow.updatedAt,
      },
      draftVersion: draftVersion
        ? { id: Number(draftVersion.id), versionNo: Number(draftVersion.versionNo), status: draftVersion.status }
        : null,
      versions: versionItems,
      selectedVersion,
      schemaVersion,
      limits,
      nodes,
      edges,
    };
  }
}

export const aiWorkflowRegistryService = new AiWorkflowRegistryService();
