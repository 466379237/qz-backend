import { and, asc, count, eq, like, ne, or } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiTools } from '../db/schema.js';

/**
 * 只读工具注册表服务
 *
 * 设计口径（对应拆解 T06/T09）：
 *   1) 注册表是「接口清单」的唯一事实源，模型侧只认 tool_key，永远拿不到 url/method；
 *   2) 列表一律瘦投影，不 select capability_brief / input_schema，避免把 schema 大字段带进列表；
 *   3) 是否可调用由 ai_enabled 逐条放开，AI 侧只允许 risk_level=READ 且 read_only=1 的行。
 */

/** 列表瘦投影：只够前端展示，不含 schema 大字段 */
export interface AiToolListItem {
  toolKey: string;
  toolName: string;
  /** 描述来自 output_summary（列表不读 capability_brief） */
  description: string | null;
  toolGroup: string;
  riskLevel: string;
  status: string;
  aiEnabled: boolean;
  readOnly: boolean;
  auditVisible: boolean;
  ownerModule: string;
}

export interface AiToolDetail extends AiToolListItem {
  capabilityBrief: any;
  inputSchema: any;
  outputSummary: string | null;
}

/** AI 可调用工具（内部执行入口使用，含 schema 以便一次查询完成校验） */
export interface AllowedAiTool {
  toolKey: string;
  toolName: string;
  toolGroup: string;
  riskLevel: string;
  inputSchema: any;
}

export interface AiToolListParams {
  keyword?: string;
  toolGroup?: string;
  riskLevel?: string;
  status?: string;
  aiEnabled?: boolean;
  page?: number;
  pageSize?: number;
}

/** 写工具门禁结果 */
export interface ReadOnlyGateResult {
  ok: boolean;
  total: number;
  offending: Array<{ toolKey: string; riskLevel: string; readOnly: boolean; status: string }>;
}

/** 响应/日志里禁止出现的「路由语义」字段名（大小写不敏感） */
const ROUTE_FIELD_KEYS = new Set(['url', 'method', 'route_path', 'routepath', 'httpmethod', 'apiurl', 'endpoint']);

/**
 * 递归扫描对象/数组中是否出现 url/method 等路由字段
 * 用于注册表接口与工具返回体的测试断言，也用于写工具门禁之外的兜底自检。
 */
export function findRouteFields(value: unknown, path = '$'): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findRouteFields(item, `${path}[${index}]`));
  }
  if (value && typeof value === 'object') {
    const hits: string[] = [];
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (ROUTE_FIELD_KEYS.has(key.toLowerCase())) hits.push(`${path}.${key}`);
      hits.push(...findRouteFields(child, `${path}.${key}`));
    }
    return hits;
  }
  return [];
}

/**
 * 递归剥离 url/method 等路由字段
 * 工具返回体必须对模型保持「只有业务数据、没有接口地址」的口径。
 */
export function stripRouteFields<T>(value: T, depth = 0): T {
  if (depth > 12 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripRouteFields(item, depth + 1)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (ROUTE_FIELD_KEYS.has(key.toLowerCase())) continue;
      out[key] = stripRouteFields(child, depth + 1);
    }
    return out as unknown as T;
  }
  return value;
}

