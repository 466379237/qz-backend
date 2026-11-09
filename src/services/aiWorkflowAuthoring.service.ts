import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiModels, aiModes, aiTools, aiWorkflows, aiWorkflowNodes, aiWorkflowVersions } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { assertDefinitionForSave, FORBIDDEN_NODE_CONFIG_KEYS, NODE_CONFIG_KEYS } from '../modules/ai-workflow/definition.js';
import { hashDefinition } from '../modules/ai-workflow/hash.js';
import { aiWorkflowAuditService } from './aiWorkflowAudit.service.js';
import { RULE_HANDLER_CONFIG_KEYS, RULE_HANDLER_DESCRIPTIONS, RULE_HANDLERS } from '../modules/ai-workflow/handlers/rule.handlers.js';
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

export interface PublishResult {
  workflowId: number;
  workflowKey: string;
  /** 刚发布的版本（原 DRAFT） */
  publishedVersionId: number;
  publishedVersionNo: number;
  /** 被降级为 ARCHIVED 的上一个线上版本（首次发布为 null） */
  archivedVersionId: number | null;
  archivedVersionNo: number | null;
  currentVersionId: number;
  currentVersionNo: number;
  nodeCount: number;
  edgeCount: number;
  /** 发布不改变单流程开关：ai_workflows.enabled 原样返回 */
  enabled: boolean;
}

export interface RollbackResult {
  workflowId: number;
  workflowKey: string;
  /** 回滚前的线上版本 */
  fromVersionId: number | null;
  fromVersionNo: number | null;
  /** 回滚后的线上版本（只改指针，不复制版本） */
  currentVersionId: number;
  currentVersionNo: number;
  targetNodeCount: number;
  /** 回滚前后版本总数应完全相同（证明没有复制新版本） */
  versionCount: number;
  enabled: boolean;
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
    // 编辑器需要列出可选的智能体/大模型，避免用户手填 id 后「存得进、跑不动」
    const [tools, modes, models] = await Promise.all([
      db
        .select({
          toolKey: aiTools.toolKey,
          toolName: aiTools.toolName,
          toolGroup: aiTools.toolGroup,
          aiEnabled: aiTools.aiEnabled,
          readOnly: aiTools.readOnly,
        })
        .from(aiTools)
        .where(eq(aiTools.status, 'ACTIVE'))
        .orderBy(asc(aiTools.toolKey)),
      db
        .select({
          id: aiModes.id,
          modeName: aiModes.modeName,
          enabled: aiModes.enabled,
          runMode: aiModes.runMode,
        })
        .from(aiModes)
        .where(isNull(aiModes.deletedAt))
        .orderBy(asc(aiModes.id)),
      db
        .select({
          id: aiModels.id,
          modelName: aiModels.modelName,
          model: aiModels.model,
          enabled: aiModels.enabled,
          isDefault: aiModels.isDefault,
        })
        .from(aiModels)
        .where(isNull(aiModels.deletedAt))
        .orderBy(desc(aiModels.isDefault), asc(aiModels.id)),
    ]);

    const selectableWorkflows = await db
      .select({
        workflowKey: aiWorkflows.workflowKey,
        workflowName: aiWorkflows.workflowName,
        description: aiWorkflows.description,
        bizScene: aiWorkflows.bizScene,
      })
      .from(aiWorkflows)
      .where(and(
        eq(aiWorkflows.status, 'PUBLISHED'),
        isNull(aiWorkflows.deletedAt),
        sql`${aiWorkflows.currentVersionId} is not null`,
      ))
      .orderBy(asc(aiWorkflows.workflowKey));

