import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiTools, aiWorkflows, aiWorkflowNodes, aiWorkflowVersions } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import {
  assertDefinitionForSave,
  FORBIDDEN_NODE_CONFIG_KEYS,
  NODE_CONFIG_KEYS,
} from '../modules/ai-workflow/definition.js';
import { RULE_HANDLER_CONFIG_KEYS, RULE_HANDLERS } from '../modules/ai-workflow/handlers/rule.handlers.js';
import { ENGINE_ERRORS, WORKFLOW_NODE_TYPES, WorkflowError, type WorkflowDefinition } from '../modules/ai-workflow/types.js';

/**
 * AI 工作流编辑（E1：画布 + 草稿）
 *
 * 硬约束：
 *   1) 只写 DRAFT 版本：`ai_workflows.current_version_id` 一律不改，引擎读的是它，因此草稿天然不影响线上；
 *   2) 权威校验复用 definition.ts 的同一套口径（config 键白名单 + 单出边 + 可达成环 + 可达性），后端不接受绕过；
 *   3) 发布/回滚不在本服务（E2），本文件只提供「建工作流 + 存草稿 + 读草稿」与编辑器元数据；
 *   4) 工具节点只能填 tool_key + params：tool_key 必须来自 ai_tools 注册表且 read_only=1。
 */

/** 工作流业务键：小写字母开头，允许数字与下划线 */
const WORKFLOW_KEY_PATTERN = /^[a-z][a-z0-9_]{2,63}$/;

