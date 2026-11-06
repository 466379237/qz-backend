import { and, desc, eq, isNull, like, or, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiPromptAssetVersions, aiPromptAssets } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { ENGINE_ERRORS, WorkflowError } from '../modules/ai-workflow/types.js';
import type { PromptAssetUsage } from '../modules/ai-workflow/types.js';
import { aiWorkflowAuditService } from './aiWorkflowAudit.service.js';

/**
 * 提示词资产库（C-F prompt）
 *
 * 版本模型：
 *   资产（asset_key 唯一）1 → N 版本；版本内容一经写入不可修改，改内容只能新增版本；
 *   current_version_id 指向当前生效版本；启停只改资产 status，不删版本。
 *
 * 运行时契约：
 *   - 只按 asset_key（+ 可选 versionId）取内容，解析后必须把 versionId/versionNo 回传给引擎落 trace；
 *   - 变量缺失直接抛 PROMPT_VAR_MISSING，绝不静默拼空串。
 */

export const PROMPT_ASSET_STATUSES = ['ACTIVE', 'DISABLED'] as const;
export type PromptAssetStatus = (typeof PROMPT_ASSET_STATUSES)[number];

/** {{var}} 占位符（支持点路径，如 {{stock.code}}） */
const TEMPLATE_VAR_PATTERN = /\{\{\s*([A-Za-z0-9_.-]{1,64})\s*\}\}/g;

export interface PromptAssetListQuery {
  page?: number;
  pageSize?: number;
  keyword?: string;
  status?: string;
}

export interface PromptAssetVersionInfo {
  id: number;
  uuid: string;
  versionNo: number;
  variables: string[];
  remark: string | null;
  createdBy: number;
  createdAt: Date;
}

export interface PromptAssetSummary {
  id: number;
  uuid: string;
  assetKey: string;
  assetName: string;
  description: string | null;
  status: string;
  currentVersionId: number | null;
  currentVersionNo: number | null;
  variables: string[];
  createdBy: number;
  updatedBy: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface PromptAssetDetail extends PromptAssetSummary {
  /** 指定版本（未指定则为当前版本）的正文 */
  content: string | null;
  /** 该版本正文里实际出现的变量名 */
  templateVariables: string[];
  versions: PromptAssetVersionInfo[];
}

export interface CreatePromptAssetInput {
  assetKey: string;
  assetName: string;
  description?: string | null;
  content: string;
  variables?: string[];
  status?: PromptAssetStatus;
}

export interface CreatePromptVersionInput {
  content: string;
  variables?: string[];
  remark?: string | null;
  /** 是否把新版本设为当前生效版本（默认 true，才符合「改内容即生效」直觉） */
  activate?: boolean;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => String(item)).filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

export function extractTemplateVariables(content: string): string[] {
  const found: string[] = [];
  TEMPLATE_VAR_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_VAR_PATTERN.exec(content)) !== null) {
    if (!found.includes(match[1])) found.push(match[1]);
  }
  return found;
}

/**
 * 保存期校验：正文里的占位变量必须在变量声明里，声明必须是非空字符串。
 * 这样可以提前暴露拼写问题，避免运行时才发现「变量缺失」。
 */
export function assertTemplateVariablesDeclared(content: string, variables: string[]): string[] {
  if (!content || !content.trim()) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '提示词内容不能为空');
  }
  const declared = new Set<string>();
  for (const item of variables) {
    const name = String(item ?? '').trim();
    if (!name) continue;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `变量名不合法: ${name}（只允许字母/数字/下划线/点/短横，长度 1..64）`);
    }
    declared.add(name);
  }
  const used = extractTemplateVariables(content);
  const missing = used.filter((name) => !declared.has(name));
  if (missing.length) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_INPUT,
      `提示词正文使用了未声明的变量: ${missing.join(', ')}（请补进 variables 声明）`,
    );
  }
  return used;
}

/** 从值域里按点路径取值 */
function readPath(source: any, path: string): any {
  const segments = path.split('.');
  let cursor = source;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined) return undefined;
    if (typeof cursor !== 'object') return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

/**
 * 渲染模板：变量按 resolvedInputs → vars → input 的顺序解析。
 * null / undefined / 空字符串都视为缺失并明确报错（不允许静默拼空串）。
 */