    return {
      nodeTypes: [...WORKFLOW_NODE_TYPES],
      configKeys: NODE_CONFIG_KEYS,
      forbiddenConfigKeys: [...FORBIDDEN_NODE_CONFIG_KEYS],
      ruleHandlers: Object.keys(RULE_HANDLERS).map((key) => ({
        key,
        configKeys: [...(RULE_HANDLER_CONFIG_KEYS[key] ?? [])],
        description: RULE_HANDLER_DESCRIPTIONS[key] ?? '',
      })),
      toolKeys: tools,
      /** llm 节点下拉可选的智能体（ai_modes） */
      aiModes: modes,
      /** llm 节点下拉可选的大模型（ai_models） */
      aiModels: models,
      /** workflow 节点下拉可选的子工作流（仅已发布且有当前版本） */
      workflowKeys: selectableWorkflows,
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
    await this.assertLlmNodeReferences(definition);
    const definitionHash = hashDefinition(definition);

    const created = await db.transaction(async (tx) => {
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

    // 事务提交后再写审计：审计失败不影响已落库的工作流（record 内部吞异常并记 error 日志）
    await aiWorkflowAuditService.record({
      targetType: 'WORKFLOW',
      targetId: created.workflowId,
      targetKey: created.workflowKey,
      action: 'CREATE_WORKFLOW',
      versionId: created.versionId,
      versionNo: created.versionNo,
      definitionHash: created.definitionHash,
      operatorId: userId,
      summary: `新建工作流 ${created.workflowKey}（节点 ${created.nodeCount} / 边 ${created.edgeCount}）`,
    });
    return created;
  }

  /**
   * 保存草稿：同一工作流只维护一个草稿版本（存在则覆盖，不存在则新开 versionNo+1）。
   * 绝不修改 ai_workflows.current_version_id —— 这是「草稿不影响线上」的唯一保证点。
   *
   * E2 不可变性：允许客户端显式传 versionId，但只要该版本不是 DRAFT（PUBLISHED / ARCHIVED），
   * 一律拒绝。读取路径与事务内都重查状态，不依赖「客户端不会传」。
   */
  async saveDraft(
    idOrKey: string,
    input: { definition: unknown; remark?: string | null; versionId?: number | null },
    userId: number,
  ): Promise<SaveDraftResult> {
    const db = getDb();
    const workflow = await this.resolveWorkflow(idOrKey);

    const definition = assertDefinitionForSave(input.definition);
    await this.assertToolNodesRegistered(definition);
    await this.assertLlmNodeReferences(definition);
    const definitionHash = hashDefinition(definition);

    const saved = await db.transaction(async (tx) => {
      let draft: { id: number; versionNo: number; status: string } | undefined;

      if (input.versionId != null) {
        // 显式指定版本时只允许 DRAFT：已发布版本的定义不可再写
        const [row] = await tx
          .select({
            id: aiWorkflowVersions.id,
            versionNo: aiWorkflowVersions.versionNo,
            status: aiWorkflowVersions.status,
          })
          .from(aiWorkflowVersions)
          .where(and(
            eq(aiWorkflowVersions.id, Number(input.versionId)),
            eq(aiWorkflowVersions.workflowId, workflow.id),
            isNull(aiWorkflowVersions.deletedAt),
          ))
          .limit(1);
        if (!row) {
          throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `版本不存在于工作流 ${workflow.workflowKey}: versionId=${input.versionId}`);
        }
        if (row.status !== 'DRAFT') {
          throw WorkflowError.from(
            ENGINE_ERRORS.VERSION_IMMUTABLE,
            `版本 v${row.versionNo} 状态为 ${row.status}，已发布版本不可修改（草稿保存只允许写 DRAFT）`,
          );
        }
        draft = row;
      } else {
        const [row] = await tx
          .select({
            id: aiWorkflowVersions.id,
            versionNo: aiWorkflowVersions.versionNo,
            status: aiWorkflowVersions.status,
          })
          .from(aiWorkflowVersions)
          .where(and(
            eq(aiWorkflowVersions.workflowId, workflow.id),
            eq(aiWorkflowVersions.status, 'DRAFT'),
            isNull(aiWorkflowVersions.deletedAt),
          ))
          .orderBy(desc(aiWorkflowVersions.versionNo))
          .limit(1);
        draft = row;
      }

      let versionId: number;
      let versionNo: number;
      let action: 'created' | 'updated';

      if (draft) {
        // 事务内二次确认状态：并发发布后这里会拿到 PUBLISHED，直接拒绝
        const [recheck] = await tx
          .select({ status: aiWorkflowVersions.status })
          .from(aiWorkflowVersions)
          .where(eq(aiWorkflowVersions.id, draft.id))
          .limit(1);
        if (!recheck || recheck.status !== 'DRAFT') {
          throw WorkflowError.from(
            ENGINE_ERRORS.VERSION_IMMUTABLE,
            `版本 v${draft.versionNo} 状态为 ${recheck?.status ?? '已删除'}，已发布版本不可修改（草稿保存只允许写 DRAFT）`,
          );
        }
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
          .where(and(eq(aiWorkflowVersions.id, versionId), eq(aiWorkflowVersions.status, 'DRAFT')));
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

    await aiWorkflowAuditService.record({
      targetType: 'WORKFLOW',
      targetId: saved.workflowId,
      targetKey: saved.workflowKey,
      action: 'SAVE_DRAFT',
      versionId: saved.versionId,
      versionNo: saved.versionNo,
      definitionHash: saved.definitionHash,
      operatorId: userId,
      summary: `${saved.action === 'created' ? '新建草稿版本' : '更新草稿版本'} v${saved.versionNo}`
        + `（节点 ${saved.nodeCount} / 边 ${saved.edgeCount}，未上线）`,
    });
    return saved;
  }

  /**
   * 发布（E2）：把当前 DRAFT 版本转为 PUBLISHED，并把 current_version_id 指向它。
   *
   * 语义：
   *   1) 发布前重新跑权威校验（normalize + 图结构 + tool_key 注册），不信前端校验；
   *   2) 上一个 PUBLISHED 版本降级为 ARCHIVED（历史版本），同一工作流最多一个 PUBLISHED；
   *   3) 版本状态切换 + current_version_id 更新 + ai_workflows.status 全部在同一事务里；
   *   4) 不改 ai_workflows.enabled —— 发布 ≠ 打开灰度；
   *   5) 没有草稿直接报 NO_DRAFT_TO_PUBLISH，不静默复用旧版本。
   */
  async publishWorkflow(idOrKey: string, userId: number): Promise<PublishResult> {
    const db = getDb();
    const workflow = await this.resolveWorkflow(idOrKey);

    const [draftRow] = await db
      .select()
      .from(aiWorkflowVersions)
      .where(and(
        eq(aiWorkflowVersions.workflowId, workflow.id),
        eq(aiWorkflowVersions.status, 'DRAFT'),
        isNull(aiWorkflowVersions.deletedAt),
      ))
      .orderBy(desc(aiWorkflowVersions.versionNo))
      .limit(1);
    if (!draftRow) {
      throw WorkflowError.from(
        ENGINE_ERRORS.NO_DRAFT_TO_PUBLISH,
        `工作流 ${workflow.workflowKey} 没有待发布的草稿：请先保存草稿再发布（发布不会复用已上线的旧版本）`,
      );
    }

    // 权威校验：以库里的 definition 为准，前端校验结果不作数
    const definition = assertDefinitionForSave(draftRow.definition);
    await this.assertToolNodesRegistered(definition);
    await this.assertLlmNodeReferences(definition);

    const draftVersionId = Number(draftRow.id);
    const draftVersionNo = Number(draftRow.versionNo);

    const published = await db.transaction(async (tx) => {
      // 事务内重查：并发删除/发布后不允许半发布
      const [inside] = await tx
        .select({ id: aiWorkflowVersions.id, versionNo: aiWorkflowVersions.versionNo, status: aiWorkflowVersions.status })
        .from(aiWorkflowVersions)
        .where(and(eq(aiWorkflowVersions.id, draftVersionId), isNull(aiWorkflowVersions.deletedAt)))
        .limit(1);
      if (!inside || inside.status !== 'DRAFT') {
        throw WorkflowError.from(
          ENGINE_ERRORS.NO_DRAFT_TO_PUBLISH,
          `草稿 v${draftVersionNo} 已不是 DRAFT 状态（实际 ${inside?.status ?? '不存在'}），发布中止`,
        );
      }

      const [wfRow] = await tx
        .select({ currentVersionId: aiWorkflows.currentVersionId, enabled: aiWorkflows.enabled })
        .from(aiWorkflows)
        .where(eq(aiWorkflows.id, workflow.id))
        .limit(1);

      // 上一个线上版本 → ARCHIVED（历史版本，仍保留原 definition 与 published_at）
      let archivedVersionId: number | null = null;
      let archivedVersionNo: number | null = null;
      if (wfRow?.currentVersionId != null) {
        const [prev] = await tx
          .select({ id: aiWorkflowVersions.id, versionNo: aiWorkflowVersions.versionNo, status: aiWorkflowVersions.status })
          .from(aiWorkflowVersions)
          .where(eq(aiWorkflowVersions.id, Number(wfRow.currentVersionId)))
          .limit(1);
        if (prev && prev.status === 'PUBLISHED') {
          await tx
            .update(aiWorkflowVersions)
            .set({ status: 'ARCHIVED' })
            .where(eq(aiWorkflowVersions.id, Number(prev.id)));
          archivedVersionId = Number(prev.id);
          archivedVersionNo = Number(prev.versionNo);
        }
      }

      // 兜底：任何其他 PUBLISHED（数据漂移时）一并降级，保证「最多一个 PUBLISHED」
      await tx
        .update(aiWorkflowVersions)
        .set({ status: 'ARCHIVED' })
        .where(and(
          eq(aiWorkflowVersions.workflowId, workflow.id),
          eq(aiWorkflowVersions.status, 'PUBLISHED'),
        ));

      const now = new Date();
      await tx
        .update(aiWorkflowVersions)
        .set({
          status: 'PUBLISHED',
          publishedAt: now,
          publishedBy: userId,
        })
        .where(and(eq(aiWorkflowVersions.id, draftVersionId), eq(aiWorkflowVersions.status, 'DRAFT')));

      await tx
        .update(aiWorkflows)
        .set({
          currentVersionId: draftVersionId,
          status: 'PUBLISHED',
          updatedAt: now,
          updatedBy: userId,
        })
        .where(eq(aiWorkflows.id, workflow.id));

      return {
        workflowId: workflow.id,
        workflowKey: workflow.workflowKey,
        publishedVersionId: draftVersionId,
        publishedVersionNo: draftVersionNo,
        archivedVersionId,
        archivedVersionNo,
        currentVersionId: draftVersionId,
        currentVersionNo: draftVersionNo,
        nodeCount: definition.nodes.length,
        edgeCount: definition.edges.length,
        enabled: Boolean(wfRow?.enabled),
      };
    });

    await aiWorkflowAuditService.record({
      targetType: 'WORKFLOW',
      targetId: published.workflowId,
      targetKey: published.workflowKey,
      action: 'PUBLISH',
      versionId: published.publishedVersionId,
      versionNo: published.publishedVersionNo,
      fromVersionId: published.archivedVersionId,
      fromVersionNo: published.archivedVersionNo,
      operatorId: userId,
      summary: `发布 v${published.publishedVersionNo}`
        + (published.archivedVersionNo != null ? `（替换 v${published.archivedVersionNo}）` : '（首次发布）'),
    });
    return published;
  }

  /**
   * 回滚（E2）：只把 current_version_id 指回目标版本，不复制版本、不改定义。
   *
   * 语义：
   *   1) 目标版本必须「曾发布过」（published_at 非空，状态 PUBLISHED/ARCHIVED），DRAFT 不能回滚；
   *   2) 当前 PUBLISHED 一并降级为 ARCHIVED，保证同一时刻最多一个 PUBLISHED；
   *   3) 目标版本的 published_at/published_by 保留首次发布信息（可审计），本次操作人记在 ai_workflows.updated_by；
   *   4) 不改 ai_workflows.enabled；不新增版本行。
   */
  async rollbackWorkflow(
    idOrKey: string,
    input: { versionId?: number | null; versionNo?: number | null },
    userId: number,
  ): Promise<RollbackResult> {
    const db = getDb();
    const workflow = await this.resolveWorkflow(idOrKey);

    const versionId = input.versionId == null ? null : Number(input.versionId);
    const versionNo = input.versionNo == null ? null : Number(input.versionNo);
    if ((versionId == null || !Number.isFinite(versionId)) && (versionNo == null || !Number.isFinite(versionNo))) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '缺少回滚目标：请传 versionId 或 versionNo');
    }

    const targetWhere = versionId != null && Number.isFinite(versionId) && versionId > 0
      ? and(eq(aiWorkflowVersions.workflowId, workflow.id), eq(aiWorkflowVersions.id, versionId), isNull(aiWorkflowVersions.deletedAt))
      : and(eq(aiWorkflowVersions.workflowId, workflow.id), eq(aiWorkflowVersions.versionNo, Number(versionNo)), isNull(aiWorkflowVersions.deletedAt));

    const [target] = await db
      .select({
        id: aiWorkflowVersions.id,
        versionNo: aiWorkflowVersions.versionNo,
        status: aiWorkflowVersions.status,
        publishedAt: aiWorkflowVersions.publishedAt,
      })
      .from(aiWorkflowVersions)
      .where(targetWhere)
      .limit(1);
    if (!target) {
      throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `回滚目标版本不存在于工作流 ${workflow.workflowKey}`);
    }
    if (target.status === 'DRAFT' || target.publishedAt == null) {
      throw WorkflowError.from(
        ENGINE_ERRORS.VERSION_NOT_ROLLBACKABLE,
        `版本 v${target.versionNo} 从未发布（状态 ${target.status}），不能回滚；回滚只能指向历史发布版本`,
      );
    }

    const targetId = Number(target.id);
    const targetVersionNo = Number(target.versionNo);

    const rolledBack = await db.transaction(async (tx) => {
      const [inside] = await tx
        .select({ status: aiWorkflowVersions.status, publishedAt: aiWorkflowVersions.publishedAt })
        .from(aiWorkflowVersions)
        .where(and(eq(aiWorkflowVersions.id, targetId), isNull(aiWorkflowVersions.deletedAt)))
        .limit(1);
      if (!inside || inside.status === 'DRAFT' || inside.publishedAt == null) {
        throw WorkflowError.from(
          ENGINE_ERRORS.VERSION_NOT_ROLLBACKABLE,
          `版本 v${targetVersionNo} 已不可回滚（实际状态 ${inside?.status ?? '不存在'}）`,
        );
      }

      const [wfRow] = await tx
        .select({ currentVersionId: aiWorkflows.currentVersionId, enabled: aiWorkflows.enabled })
        .from(aiWorkflows)
        .where(eq(aiWorkflows.id, workflow.id))
        .limit(1);
      const fromVersionId = wfRow?.currentVersionId == null ? null : Number(wfRow.currentVersionId);
      let fromVersionNo: number | null = null;
      if (fromVersionId != null) {
        const [fromRow] = await tx
          .select({ versionNo: aiWorkflowVersions.versionNo })
          .from(aiWorkflowVersions)
          .where(eq(aiWorkflowVersions.id, fromVersionId))
          .limit(1);
        fromVersionNo = fromRow ? Number(fromRow.versionNo) : null;
      }

      // 先降级所有 PUBLISHED（含当前版本），再把目标置为 PUBLISHED
      await tx
        .update(aiWorkflowVersions)
        .set({ status: 'ARCHIVED' })
        .where(and(
          eq(aiWorkflowVersions.workflowId, workflow.id),
          eq(aiWorkflowVersions.status, 'PUBLISHED'),
        ));
      await tx
        .update(aiWorkflowVersions)
        .set({ status: 'PUBLISHED' })
        .where(eq(aiWorkflowVersions.id, targetId));

      const now = new Date();
      await tx
        .update(aiWorkflows)
        .set({
          currentVersionId: targetId,
          status: 'PUBLISHED',
          updatedAt: now,
          updatedBy: userId,
        })
        .where(eq(aiWorkflows.id, workflow.id));

      const countRows = await tx
        .select({ c: sql<number>`count(*)` })
        .from(aiWorkflowVersions)
        .where(and(eq(aiWorkflowVersions.workflowId, workflow.id), isNull(aiWorkflowVersions.deletedAt)));
      const nodeRows = await tx
        .select({ c: sql<number>`count(*)` })
        .from(aiWorkflowNodes)
        .where(eq(aiWorkflowNodes.versionId, targetId));

      return {
        workflowId: workflow.id,
        workflowKey: workflow.workflowKey,
        fromVersionId,
        fromVersionNo,
        currentVersionId: targetId,
        currentVersionNo: targetVersionNo,
        targetNodeCount: Number(nodeRows[0]?.c ?? 0),
        versionCount: Number(countRows[0]?.c ?? 0),
        enabled: Boolean(wfRow?.enabled),
      };
    });

    await aiWorkflowAuditService.record({
      targetType: 'WORKFLOW',
      targetId: rolledBack.workflowId,
      targetKey: rolledBack.workflowKey,
      action: 'ROLLBACK',
      versionId: rolledBack.currentVersionId,
      versionNo: rolledBack.currentVersionNo,
      fromVersionId: rolledBack.fromVersionId,
      fromVersionNo: rolledBack.fromVersionNo,
      operatorId: userId,
      summary: `回滚线上版本 v${rolledBack.fromVersionNo ?? '-'} → v${rolledBack.currentVersionNo}（不复制版本）`,
    });
    return rolledBack;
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

  /**
   * 只校验不落库：草稿试运行 validate_only 复用与保存/发布完全相同的校验链
   * （类型规范化 + 配置白名单 + 图校验 + tool 登记），避免「能存不能跑」。
   */
  async validateDefinition(definition: unknown): Promise<WorkflowDefinition> {
    const normalized = assertDefinitionForSave(definition);
    await this.assertToolNodesRegistered(normalized);
    await this.assertLlmNodeReferences(normalized);
    return normalized;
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
      enabled: Boolean(workflow.enabled),
    };
  }

  /**
   * 取指定版本的定义 JSON。
   * 用途：编辑器只回传 nodes/edges 时，试运行用线上版本的 limits 兜底，
   * 避免整条链路的配额退回到全局默认值（与线上生效值不一致）。
   */
  async getVersionDefinition(versionId: number): Promise<any | null> {
    if (!Number.isFinite(versionId) || versionId <= 0) return null;
    const [row] = await getDb()
      .select({ definition: aiWorkflowVersions.definition })
      .from(aiWorkflowVersions)
      .where(eq(aiWorkflowVersions.id, versionId))
      .limit(1);
    return row?.definition ?? null;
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

  /**
   * llm 节点的静态引用校验：写死 modeId/modelId 时必须存在且启用。
   *
   * 为什么只校验静态引用：modeFromInput / modeFromItem 由 service 在运行时解析，
   * 定义期无法得知实际 id；不检查未指定模式的历史定义，避免「能跑的定义存不回去」。
   */
  private async assertLlmNodeReferences(definition: WorkflowDefinition) {
    const llmNodes = definition.nodes.filter((n) => n.nodeType === 'llm');
    if (!llmNodes.length) return;

    const modeIdOf = (node: (typeof llmNodes)[number]): number | null => {
      const value = Number((node.config as Record<string, any> | null | undefined)?.modeId);
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
    };
    const modelIdOf = (node: (typeof llmNodes)[number]): number | null => {
      const value = Number((node.config as Record<string, any> | null | undefined)?.modelId);
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
    };

    const modeIds = [...new Set(llmNodes.map(modeIdOf).filter((id): id is number => id != null))];
    const modelIds = [...new Set(llmNodes.map(modelIdOf).filter((id): id is number => id != null))];

    const [modeRows, modelRows] = await Promise.all([
      modeIds.length
        ? getDb()
            .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
            .from(aiModes)
            .where(and(inArray(aiModes.id, modeIds), isNull(aiModes.deletedAt)))
        : Promise.resolve([]),
      modelIds.length
        ? getDb()
            .select({ id: aiModels.id, modelName: aiModels.modelName, enabled: aiModels.enabled })
            .from(aiModels)
            .where(and(inArray(aiModels.id, modelIds), isNull(aiModels.deletedAt)))
        : Promise.resolve([]),
    ]);
    const modeMap = new Map(modeRows.map((row) => [Number(row.id), row]));
    const modelMap = new Map(modelRows.map((row) => [Number(row.id), row]));

    for (const node of llmNodes) {
      const config = (node.config ?? {}) as Record<string, any>;
      const modeId = modeIdOf(node);
      if (modeId != null) {
        const mode = modeMap.get(modeId);
        if (!mode) {
          throw WorkflowError.from(
            ENGINE_ERRORS.INVALID_DEFINITION,
            `llm 节点 ${node.nodeKey} 引用的智能体 #${modeId} 不存在或已删除`,
          );
        }
        if (!mode.enabled) {
          throw WorkflowError.from(
            ENGINE_ERRORS.INVALID_DEFINITION,
            `llm 节点 ${node.nodeKey} 引用的智能体「${mode.modeName}」已停用，请选择启用中的智能体`,
          );
        }
      }

      const modelId = modelIdOf(node);
      if (modelId != null) {
        const model = modelMap.get(modelId);
        if (!model) {
          throw WorkflowError.from(
            ENGINE_ERRORS.INVALID_DEFINITION,
            `llm 节点 ${node.nodeKey} 引用的大模型 #${modelId} 不存在或已删除`,
          );
        }
        if (!model.enabled) {
          throw WorkflowError.from(
            ENGINE_ERRORS.INVALID_DEFINITION,
            `llm 节点 ${node.nodeKey} 引用的大模型「${model.modelName}」已停用，请选择启用中的大模型`,
          );
        }
      }

      const directModel = config.directModel === true || String(config.directModel ?? '') === 'true';
      const hasDynamicModel = Boolean(
        String(config.modelFromInput ?? '').trim() || String(config.modelFromItem ?? '').trim(),
      );
      if (directModel && modelId == null && !hasDynamicModel) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          `llm 节点 ${node.nodeKey} 为直连模型，但缺少 modelId（或 modelFromInput/modelFromItem）`,
        );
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