class AiToolService {
  /** 列表：瘦投影 + 分页 */
  async getList(params: AiToolListParams) {
    const db = getDb();
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(params.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [];
    const keyword = String(params.keyword ?? '').trim();
    if (keyword) {
      conditions.push(or(like(aiTools.toolKey, `%${keyword}%`), like(aiTools.toolName, `%${keyword}%`))!);
    }
    if (params.toolGroup) conditions.push(eq(aiTools.toolGroup, String(params.toolGroup)));
    if (params.riskLevel) conditions.push(eq(aiTools.riskLevel, String(params.riskLevel)));
    if (params.status) conditions.push(eq(aiTools.status, String(params.status)));
    if (typeof params.aiEnabled === 'boolean') conditions.push(eq(aiTools.aiEnabled, params.aiEnabled));

    const where = conditions.length ? and(...conditions) : undefined;

    const totalRows = await db.select({ total: count() }).from(aiTools).where(where as any);
    const total = Number(totalRows[0]?.total) || 0;

    const list = await db
      .select({
        toolKey: aiTools.toolKey,
        toolName: aiTools.toolName,
        description: aiTools.outputSummary,
        toolGroup: aiTools.toolGroup,
        riskLevel: aiTools.riskLevel,
        status: aiTools.status,
        aiEnabled: aiTools.aiEnabled,
        readOnly: aiTools.readOnly,
        auditVisible: aiTools.auditVisible,
        ownerModule: aiTools.ownerModule,
      })
      .from(aiTools)
      .where(where as any)
      .orderBy(asc(aiTools.toolGroup), asc(aiTools.toolKey))
      .limit(pageSize)
      .offset(offset);

    return { list: list as AiToolListItem[], total, page, pageSize };
  }

  /** 单条详情（含 schema），不存在返回 null */
  async getDetail(toolKey: string): Promise<AiToolDetail | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(aiTools)
      .where(eq(aiTools.toolKey, String(toolKey ?? '').trim()))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      toolKey: row.toolKey,
      toolName: row.toolName,
      description: row.outputSummary,
      toolGroup: row.toolGroup,
      riskLevel: row.riskLevel,
      status: row.status,
      aiEnabled: row.aiEnabled,
      readOnly: row.readOnly,
      auditVisible: row.auditVisible,
      ownerModule: row.ownerModule,
      capabilityBrief: row.capabilityBrief,
      inputSchema: row.inputSchema,
      outputSummary: row.outputSummary,
    };
  }

  /**
   * AI 可调用工具集合
   * 硬条件：ai_enabled=1、status=ACTIVE、risk_level=READ、read_only=1。
   * 白名单闸口以本方法的返回值为唯一判据；不在集合内的工具一律 2001 拒绝。
   */
  async getAllowedTools(): Promise<AllowedAiTool[]> {
    const db = getDb();
    const rows = await db
      .select({
        toolKey: aiTools.toolKey,
        toolName: aiTools.toolName,
        toolGroup: aiTools.toolGroup,
        riskLevel: aiTools.riskLevel,
        inputSchema: aiTools.inputSchema,
      })
      .from(aiTools)
      .where(and(
        eq(aiTools.aiEnabled, true),
        eq(aiTools.status, 'ACTIVE'),
        eq(aiTools.riskLevel, 'READ'),
        eq(aiTools.readOnly, true),
      ))
      .orderBy(asc(aiTools.toolGroup), asc(aiTools.toolKey));
    return rows as AllowedAiTool[];
  }

  /**
   * 切换工具开放状态（仅超管路由调用）
   * 写工具（risk_level<>READ 或 read_only<>1）一律拒绝开启。
   */
  async toggleAiEnabled(toolKey: string): Promise<{ toolKey: string; aiEnabled: boolean } | null> {
    const db = getDb();
    const row = await this.getDetail(toolKey);
    if (!row) return null;
    if (row.riskLevel !== 'READ' || !row.readOnly) {
      throw new Error('WRITE 工具不允许开放给模型调用');
    }
    const next = !row.aiEnabled;
    await db
      .update(aiTools)
      .set({ aiEnabled: next, updatedAt: new Date() } as any)
      .where(eq(aiTools.toolKey, row.toolKey));
    return { toolKey: row.toolKey, aiEnabled: next };
  }

  /**
   * 写工具硬门禁：启动时自检
   * 只要库里出现 risk_level 非 READ 或 read_only<>1 的行，就拒绝注册工具并告警。
   */
  async inspectReadOnlyGate(): Promise<ReadOnlyGateResult> {
    const db = getDb();
    const totalRows = await db.select({ total: count() }).from(aiTools);
    const total = Number(totalRows[0]?.total) || 0;

    const offending = await db
      .select({
        toolKey: aiTools.toolKey,
        riskLevel: aiTools.riskLevel,
        readOnly: aiTools.readOnly,
        status: aiTools.status,
      })
      .from(aiTools)
      .where(or(ne(aiTools.riskLevel, 'READ'), eq(aiTools.readOnly, false)));

    return { ok: offending.length === 0, total, offending };
  }

  /**
   * CapabilityBrief：只含 key/name/summary/inputSchema
   * 这是模型唯一可见的工具说明，绝不允许 url/method/route_path 混入。
   */
  toCapabilityBrief(row: AiToolDetail) {
    const brief = (row.capabilityBrief && typeof row.capabilityBrief === 'object') ? row.capabilityBrief as any : {};
    const payload = {
      key: row.toolKey,
      name: row.toolName,
      summary: brief.summary ?? row.outputSummary ?? '',
      inputSchema: row.inputSchema ?? brief.inputSchema ?? {},
    };
    const routeFields = findRouteFields(payload);
    if (routeFields.length) {
      throw new Error(`CapabilityBrief 出现路由字段: ${routeFields.join(', ')}`);
    }
    return payload;
  }
}

export const aiToolService = new AiToolService();