/** 新建工作流的默认骨架：start → end（保证首次进入画布就是合法图） */
const DEFAULT_SKELETON_DEFINITION: WorkflowDefinition = {
  nodes: [
    { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
    { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 2 },
  ],
  edges: [{ from: 'start', to: 'end' }],
};

export interface SaveDraftResult {
  workflowId: number;
  workflowKey: string;
  versionId: number;
  versionNo: number;
  status: 'DRAFT';
  action: 'created' | 'updated';
  nodeCount: number;
  edgeCount: number;
  definitionHash: string;
}

/** 递归按 key 排序，保证同样的图得到同样的 hash（判断「草稿是否有改动」用） */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function hashDefinition(definition: WorkflowDefinition): string {
  return createHash('sha256').update(stableStringify(definition)).digest('hex');
}

/** 统一节点行形态：只落库已知字段，避免前端多余字段被当成定义的一部分 */
function toNodeRow(node: any, seq: number, nextNodeKey: string | null) {
  const config = node.config && typeof node.config === 'object' && !Array.isArray(node.config) ? node.config : null;
  return {
    nodeKey: String(node.nodeKey),
    nodeType: String(node.nodeType),
    nodeName: String(node.nodeName ?? node.nodeKey),
    handlerKey: node.handlerKey == null || node.handlerKey === '' ? null : String(node.handlerKey),
    seq,
    config,
    timeoutMs: node.timeoutMs == null ? null : Number(node.timeoutMs),
    maxRetry: node.maxRetry == null ? null : Number(node.maxRetry),
    nextNodeKey,
  };
}

class AiWorkflowAuthoringService {
  /** 编辑器元数据：节点闭集 + config 键白名单（与引擎同一份常量）+ 可用工具 + 风险提示 */
  async getEditorMeta() {
    const db = getDb();
    const tools = await db
      .select({
        toolKey: aiTools.toolKey,
        toolName: aiTools.toolName,
        toolGroup: aiTools.toolGroup,
        aiEnabled: aiTools.aiEnabled,
        readOnly: aiTools.readOnly,
      })
      .from(aiTools)
      .where(eq(aiTools.status, 'ACTIVE'))
      .orderBy(asc(aiTools.toolKey));

    return {
      nodeTypes: [...WORKFLOW_NODE_TYPES],
      configKeys: NODE_CONFIG_KEYS,
      forbiddenConfigKeys: [...FORBIDDEN_NODE_CONFIG_KEYS],
      ruleHandlers: Object.keys(RULE_HANDLERS).map((key) => ({
        key,
        configKeys: [...(RULE_HANDLER_CONFIG_KEYS[key] ?? [])],
      })),
      toolKeys: tools,
      /** 引擎默认上限，前端提示用（实际值仍以 sys_configs 为准） */
      engineLimits: { maxSteps: 20, maxLlmCalls: 4, nodeTimeoutMs: 60000 },
    };
  }

  /** 新建工作流：仅建 DRAFT 版本（v1），不设 current_version_id，所以不会被引擎选中 */
  async createWorkflow(input: {
    workflowKey: string;
    workflowName: string;
    description?: string | null;
    bizScene?: string;
    definition?: unknown;
  }, userId: number) {
    const db = getDb();
    const workflowKey = String(input.workflowKey ?? '').trim();
    const workflowName = String(input.workflowName ?? '').trim();
    if (!WORKFLOW_KEY_PATTERN.test(workflowKey)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '工作流标识只能用小写字母/数字/下划线，且以字母开头（3~64 位）');
    }
    if (!workflowName) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '工作流名称不能为空');
    }

    const definition = assertDefinitionForSave(input.definition ?? DEFAULT_SKELETON_DEFINITION);
    await this.assertToolNodesRegistered(definition);
    const definitionHash = hashDefinition(definition);

    return db.transaction(async (tx) => {
      const [duplicated] = await tx
        .select({ id: aiWorkflows.id })
        .from(aiWorkflows)
        .where(eq(aiWorkflows.workflowKey, workflowKey))
        .limit(1);
      if (duplicated) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `工作流标识已存在: ${workflowKey}`);
      }

      const [inserted] = await tx
        .insert(aiWorkflows)
        .values({
          uuid: generateUuid(),
          workflowKey,
          workflowName,
          description: input.description ? String(input.description).slice(0, 500) : null,
          bizScene: String(input.bizScene ?? 'STOCK_EVAL'),
          status: 'DRAFT',
          enabled: false,
          currentVersionId: null,
          createdBy: userId,
          updatedBy: userId,
        })
        .$returningId();

      const workflowId = Number(inserted.id);
      const [versionRow] = await tx
        .insert(aiWorkflowVersions)
        .values({
          uuid: generateUuid(),
          workflowId,
          versionNo: 1,
          definition: definition as any,
          definitionHash,
          status: 'DRAFT',
          remark: 'E1 新建草稿',
        })
        .$returningId();

      await this.insertNodeRows(tx, Number(versionRow.id), definition);

      return {
        workflowId,
        workflowKey,
        versionId: Number(versionRow.id),
        versionNo: 1,
        status: 'DRAFT' as const,
        nodeCount: definition.nodes.length,
        edgeCount: definition.edges.length,
        definitionHash,
      };
    });
  }

  /**
   * 保存草稿：同一工作流只维护一个草稿版本（存在则覆盖，不存在则新开 versionNo+1）。
   * 绝不修改 ai_workflows.current_version_id —— 这是「草稿不影响线上」的唯一保证点。
   */
  async saveDraft(idOrKey: string, input: { definition: unknown; remark?: string | null }, userId: number): Promise<SaveDraftResult> {
    const db = getDb();
    const workflow = await this.resolveWorkflow(idOrKey);

    const definition = assertDefinitionForSave(input.definition);
    await this.assertToolNodesRegistered(definition);
    const definitionHash = hashDefinition(definition);

    return db.transaction(async (tx) => {
      const [draft] = await tx
        .select({ id: aiWorkflowVersions.id, versionNo: aiWorkflowVersions.versionNo })
        .from(aiWorkflowVersions)
        .where(and(
          eq(aiWorkflowVersions.workflowId, workflow.id),
          eq(aiWorkflowVersions.status, 'DRAFT'),
          isNull(aiWorkflowVersions.deletedAt),
        ))
        .orderBy(desc(aiWorkflowVersions.versionNo))
        .limit(1);

      let versionId: number;
      let versionNo: number;
      let action: 'created' | 'updated';

      if (draft) {
        versionId = Number(draft.id);
        versionNo = Number(draft.versionNo);
        action = 'updated';
        await tx
          .update(aiWorkflowVersions)
          .set({
            definition: definition as any,
            definitionHash,
            remark: input.remark ? String(input.remark).slice(0, 255) : null,
          })
          .where(eq(aiWorkflowVersions.id, versionId));
        // 节点表是草稿的摊平镜像：整版重写，避免残留已删除节点
        await tx.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, versionId));
      } else {
        const [maxRow] = await tx
          .select({ maxNo: sql<number>`coalesce(max(${aiWorkflowVersions.versionNo}), 0)` })
          .from(aiWorkflowVersions)
          .where(eq(aiWorkflowVersions.workflowId, workflow.id));
        versionNo = Number(maxRow?.maxNo ?? 0) + 1;
        const [inserted] = await tx
          .insert(aiWorkflowVersions)
          .values({
            uuid: generateUuid(),
            workflowId: workflow.id,
            versionNo,
            definition: definition as any,
            definitionHash,
            status: 'DRAFT',
            remark: input.remark ? String(input.remark).slice(0, 255) : null,
          })
          .$returningId();
        versionId = Number(inserted.id);
        action = 'created';
      }

      await this.insertNodeRows(tx, versionId, definition);

      // 只刷新工作流「更新时间/操作人」，current_version_id 保持原值（线上仍是上一个 PUBLISHED）
      await tx
        .update(aiWorkflows)
        .set({ updatedAt: new Date(), updatedBy: userId })
        .where(eq(aiWorkflows.id, workflow.id));

      return {
        workflowId: workflow.id,
        workflowKey: workflow.workflowKey,
        versionId,
        versionNo,
        status: 'DRAFT' as const,
        action,
        nodeCount: definition.nodes.length,
        edgeCount: definition.edges.length,
        definitionHash,
      };
    });
  }

  /** 草稿版本摘要（编辑器打开时优先加载它，没有草稿才回退当前生效版本） */
  async getDraft(idOrKey: string) {
    const workflow = await this.resolveWorkflow(idOrKey);
    const db = getDb();
    const [draft] = await db
      .select({
        id: aiWorkflowVersions.id,
        versionNo: aiWorkflowVersions.versionNo,
        status: aiWorkflowVersions.status,
        definition: aiWorkflowVersions.definition,
        definitionHash: aiWorkflowVersions.definitionHash,
        remark: aiWorkflowVersions.remark,
      })
      .from(aiWorkflowVersions)
      .where(and(
        eq(aiWorkflowVersions.workflowId, workflow.id),
        eq(aiWorkflowVersions.status, 'DRAFT'),
        isNull(aiWorkflowVersions.deletedAt),
      ))
      .orderBy(desc(aiWorkflowVersions.versionNo))
      .limit(1);
    if (!draft) return { workflow, draft: null };
    return {
      workflow,
      draft: {
        id: Number(draft.id),
        versionNo: Number(draft.versionNo),
        status: draft.status,
        definitionHash: draft.definitionHash,
        remark: draft.remark,
        definition: draft.definition,
      },
    };
  }

  /** id 或稳定业务键 → 工作流行（软删一律视为不存在） */
  async resolveWorkflow(idOrKey: string) {
    const db = getDb();
    const key = String(idOrKey ?? '').trim();
    if (!key) throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '工作流标识不能为空');
    const asId = Number(key);
    const where = Number.isFinite(asId) && asId > 0
      ? and(eq(aiWorkflows.id, asId), isNull(aiWorkflows.deletedAt))
      : and(eq(aiWorkflows.workflowKey, key), isNull(aiWorkflows.deletedAt));
    const [workflow] = await db.select().from(aiWorkflows).where(where).limit(1);
    if (!workflow) throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `工作流不存在: ${key}`);
    return {
      id: Number(workflow.id),
      workflowKey: workflow.workflowKey,
      status: workflow.status,
      currentVersionId: workflow.currentVersionId == null ? null : Number(workflow.currentVersionId),
    };
  }

  /**
   * tool 节点的 tool_key 必须是 ai_tools 里已登记、且 read_only=1 的工具。
   * 这样编辑期就挡住「随便写个外部 key」，不用等执行时才报 TOOL_NOT_ALLOWED。
   */
  private async assertToolNodesRegistered(definition: WorkflowDefinition) {
    const toolNodes = definition.nodes.filter((n) => n.nodeType === 'tool');
    if (!toolNodes.length) return;
    for (const node of toolNodes) {
      const toolKey = String(node.handlerKey ?? '').trim();
      if (!toolKey) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `tool 节点 ${node.nodeKey} 必须指定 tool_key`);
      }
    }
    const keys = [...new Set(toolNodes.map((n) => String(n.handlerKey).trim()))];
    const rows = await getDb()
      .select({ toolKey: aiTools.toolKey, readOnly: aiTools.readOnly, status: aiTools.status })
      .from(aiTools)
      .where(inArray(aiTools.toolKey, keys));
    const found = new Map(rows.map((r) => [r.toolKey, r]));
    for (const node of toolNodes) {
      const toolKey = String(node.handlerKey).trim();
      const row = found.get(toolKey);
      if (!row) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `tool 节点 ${node.nodeKey} 引用了未登记的工具: ${toolKey}`);
      }
      if (!row.readOnly) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `tool 节点 ${node.nodeKey} 引用了非只读工具: ${toolKey}（P0 只允许只读工具）`);
      }
    }
  }

  /** 节点行整版重写（只作用于草稿版本，PUBLISHED 版本的行永远不动） */
  private async insertNodeRows(tx: any, versionId: number, definition: WorkflowDefinition) {
    if (!definition.nodes.length) return;
    const nextMap = new Map<string, string>();
    for (const edge of definition.edges) nextMap.set(edge.from, edge.to);
    const rows = definition.nodes.map((node, idx) => ({
      uuid: generateUuid(),
      versionId,
      ...toNodeRow(node, Number(node.seq ?? idx + 1), nextMap.get(node.nodeKey) ?? null),
    }));
    await tx.insert(aiWorkflowNodes).values(rows);
  }

  /** 草稿摘要（注册表列表用：不读 definition，只读版本号） */
  async listDraftVersions(workflowIds: number[]) {
    if (!workflowIds.length) return new Map<number, { id: number; versionNo: number }>();
    const db = getDb();
    const rows = await db
      .select({
        workflowId: aiWorkflowVersions.workflowId,
        id: aiWorkflowVersions.id,
        versionNo: aiWorkflowVersions.versionNo,
      })
      .from(aiWorkflowVersions)
      .where(and(
        inArray(aiWorkflowVersions.workflowId, workflowIds),
        eq(aiWorkflowVersions.status, 'DRAFT'),
        isNull(aiWorkflowVersions.deletedAt),
      ))
      .orderBy(asc(aiWorkflowVersions.versionNo));
    const map = new Map<number, { id: number; versionNo: number }>();
    for (const row of rows) {
      map.set(Number(row.workflowId), { id: Number(row.id), versionNo: Number(row.versionNo) });
    }
    return map;
  }
}

export const aiWorkflowAuthoringService = new AiWorkflowAuthoringService();