export function renderPromptTemplate(
  content: string,
  scopes: Array<Record<string, any> | undefined>,
  context: { assetKey: string; versionNo: number },
): { content: string; variableNames: string[] } {
  const used = extractTemplateVariables(content);
  const values = new Map<string, string>();
  const missing: string[] = [];

  for (const name of used) {
    let value: any;
    for (const scope of scopes) {
      if (!scope) continue;
      const candidate = readPath(scope, name);
      if (candidate !== undefined && candidate !== null && candidate !== '') {
        value = candidate;
        break;
      }
    }
    if (value === undefined || value === null || value === '') {
      missing.push(name);
      continue;
    }
    values.set(name, typeof value === 'string' ? value : JSON.stringify(value));
  }

  if (missing.length) {
    throw WorkflowError.from(
      ENGINE_ERRORS.PROMPT_VAR_MISSING,
      `提示词变量缺失: ${missing.join(', ')}（资产 ${context.assetKey} v${context.versionNo}）`,
    );
  }

  const rendered = content.replace(TEMPLATE_VAR_PATTERN, (_all, name: string) => values.get(name) ?? '');
  return { content: rendered, variableNames: used };
}

export const aiPromptAssetService = {
  async listAssets(query: PromptAssetListQuery): Promise<{ items: PromptAssetSummary[]; total: number; page: number; pageSize: number }> {
    const db = getDb();
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const conditions = [isNull(aiPromptAssets.deletedAt)];
    const keyword = String(query.keyword ?? '').trim();
    if (keyword) {
      const pattern = `%${keyword}%`;
      conditions.push(or(like(aiPromptAssets.assetKey, pattern), like(aiPromptAssets.assetName, pattern)) as any);
    }
    const status = String(query.status ?? '').trim();
    if (status) conditions.push(eq(aiPromptAssets.status, status));
    const where = and(...conditions);

    const rows = await db
      .select()
      .from(aiPromptAssets)
      .where(where)
      .orderBy(desc(aiPromptAssets.updatedAt), desc(aiPromptAssets.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [{ total }] = await db
      .select({ total: sql<number>`count(*)` })
      .from(aiPromptAssets)
      .where(where);

    return {
      items: rows.map((row) => this.toSummary(row)),
      total: Number(total),
      page,
      pageSize,
    };
  },

  /** 按 id 或 asset_key 取详情；versionId 指定要读哪一版正文（用于「第一次 run 仍指向 v1」取证） */
  async getAsset(idOrKey: string | number, versionId?: number): Promise<PromptAssetDetail | null> {
    const db = getDb();
    const asset = await this.lookupAsset(idOrKey);
    if (!asset) return null;
    const versions = await db
      .select()
      .from(aiPromptAssetVersions)
      .where(eq(aiPromptAssetVersions.promptAssetId, Number(asset.id)))
      .orderBy(desc(aiPromptAssetVersions.versionNo));

    const targetVersionId = versionId && Number(versionId) > 0 ? Number(versionId) : Number(asset.currentVersionId ?? 0);
    const target = versions.find((item) => Number(item.id) === targetVersionId) ?? versions[0];
    const content = target ? target.content : null;
    const variables = target ? parseStringArray(target.variablesJson) : parseStringArray(asset.variablesJson);

    return {
      ...this.toSummary(asset),
      content,
      templateVariables: content ? extractTemplateVariables(content) : [],
      versions: versions.map((item) => ({
        id: Number(item.id),
        uuid: item.uuid,
        versionNo: Number(item.versionNo),
        variables: parseStringArray(item.variablesJson),
        remark: item.remark,
        createdBy: Number(item.createdBy),
        createdAt: item.createdAt,
      })),
    };
  },

  /** 新建资产 + 版本 v1 */
  async createAsset(input: CreatePromptAssetInput, userId: number): Promise<PromptAssetDetail> {
    const db = getDb();
    const assetKey = String(input.assetKey ?? '').trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(assetKey)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, 'assetKey 只能包含字母/数字/下划线/点/短横，长度 1..64');
    }
    const assetName = String(input.assetName ?? '').trim();
    if (!assetName) throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, 'assetName 不能为空');
    if (assetName.length > 128) throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, 'assetName 不能超过 128 字');
    const status = String(input.status ?? 'ACTIVE').trim();
    if (!(PROMPT_ASSET_STATUSES as readonly string[]).includes(status)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `status 必须是 ${PROMPT_ASSET_STATUSES.join(' / ')}`);
    }
    const variables = (input.variables ?? []).map((item) => String(item).trim()).filter(Boolean);
    assertTemplateVariablesDeclared(input.content, variables);

    const existed = await this.lookupAsset(assetKey);
    if (existed) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `assetKey 已存在: ${assetKey}（改内容请新增版本）`);
    }

    const inserted = await db.insert(aiPromptAssets).values({
      uuid: generateUuid(),
      assetKey,
      assetName,
      description: input.description ? String(input.description).slice(0, 500) : null,
      status,
      createdBy: userId,
      updatedBy: userId,
    } as any).$returningId();
    const assetId = Number(inserted[0]?.id);

    const versionInserted = await db.insert(aiPromptAssetVersions).values({
      uuid: generateUuid(),
      promptAssetId: assetId,
      versionNo: 1,
      content: input.content,
      variablesJson: JSON.stringify(variables),
      remark: '初始版本',
      createdBy: userId,
    } as any).$returningId();
    const versionId = Number(versionInserted[0]?.id);

    await db.update(aiPromptAssets)
      .set({
        currentVersionId: versionId,
        currentVersionNo: 1,
        variablesJson: JSON.stringify(variables),
        updatedAt: new Date(),
      } as any)
      .where(eq(aiPromptAssets.id, assetId));

    logger.info(`[prompt-asset] created key=${assetKey} id=${assetId} v1=${versionId} by=${userId}`);
    const detail = await this.getAsset(assetId);
    // 提示词资产变更同样留痕：发布时无法回看「那一刻生效的是哪版提示词」就是审计盲区
    await aiWorkflowAuditService.record({
      targetType: 'PROMPT_ASSET',
      targetId: assetId,
      targetKey: assetKey,
      action: 'PROMPT_ASSET_CREATE',
      versionId,
      versionNo: 1,
      operatorId: userId,
      summary: `新建提示词资产 ${assetKey}（v1）`,
    });
    return detail as PromptAssetDetail;
  },

  /** 新增版本（不覆盖旧版本）；默认把新版本设为当前生效版本 */
  async createVersion(idOrKey: string | number, input: CreatePromptVersionInput, userId: number): Promise<PromptAssetDetail> {
    const db = getDb();
    const asset = await this.lookupAsset(idOrKey);
    if (!asset) throw WorkflowError.from(ENGINE_ERRORS.PROMPT_ASSET_NOT_FOUND, `提示词资产不存在: ${idOrKey}`);

    const variables = (input.variables ?? []).map((item) => String(item).trim()).filter(Boolean);
    assertTemplateVariablesDeclared(input.content, variables);

    const [maxRow] = await db
      .select({ maxNo: sql<number>`coalesce(max(${aiPromptAssetVersions.versionNo}), 0)` })
      .from(aiPromptAssetVersions)
      .where(eq(aiPromptAssetVersions.promptAssetId, Number(asset.id)));
    const nextNo = Number(maxRow?.maxNo ?? 0) + 1;

    const inserted = await db.insert(aiPromptAssetVersions).values({
      uuid: generateUuid(),
      promptAssetId: Number(asset.id),
      versionNo: nextNo,
      content: input.content,
      variablesJson: JSON.stringify(variables),
      remark: input.remark ? String(input.remark).slice(0, 255) : null,
      createdBy: userId,
    } as any).$returningId();
    const versionId = Number(inserted[0]?.id);

    const activate = input.activate !== false;
    await db.update(aiPromptAssets)
      .set({
        updatedBy: userId,
        updatedAt: new Date(),
        ...(activate ? { currentVersionId: versionId, currentVersionNo: nextNo, variablesJson: JSON.stringify(variables) } : {}),
      } as any)
      .where(eq(aiPromptAssets.id, Number(asset.id)));

    logger.info(`[prompt-asset] new version key=${asset.assetKey} v${nextNo}=${versionId} activate=${activate} by=${userId}`);
    const detail = await this.getAsset(asset.id);
    await aiWorkflowAuditService.record({
      targetType: 'PROMPT_ASSET',
      targetId: Number(asset.id),
      targetKey: String(asset.assetKey),
      action: 'PROMPT_VERSION_CREATE',
      versionId,
      versionNo: nextNo,
      fromVersionId: asset.currentVersionId == null ? null : Number(asset.currentVersionId),
      fromVersionNo: asset.currentVersionNo == null ? null : Number(asset.currentVersionNo),
      operatorId: userId,
      summary: `新增提示词版本 ${asset.assetKey} v${nextNo}（${activate ? '设为当前生效' : '仅存档不生效'}）`,
    });
    return detail as PromptAssetDetail;
  },

  /** 启停（只改资产 status；已跑过的 run 的版本记录不受影响） */
  async setStatus(idOrKey: string | number, status: string, userId: number): Promise<PromptAssetSummary> {
    const db = getDb();
    const asset = await this.lookupAsset(idOrKey);
    if (!asset) throw WorkflowError.from(ENGINE_ERRORS.PROMPT_ASSET_NOT_FOUND, `提示词资产不存在: ${idOrKey}`);
    const nextStatus = String(status ?? '').trim().toUpperCase();
    if (!(PROMPT_ASSET_STATUSES as readonly string[]).includes(nextStatus)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `status 必须是 ${PROMPT_ASSET_STATUSES.join(' / ')}`);
    }
    await db.update(aiPromptAssets)
      .set({ status: nextStatus, updatedBy: userId, updatedAt: new Date() } as any)
      .where(eq(aiPromptAssets.id, Number(asset.id)));
    logger.info(`[prompt-asset] status key=${asset.assetKey} -> ${nextStatus} by=${userId}`);
    const refreshed = await this.lookupAsset(asset.id);
    await aiWorkflowAuditService.record({
      targetType: 'PROMPT_ASSET',
      targetId: Number(asset.id),
      targetKey: String(asset.assetKey),
      action: 'PROMPT_STATUS',
      versionId: asset.currentVersionId == null ? null : Number(asset.currentVersionId),
      versionNo: asset.currentVersionNo == null ? null : Number(asset.currentVersionNo),
      operatorId: userId,
      summary: `提示词资产 ${asset.assetKey} 状态 ${asset.status} → ${nextStatus}`,
    });
    return this.toSummary(refreshed as any);
  },

  /**
   * 运行时解析：llm 节点按 key（可选钉版本）取内容并渲染。
   * 返回 usage 供引擎落 trace —— 这是「这次 run 用了哪版提示词」的事实来源。
   */
  async resolveForRun(params: {
    assetKey: string;
    versionId?: number | null;
    scopes: Array<Record<string, any> | undefined>;
  }): Promise<{ content: string; usage: PromptAssetUsage }> {
    const db = getDb();
    const asset = await this.lookupAsset(params.assetKey);
    if (!asset) {
      throw WorkflowError.from(ENGINE_ERRORS.PROMPT_ASSET_NOT_FOUND, `提示词资产不存在: ${params.assetKey}`);
    }
    if (String(asset.status) !== 'ACTIVE') {
      throw WorkflowError.from(ENGINE_ERRORS.PROMPT_ASSET_DISABLED, `提示词资产已停用: ${params.assetKey}`);
    }

    const pinned = params.versionId && Number(params.versionId) > 0 ? Number(params.versionId) : null;
    const targetVersionId = pinned ?? Number(asset.currentVersionId ?? 0);
    const [version] = await db
      .select()
      .from(aiPromptAssetVersions)
      .where(and(
        eq(aiPromptAssetVersions.promptAssetId, Number(asset.id)),
        eq(aiPromptAssetVersions.id, targetVersionId),
      ))
      .limit(1);
    if (!version) {
      throw WorkflowError.from(
        ENGINE_ERRORS.PROMPT_VERSION_NOT_FOUND,
        `提示词资产 ${params.assetKey} 的版本不存在: ${targetVersionId}`,
      );
    }

    const rendered = renderPromptTemplate(version.content, params.scopes, {
      assetKey: String(asset.assetKey),
      versionNo: Number(version.versionNo),
    });

    return {
      content: rendered.content,
      usage: {
        assetKey: String(asset.assetKey),
        assetId: Number(asset.id),
        versionId: Number(version.id),
        versionNo: Number(version.versionNo),
        target: 'input',
        variableNames: rendered.variableNames,
      },
    };
  },

  async lookupAsset(idOrKey: string | number): Promise<any | null> {
    const db = getDb();
    const text = String(idOrKey ?? '').trim();
    if (!text) return null;
    const numeric = Number(text);
    const rows = await db
      .select()
      .from(aiPromptAssets)
      .where(and(
        isNull(aiPromptAssets.deletedAt),
        Number.isInteger(numeric) && numeric > 0
          ? or(eq(aiPromptAssets.id, numeric), eq(aiPromptAssets.assetKey, text)) as any
          : eq(aiPromptAssets.assetKey, text),
      ))
      .limit(1);
    return rows[0] ?? null;
  },

  toSummary(row: any): PromptAssetSummary {
    return {
      id: Number(row.id),
      uuid: row.uuid,
      assetKey: row.assetKey,
      assetName: row.assetName,
      description: row.description ?? null,
      status: row.status,
      currentVersionId: row.currentVersionId ? Number(row.currentVersionId) : null,
      currentVersionNo: row.currentVersionNo ? Number(row.currentVersionNo) : null,
      variables: parseStringArray(row.variablesJson),
      createdBy: Number(row.createdBy),
      updatedBy: Number(row.updatedBy),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },
};
