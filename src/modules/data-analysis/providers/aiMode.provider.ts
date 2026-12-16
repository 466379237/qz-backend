import { eq, and, isNull, like, desc, inArray, count, gte, sql } from 'drizzle-orm';
import axios from 'axios';
import { generateUuid } from '../../../utils/uuid.js';
import { getDb } from '../../../config/database.js';
import { aiModes, aiModeRuns, aiSkills, aiModeSkills } from '../../../db/schema.js';
import { logger } from '../../../utils/logger.js';
import { aiModelService } from './aiModel.provider.js';
import { hotspotSnapshotService } from '../../data-fetch/providers/hotspotSnapshot.provider.js';
import {
  LLM_CALL_TIMEOUT_CAP_MS,
  LLM_DEFAULT_MAX_OUTPUT_TOKENS,
  LLM_DEFAULT_TIMEOUT_MS,
  LLM_HTTP_MAX_RETRIES,
  LLM_RETRY_BASE_DELAY_MS,
  LLM_RETRY_MAX_DELAY_MS,
  LLM_SYNTH_MAX_TOKENS_FALLBACK,
} from '../../../constants/llmParams.js';
import { clampMaxOutputTokens, resolveLlmModelCapability } from '../../../utils/llmModelCapability.js';
import { startLlmCall } from '../../../services/llmCallLog.service.js';
import {
  AI_MODE_SINGLE_PASS_DEFAULT_MAX_TOKENS,
  parseSinglePassUserWhitelist,
  sysConfigService,
} from '../../../services/sysConfig.service.js';
import { assessRoleViewDiversity } from './roleViewDiversity.js';
import { MISSING_DATA_WORDING, normalizeRolePromptForMerge } from './agentPromptCompat.js';
import type { SaveAiModeDto, RunAiModeDto, AiModeRunResult } from '../../../types/index.js';

/** 多 Agent 执行方式：并行（原路径）/ 单请求四角色 / 强制两段式 */
type AiModeExecutionMode = 'parallel_roles' | 'single_pass_roles' | 'two_pass_roles';

/** 允许的 executionMode 取值（保存时校验，运行时不识别一律按并行） */
const AI_MODE_EXECUTION_MODES: AiModeExecutionMode[] = ['parallel_roles', 'single_pass_roles', 'two_pass_roles'];

/** 多 Agent 角色配置 */
interface AgentRoleConfig {
  key: string;
  name: string;
  systemPrompt: string;
  /** 该角色单独使用的大模型 id（可空=跟随运行所选模型） */
  modelId?: number;
}

/** agent_config 完整解析结果 */
interface AgentConfig {
  roles: AgentRoleConfig[];
  /** 汇总 Agent 单独使用的大模型 id（可空=跟随运行所选模型） */
  synthModelId?: number;
  /** true=汇总步保留完整输入（调试用）；默认 false 只发输入摘要 */
  keepInputInSynth: boolean;
  /** 执行方式（未配置=parallel_roles，行为与改造前一致） */
  executionMode: AiModeExecutionMode;
}

/** LLM 单次调用 token 用量（接口未返回时字段为 undefined） */
interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/**
 * 运行时统一注入的防占位约束（覆盖所有模式含未来新建，DB 提示词已含同标记时不重复注入）。
 * 背景：模式提示词的示例结构中字段值是含义说明（如「综合评估一两句（白话，先结论）」），
 * 部分模型会把占位说明原样复刻为结果透出到前端；此规则在 system 层严格禁止，
 * 配合运行后检测（collectPlaceholderIssues）+ 纠偏重做 + 净化兜底形成完整防线。
 * 注意：规则文本刻意不含「json」字样，避免 runSingle 的 expectsJson 探测被误触发。
 */
const ANTI_PLACEHOLDER_MARKER = '【最高优先级——禁止输出占位说明文字】';
const ANTI_PLACEHOLDER_RULE = `${ANTI_PLACEHOLDER_MARKER}
1. 本提示词示例结构中的中文字符串（如「综合评估一两句（白话，先结论）」「操作建议及理由（白话，仅参考）」「多头观点摘要（白话）」「建议1（白话）」等）仅是字段含义的示意说明，不是可用值；严禁把这类说明文字原样作为任何字段的值输出。
2. 所有叙述性字段（assessment、advice、reason、roleViews、view、summary、overallAnalysis、suggestions、sectorAnalysis、trendAnalysis、mainForceAnalysis 等）必须针对当前股票写出真实、具体的白话分析；数据缺失时统一写「${MISSING_DATA_WORDING}」（如「缺少成交量数据，无法判断」），禁止写「暂无法确认」「暂无权威数据」「XX」「<具体数据名>」等占位说明。
3. 本约束为严格禁止项：任何字段出现占位说明文字，系统检测到后将把该只股票整体作废并强制重新分析，不会接受局部修补。`;

/** 旧版防复刻标记（部分模式 DB 提示词已含），存在则不重复注入新规则 */
const LEGACY_ANTI_PLACEHOLDER_MARKERS = ['【最高优先级——防复刻示例】'];

/** 幂等注入防占位规则：空提示词或已含标记（新/旧）时原样返回 */
function withAntiPlaceholderRule(prompt: string): string {
  const p = (prompt || '').trim();
  if (!p || p.includes(ANTI_PLACEHOLDER_MARKER)) return p;
  if (LEGACY_ANTI_PLACEHOLDER_MARKERS.some((m) => p.includes(m))) return p;
  return `${ANTI_PLACEHOLDER_RULE}\n\n${p}`;
}

/**
 * 占位说明文字识别（P0 收敛后口径）：
 *   1) 短值且形如「XX（白话…）」——模型复刻了示例字段说明；
 *   2) 整值就是「暂无法确认 / 暂无权威数据 / XX / <具体数据名>」——缺数据口径被当成结论；
 *   3) 长度 ≤40 且含字面 XX / <具体数据名>——模板占位原样透出。
 * 真实分析不会只有一句字段说明；长度阈值避免误伤「缺少成交量数据，无法判断」这类合规表述。
 */
function isPlaceholderText(v: unknown): boolean {
  const s = String(v ?? '').trim();
  if (!s) return false;
  if (/^(暂无法确认|暂无权威数据|无法判断|XX|xx|<具体数据名>)$/.test(s)) return true;
  if (/（白话[^）]*）/.test(s) && s.length <= 40) return true;
  return s.length <= 40 && /XX|<具体数据名>|具体数据名/.test(s);
}

/** 占位命中项：字段定位 + 当前占位值（供纠偏指令引用） */
export interface PlaceholderIssue {
  target: string;
  value: string;
}

/** 叙述性字段清单（与前端 AiStockAssessmentPanel 展示块对应） */
const NARRATIVE_FIELDS = [
  'assessment',
  'advice',
  'reason',
  'summary',
  'sectorAnalysis',
  'trendAnalysis',
  'mainForceAnalysis',
] as const;

/** 扫描结果对象中的全部占位字段（stocks[] 叙述字段 + roleViews + 顶层 overallAnalysis/suggestions） */
export function collectPlaceholderIssues(parseResult: Record<string, any> | null): PlaceholderIssue[] {
  const issues: PlaceholderIssue[] = [];
  if (!parseResult) return issues;
  const stocks = Array.isArray(parseResult.stocks) ? parseResult.stocks : [];
  for (const s of stocks) {
    const label = `${String(s?.name || '').trim() || '未命名'}(${String(s?.code || '').trim() || '?'})`;
    for (const key of NARRATIVE_FIELDS) {
      if (isPlaceholderText(s?.[key])) issues.push({ target: `${label}.${key}`, value: String(s[key]).trim() });
    }
    const rv = s?.roleViews;
    if (rv && typeof rv === 'object') {
      for (const [k, v] of Object.entries(rv)) {
        if (isPlaceholderText(v)) issues.push({ target: `${label}.roleViews.${k}`, value: String(v).trim() });
      }
    }
  }
  if (isPlaceholderText(parseResult.overallAnalysis)) {
    issues.push({ target: 'overallAnalysis', value: String(parseResult.overallAnalysis).trim() });
  }
  if (Array.isArray(parseResult.suggestions)) {
    parseResult.suggestions.forEach((sg, i) => {
      if (isPlaceholderText(sg)) issues.push({ target: `suggestions[${i}]`, value: String(sg).trim() });
    });
  }
  return issues;
}

/** 纠偏重做指令（追加为 user 消息）：命中占位废话的股票整只重新分析，不接受局部修补 */
function buildPlaceholderCorrection(issues: PlaceholderIssue[]): string {
  // 按「股票」聚合命中项（顶层字段归入 __global__），对每只问题股票下达整股重做指令
  const byTarget = new Map<string, string[]>();
  for (const i of issues) {
    const dot = i.target.indexOf('.');
    const stockKey = dot === -1 ? '__global__' : i.target.slice(0, dot);
    if (!byTarget.has(stockKey)) byTarget.set(stockKey, []);
    byTarget.get(stockKey)!.push(`${i.target}：${i.value}`);
  }
  const lines: string[] = [];
  for (const [stock, fields] of byTarget) {
    if (stock === '__global__') {
      lines.push(`- 全局字段仍是占位说明文字：\n${fields.map((f) => `  · ${f}`).join('\n')}`);
    } else {
      lines.push(`- 股票「${stock}」的输出被发现含占位说明文字（整只作废）：\n${fields.map((f) => `  · ${f}`).join('\n')}`);
    }
  }
  return `【纠偏重做——整股重新分析】以下对象被发现输出了提示词示例的占位说明文字，而非真实分析：\n${lines.join('\n')}\n\n处理要求：\n1. 对涉及的每一只股票，忽略其上一次的全部输出，基于其行情数据从头重新分析并重新生成该股票的完整结果（所有字段），严禁只修补被点名的字段。\n2. 未涉及的股票与字段保持不变。\n3. 输出完整结果，必须覆盖全部股票，严禁再次出现任何占位说明文字。`
}

/** 净化兜底：重做后仍命中的占位字段置空（前端各块 v-if 自动隐藏，杜绝废话透出） */
export function sanitizePlaceholderFields(parseResult: Record<string, any> | null): number {
  if (!parseResult) return 0;
  let removed = 0;
  const stocks = Array.isArray(parseResult.stocks) ? parseResult.stocks : [];
  for (const s of stocks) {
    if (!s || typeof s !== 'object') continue;
    for (const key of NARRATIVE_FIELDS) {
      if (isPlaceholderText(s[key])) {
        s[key] = null;
        removed += 1;
      }
    }
    if (s.roleViews && typeof s.roleViews === 'object') {
      for (const [k, v] of Object.entries(s.roleViews)) {
        if (isPlaceholderText(v)) {
          delete s.roleViews[k];
          removed += 1;
        }
      }
    }
  }
  if (isPlaceholderText(parseResult.overallAnalysis)) {
    parseResult.overallAnalysis = null;
    removed += 1;
  }
  if (Array.isArray(parseResult.suggestions)) {
    const kept = parseResult.suggestions.filter((sg) => !isPlaceholderText(sg));
    removed += parseResult.suggestions.length - kept.length;
    parseResult.suggestions = kept;
  }
  return removed;
}

/** 单步 Agent 轨迹 */
interface AgentTrace {
  role: string;
  name: string;
  status: 'success' | 'error';
  durationMs: number;
  parseStatus: 'none' | 'success' | 'failed';
  parseResult: Record<string, any> | null;
  responseLog: string;
  errorMessage?: string | null;
  /** 该步 token 用量（接口未返回时为 undefined） */
  usage?: LlmUsage;
}

/** 汇总步必须保留的权威上下文块头（这些行不含股票代码，不能按代码行过滤） */
const SYNTH_DIGEST_KEEP_HEADERS =
  /^【(权威行情|权威筹码概览快照|权威技术指标快照|战法维度权威快照|指标维度说明|战法维度说明|大盘广度|今日板块涨幅榜|个股板块归属|上次复盘对照|关联事件)/;
/** 摘要上限（字符）：单股复盘提示词约 4K，留余量避免多股场景无限膨胀 */
const SYNTH_DIGEST_MAX_CHARS = 6000;

/**
 * 智能体服务 — 大模型 + Skills 调试台
 * 模式（ai_modes）：可复用的调试配置（名称/说明/系统提示词/绑定技能/启停）
 * 运行（ai_mode_runs）：每次调试调用 LLM 的完整记录（请求/返回/解析结果落库）
 * 技能绑定：ai_modes.skill_ids 存逗号分隔的技能 ID，列表返回时聚合技能名称
 * run_mode=multi_agent 时：多角色并行（2~8 个，并发上限 4）+ 汇总串行（真多 Agent）
 */
export class AiModeService {
  /**
   * 查询模式列表（未软删除），支持按名称关键词过滤
   * 传入 page + pageSize 时走服务端分页（返回 { list, total }，total 供分页器使用）
   * 不传则维持全量数组返回（兼容详情页 find-by-id 与设置页下拉）
   * 返回时聚合绑定技能详情（id/skillName/skillKey）
   */
  // 重载：传 page + pageSize 走分页（返回 { list, total }）；不传则维持全量数组（兼容详情页 find 与下拉）
  getList(params: {
    keyword?: string;
    page: number;
    pageSize: number;
  }): Promise<{ list: any[]; total: number }>;
  getList(params?: { keyword?: string; page?: number; pageSize?: number }): Promise<any[]>;
  async getList(params: { keyword?: string; page?: number; pageSize?: number } = {}): Promise<any> {
    const db = getDb();
    const conditions = [isNull(aiModes.deletedAt)];
    if (params.keyword) {
      conditions.push(like(aiModes.modeName, `%${params.keyword}%`) as any);
    }
    const where = and(...conditions);
    // 分页查询：仅返回当前页数据，并对当页执行技能聚合；total 走独立 count
    if (params.page != null && params.pageSize != null) {
      const [totalResult, rows] = await Promise.all([
        db.select({ total: count() }).from(aiModes).where(where),
        db
          .select()
          .from(aiModes)
          .where(where)
          .orderBy(aiModes.createdAt)
          .limit(params.pageSize)
          .offset((params.page - 1) * params.pageSize),
      ]);
      return {
        list: await this.attachSkills(rows),
        total: Number(totalResult[0]?.total || 0),
      };
    }
    const list = await db
      .select()
      .from(aiModes)
      .where(where)
      .orderBy(aiModes.createdAt);
    return this.attachSkills(list);
  }

  /**
   * 按 id 查询模式（未软删除）
   * skillIds 从中间表聚合成逗号分隔字符串返回（保持 API 兼容）
   */
  async getById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(aiModes)
      .where(and(eq(aiModes.id, id), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!result[0]) return null;
    const skillIds = await this.getModeSkillIds(id);
    return { ...result[0], skillIds: skillIds.length ? skillIds.join(',') : null };
  }

  /**
   * 新增模式
   */
  async create(data: SaveAiModeDto) {
    const db = getDb();
    this.validateAgentConfigForSave(data);
    const result = await db
      .insert(aiModes)
      .values({
        uuid: generateUuid(),
        modeName: data.modeName!,
        description: data.description || null,
        systemPrompt: data.systemPrompt || null,
        enabled: data.enabled !== undefined ? data.enabled : true,
        runMode: data.runMode || 'single',
        agentConfig: data.agentConfig || null,
        // decimal 列在 drizzle 类型中为 string，DTO 传 number 需转换
        temperature: data.temperature != null ? String(data.temperature) : null,
        maxTokens: data.maxTokens ?? null,
      })
      .$returningId();
    const modeId = result[0]?.id;
    await this.replaceModeSkills(modeId, data.skillIds);
    logger.info(`智能体已创建: id=${modeId}, modeName=${data.modeName}`);
    return this.getById(modeId);
  }

  /** 重建模式-技能绑定（中间表 ai_mode_skills），sort 保持传入顺序 */
  private async replaceModeSkills(modeId: number, skillIds?: number[]) {
    const db = getDb();
    await db.delete(aiModeSkills).where(eq(aiModeSkills.modeId, modeId));
    if (skillIds?.length) {
      await db.insert(aiModeSkills).values(skillIds.map((skillId, i) => ({ modeId, skillId, sort: i })));
    }
  }

  /** 读取模式绑定的技能 ID（中间表，按 sort 顺序；内连接技能表过滤悬空/已软删技能） */
  private async getModeSkillIds(modeId: number): Promise<number[]> {
    const db = getDb();
    const rows = await db
      .select({ skillId: aiModeSkills.skillId })
      .from(aiModeSkills)
      .innerJoin(aiSkills, eq(aiSkills.id, aiModeSkills.skillId))
      .where(and(eq(aiModeSkills.modeId, modeId), isNull(aiSkills.deletedAt)))
      .orderBy(aiModeSkills.sort);
    return rows.map((r) => r.skillId);
  }

  /**
   * 更新模式
   */
  async update(id: number, data: SaveAiModeDto) {
    const db = getDb();
    const mode = await this.getById(id);
    if (!mode) throw new Error('智能体不存在');
    this.validateAgentConfigForSave(data);

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.modeName !== undefined) updateData.modeName = data.modeName;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.systemPrompt !== undefined) updateData.systemPrompt = data.systemPrompt;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    if (data.runMode !== undefined) updateData.runMode = data.runMode;
    if (data.agentConfig !== undefined) updateData.agentConfig = data.agentConfig;
    if (data.temperature !== undefined) updateData.temperature = data.temperature;
    if (data.maxTokens !== undefined) updateData.maxTokens = data.maxTokens;

    await db.update(aiModes).set(updateData).where(eq(aiModes.id, id));
    // 技能绑定走中间表：显式传入（含空数组）即重建绑定
    if (data.skillIds !== undefined) await this.replaceModeSkills(id, data.skillIds);
    logger.info(`智能体已更新: id=${id}`);
    return this.getById(id);
  }

  /**
   * 切换启用状态
   */
  async toggleEnabled(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(aiModes)
      .where(and(eq(aiModes.id, id), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!result[0]) return null;
    const newEnabled = !result[0].enabled;
    await db
      .update(aiModes)
      .set({ enabled: newEnabled, updatedAt: new Date() })
      .where(eq(aiModes.id, id));
    return newEnabled;
  }

  /**
   * 软删除模式（历史运行记录保留）
   */
  async delete(id: number) {
    const db = getDb();
    await db
      .update(aiModes)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(aiModes.id, id));
    logger.info(`智能体已删除（软删除）: id=${id}`);
  }

  /** 运行中的调试任务取消器（runId → AbortController），仅异步入口使用 */
  private abortRegistry = new Map<number, AbortController>();

  /** 校验模式/模型可用性（同步与异步入口共用） */
  private async validateRunTarget(id: number, dto: RunAiModeDto) {
    const mode = await this.getById(id);
    if (!mode) throw new Error('智能体不存在');
    if (!mode.enabled) throw new Error('该 智能体已停用，请先启用');

    const model = await aiModelService.getById(dto.modelId);
    if (!model) throw new Error('AI 模型不存在');
    if (!model.apiUrl) throw new Error('模型配置不完整：API 地址未填写');
    if (!model.apiKey) throw new Error('模型配置不完整：API Key 未填写');
    if (!model.model) throw new Error('模型配置不完整：模型名未填写');
    return { mode, model };
  }

  /**
   * 调试运行入口（同步）：业务模块（复盘/热点/测评等）进程内调用，等待完整结果
   */
  async run(id: number, dto: RunAiModeDto): Promise<AiModeRunResult> {
    const { mode, model } = await this.validateRunTarget(id, dto);
    return this.executeRun(mode, model, dto);
  }

  /**
   * 调试运行入口（异步，调试台专用）：立刻落 running 记录并返回 runId，LLM 调用后台执行
   * 前端轮询运行记录接口获取结果；可调用 cancelRun 中断
   */
  async startRun(id: number, dto: RunAiModeDto): Promise<{ runId: number }> {
    const { mode, model } = await this.validateRunTarget(id, dto);
    const db = getDb();
    const insertResult = await db
      .insert(aiModeRuns)
      .values({
        uuid: generateUuid(),
        modeId: mode.id,
        modelId: model.id,
        modelName: model.modelName,
        inputContent: dto.input,
        status: 'running',
        parseStatus: 'none',
      })
      .$returningId();
    const runId = insertResult[0]?.id;
    if (!runId) throw new Error('创建运行记录失败');

    const controller = new AbortController();
    this.abortRegistry.set(runId, controller);
    setImmediate(() => {
      this.executeRun(mode, model, dto, { runId, signal: controller.signal })
        .catch((err: any) => logger.error(`异步调试运行异常: runId=${runId}, error=${err?.message}`))
        .finally(() => this.abortRegistry.delete(runId));
    });
    logger.info(`异步调试运行已启动: runId=${runId}, modeId=${mode.id}`);
    return { runId };
  }

  /** 取消运行中的调试任务；返回 false 表示任务不存在或已结束 */
  async cancelRun(runId: number): Promise<boolean> {
    const controller = this.abortRegistry.get(runId);
    if (!controller) return false;
    controller.abort();
    logger.info(`调试运行已请求取消: runId=${runId}`);
    return true;
  }

  /** 服务重启兜底：把 running 僵尸记录置为 interrupted（服务启动时调用一次） */
  async markInterruptedRuns(): Promise<void> {
    const db = getDb();
    const result: any = await db
      .update(aiModeRuns)
      .set({ status: 'interrupted', errorMessage: '服务重启，运行中断' })
      .where(eq(aiModeRuns.status, 'running'));
    const affected = result?.[0]?.affectedRows ?? 0;
    if (affected > 0) logger.warn(`服务重启，${affected} 条 running 调试记录已置为 interrupted`);
  }

  /**
   * 执行调试运行：热点快照注入（single / multi_agent 统一在入口处理）→ 按 run_mode 分流
   * exec.runId 存在时更新该运行记录（异步入口），否则新建记录（同步入口）
   */
  private async executeRun(
    mode: any,
    model: any,
    dto: RunAiModeDto,
    exec: { runId?: number; signal?: AbortSignal } = {},
  ): Promise<AiModeRunResult> {
    // 热点风向：管线不执行 mx 脚本，注入落盘权威快照，避免模型用过期知识编造条数/涨跌幅
    const input = !dto.skipSnapshotEnrich && hotspotSnapshotService.isHotspotMode(mode.modeName)
      ? hotspotSnapshotService.enrichUserInput(dto.input)
      : dto.input;
    const enrichedDto: RunAiModeDto = { ...dto, input };
    // 模式级采样参数：NULL 走默认（温度 0.1 / 输出 6000，汇总步 ×2）
    // dto 级覆盖供工作流 llm 节点使用（未传时行为与改造前完全一致）
    const llmOptions: { temperature?: number; maxTokens?: number; signal?: AbortSignal } = {
      temperature: dto.temperature != null
        ? Number(dto.temperature)
        : ((mode as any).temperature != null ? Number((mode as any).temperature) : undefined),
      maxTokens: dto.maxTokens != null
        ? Number(dto.maxTokens)
        : ((mode as any).maxTokens != null ? Number((mode as any).maxTokens) : undefined),
      signal: exec.signal,
    };

    if ((mode as any).runMode === 'multi_agent') {
      return this.runMultiAgent(mode, model, enrichedDto, llmOptions, exec);
    }
    return this.runSingle(mode, model, enrichedDto, llmOptions, exec);
  }

  /**
   * 本次 LLM 调用超时（毫秒）
   * 优先级：调用级覆盖（dto.timeoutMs，仅工作流 llm 节点按节点 timeoutMs 注入）
   *        > ai_models.timeout > 60s 兜底，统一封顶 LLM_CALL_TIMEOUT_CAP_MS（180s）。
   * 为什么放宽上限：DeepSeek 长提示词（复盘/批量）与思考型模型容易被 120s 掐断；
   * 节点级覆盖仍只能收紧单次调用，不影响其他链路。
   */
  private resolveCallTimeout(model: any, overrideMs?: number): number {
    const override = Number(overrideMs);
    if (Number.isFinite(override) && override > 0) return Math.min(Math.floor(override), LLM_CALL_TIMEOUT_CAP_MS);
    return Math.min(model.timeout || LLM_DEFAULT_TIMEOUT_MS, LLM_CALL_TIMEOUT_CAP_MS);
  }

  /**
   * 单次调用（原逻辑）
   */
  private async runSingle(
    mode: any,
    model: any,
    dto: RunAiModeDto,
    llmOptions: { temperature?: number; maxTokens?: number; signal?: AbortSignal } = {},
    exec: { runId?: number } = {},
  ): Promise<AiModeRunResult> {
    const db = getDb();
    const skills = await this.resolveSkills(mode, dto);
    const systemPrompt = withAntiPlaceholderRule(
      (dto.systemPrompt !== undefined ? dto.systemPrompt : mode.systemPrompt || '')?.trim() || '',
    );
    const systemContent = this.buildSystemContent(systemPrompt, skills);
    // dto.input 已在 run() 入口完成热点快照注入，此处直接使用
    const messages: { role: string; content: string }[] = [];
    if (systemContent.trim()) messages.push({ role: 'system', content: systemContent });
    messages.push({ role: 'user', content: dto.input });

    const timeout = this.resolveCallTimeout(model, dto.timeoutMs);
    // 提示词里要求输出 JSON 时才开 jsonMode，避免散文类模式被强制 JSON（防占位规则文本刻意不含 json 字样）
    const expectsJson = /json/i.test(systemContent);
    const startedAt = Date.now();
    let responseLog = '';
    let status: 'success' | 'error' | 'cancelled' = 'success';
    let errorMessage: string | null = null;
    let parseStatus: 'none' | 'success' | 'failed' = 'none';
    let parseResult: Record<string, any> | null = null;
    let runUsage: LlmUsage | undefined;
    // 真实 LLM 调用次数（含网络重试 / 占位纠偏重做），供工作流引擎按实际口径计入 llm_calls
    let llmCallCount = 0;

    try {
      const llm = await this.callLlmWithRetry(model, messages, timeout, { ...llmOptions, jsonMode: expectsJson });
      llmCallCount += llm.attempts;
      responseLog = llm.content;
      runUsage = llm.usage;
      const parsed = this.extractJsonFromText(responseLog);
      parseResult = parsed.result;
      parseStatus = parsed.status;
      // 截断导致的解析失败要给出可操作原因，避免统一落成「未返回有效 JSON」
      if (parseStatus === 'failed' && llm.finishReason === 'length') {
        errorMessage = '模型输出被截断（max_tokens 上限），请减少单次内容或提高输出上限';
      }
    } catch (error: any) {
      if (llmOptions.signal?.aborted) {
        status = 'cancelled';
        errorMessage = '运行已取消';
      } else {
        status = 'error';
        errorMessage = this.classifyLlmError(error);
      }
      logger.warn(`智能体调试运行失败: modeId=${mode.id}, model=${model.modelName}, error=${errorMessage}`);
    }

    // 占位废话防线：检测 → 纠偏重做（最多 1 轮）→ 净化兜底（重做后仍占位则置空，前端块自动隐藏）
    if (status === 'success' && parseStatus === 'success' && parseResult) {
      const issues = collectPlaceholderIssues(parseResult);
      if (issues.length && !llmOptions.signal?.aborted) {
        const correction = buildPlaceholderCorrection(issues);
        logger.warn(
          `AI 输出含 ${issues.length} 个占位说明字段，触发纠偏重做: modeId=${mode.id}, ` +
          `fields=${issues.map((i) => i.target).join('、')}`,
        );
        try {
          const retry = await this.callLlmWithRetry(
            model,
            [...messages, { role: 'assistant', content: responseLog }, { role: 'user', content: correction }],
            timeout,
            { ...llmOptions, jsonMode: expectsJson },
          );
          llmCallCount += retry.attempts;
          const retryParsed = this.extractJsonFromText(retry.content);
          if (retryParsed.status === 'success' && retryParsed.result) {
            messages.push({ role: 'assistant', content: responseLog }, { role: 'user', content: correction });
            responseLog = retry.content;
            parseResult = retryParsed.result;
            runUsage = this.sumUsage([runUsage, retry.usage]);
          }
        } catch (e: any) {
          // 重做失败保留原输出，由净化兜底杜绝占位透出
          logger.warn(`占位纠偏重做失败（保留原输出走净化）: modeId=${mode.id}, error=${e?.message || e}`);
        }
      }
      const removed = sanitizePlaceholderFields(parseResult);
      if (removed > 0) logger.warn(`占位净化兜底：置空 ${removed} 个仍为占位的字段: modeId=${mode.id}`);
    }

    const durationMs = Date.now() - startedAt;
    // requestLog 在纠偏重做之后构建，保证落库请求含完整消息链
    const requestLog = JSON.stringify(
      { runMode: 'single', apiUrl: model.apiUrl, model: model.model, timeout, messages },
      null,
      2,
    );
    return this.withCallCount(await this.persistRun({
      modeId: mode.id,
      model,
      input: dto.input,
      requestLog,
      responseLog,
      parseResult,
      parseStatus,
      status,
      errorMessage,
      durationMs,
      usage: runUsage,
      runId: exec.runId,
    }), llmCallCount);
  }

  /**
   * 真多 Agent：四角色并行 + 汇总串行
   * 说明：当前管线不执行技能脚本；若把 mx-data 等工具说明塞进 system，模型会输出 tool_calls 而非 JSON。
   */
  private async runMultiAgent(
    mode: any,
    model: any,
    dto: RunAiModeDto,
    llmOptions: { temperature?: number; maxTokens?: number; signal?: AbortSignal } = {},
    exec: { runId?: number } = {},
  ): Promise<AiModeRunResult> {
    // 配置非法时抛出具体原因（JSON 语法 / 缺字段 / key 重复 / 角色数越界）
    const agentConfig = this.parseAgentConfig(mode.agentConfig);
    const roles = agentConfig.roles;

    // 每角色/汇总可单独配模型（M7）；未配 = 跟随运行所选模型。先一次性解析并校验全部模型
    const modelCache = new Map<number, any>([[model.id, model]]);
    const resolveModel = async (modelId?: number) => {
      if (!modelId || modelId === model.id) return model;
      if (!modelCache.has(modelId)) {
        const m = await aiModelService.getById(modelId);
        if (!m) throw new Error(`角色配置的大模型不存在: modelId=${modelId}`);
        if (!m.apiUrl || !m.apiKey || !m.model) {
          throw new Error(`大模型「${m.modelName}」配置不完整（API 地址/Key/模型名）`);
        }
        modelCache.set(modelId, m);
      }
      return modelCache.get(modelId);
    };
    const roleModels = new Map<string, any>();
    for (const role of roles) {
      roleModels.set(role.key, await resolveModel(role.modelId));
    }
    const synthModel = await resolveModel(agentConfig.synthModelId);

    /**
     * A+B 合并调用分流：executionMode=single_pass_roles / two_pass_roles 时优先走合并路径。
     * 返回 null 表示前置校验要求回并行路径（开关关闭 / 白名单不命中 / 角色与汇总模型不一致），
     * 此时继续走下面的并行实现，保证「开关默认关闭时行为与改造前一致」。
     */
    if (agentConfig.executionMode === 'single_pass_roles' || agentConfig.executionMode === 'two_pass_roles') {
      const merged = await this.runMergedRoles(mode, model, dto, llmOptions, exec, agentConfig, {
        roleModels,
        synthModel,
      });
      if (merged) return merged;
    }

    const noToolConstraint = this.buildMultiAgentNoToolConstraint();
    const startedAt = Date.now();

    // 1. 角色并行（并发上限 4，避免角色多时打爆接口限流）
    const roleResults = await this.mapWithConcurrency(roles, 4, async (role) => {
      const roleModel = roleModels.get(role.key)!;
      const timeout = this.resolveCallTimeout(roleModel, dto.timeoutMs);
      // 角色提示词同样含示例占位（如「多头观点摘要（白话）」），统一注入防占位规则从源头减少复刻
      const systemContent = [withAntiPlaceholderRule(role.systemPrompt.trim()), noToolConstraint].filter(Boolean).join('\n\n');
      const messages: { role: string; content: string }[] = [];
      if (systemContent) messages.push({ role: 'system', content: systemContent });
      messages.push({ role: 'user', content: dto.input });
      const requestStep = {
        role: role.key,
        name: role.name,
        apiUrl: roleModel.apiUrl,
        model: roleModel.model,
        modelName: roleModel.modelName,
        timeout,
        messagePreview: {
          systemLen: systemContent.length,
          userLen: dto.input.length,
        },
      };

      const stepStarted = Date.now();
      try {
        const { content, usage, parsed, callCount } = await this.callLlmForJson(roleModel, messages, timeout, llmOptions);
        const ok = parsed.status === 'success' && !!parsed.result;
        const trace: AgentTrace = {
          role: role.key,
          name: role.name,
          status: 'success',
          durationMs: Date.now() - stepStarted,
          parseStatus: parsed.status,
          parseResult: parsed.result,
          responseLog: content,
          usage,
        };
        return { role, model: roleModel, trace, ok, requestStep, callCount };
      } catch (error: any) {
        const trace: AgentTrace = {
          role: role.key,
          name: role.name,
          status: 'error',
          durationMs: Date.now() - stepStarted,
          parseStatus: 'none',
          parseResult: null,
          responseLog: '',
          errorMessage: llmOptions.signal?.aborted ? '运行已取消' : this.classifyLlmError(error),
        };
        return { role, model: roleModel, trace, ok: false, requestStep, callCount: 0 };
      }
    });

    // traces / requestSteps 均按 roles 配置顺序排列
    const agentTraces: AgentTrace[] = roleResults.map((r) => r.trace);
    const requestSteps: any[] = roleResults.map((r) => r.requestStep);
    // 真实调用次数：角色（含 JSON 修复重试）+ 汇总 + 汇总占位纠偏重跑
    let llmCallCount = roleResults.reduce((sum, r) => sum + Number(r.callCount ?? 0), 0);

    // 用户在角色阶段点了取消：直接落 cancelled，不再走汇总
    if (llmOptions.signal?.aborted) {
      const requestLog = JSON.stringify({ runMode: 'multi_agent', steps: requestSteps }, null, 2);
      return this.withCallCount(await this.persistRun({
        modeId: mode.id,
        model,
        input: dto.input,
        requestLog,
        responseLog: '',
        parseResult: { agentTraces },
        parseStatus: 'none',
        status: 'cancelled',
        errorMessage: '运行已取消',
        durationMs: Date.now() - startedAt,
        usage: this.sumUsage(agentTraces.map((t) => t.usage)),
        costYuan: this.sumCost(roleResults.map((r) => ({ model: r.model, usage: r.trace.usage }))),
        runId: exec.runId,
      }), llmCallCount);
    }

    const okRoleResults = roleResults.filter((r) => r.ok);
    if (!okRoleResults.length) {
      const failedRole = roleResults.find((r) => !r.ok) || roleResults[0];
      const msg =
        failedRole.trace.errorMessage ||
        `角色「${failedRole.role.name}」分析失败或未返回有效 JSON`;
      logger.warn(`多Agent角色阶段全部失败: modeId=${mode.id}, role=${failedRole.role.key}, error=${msg}`);
      const requestLog = JSON.stringify({ runMode: 'multi_agent', steps: requestSteps }, null, 2);
      return this.withCallCount(await this.persistRun({
        modeId: mode.id,
        model,
        input: dto.input,
        requestLog,
        responseLog: '',
        parseResult: { agentTraces },
        parseStatus: 'failed',
        status: 'error',
        errorMessage: msg,
        durationMs: Date.now() - startedAt,
        usage: this.sumUsage(agentTraces.map((t) => t.usage)),
        costYuan: this.sumCost(roleResults.map((r) => ({ model: r.model, usage: r.trace.usage }))),
        runId: exec.runId,
      }), llmCallCount);
    }

    if (okRoleResults.length < roleResults.length) {
      const failedNames = roleResults.filter((r) => !r.ok).map((r) => r.role.name).join('、');
      logger.warn(`多Agent部分角色失败，将用成功角色继续汇总: modeId=${mode.id}, failed=${failedNames}`);
    }

    // 2. 汇总 Agent（不注入技能工具说明；压缩角色载荷 + 短 JSON 约束，避免输出截断）
    const synthPrompt = withAntiPlaceholderRule(
      (dto.systemPrompt !== undefined ? dto.systemPrompt : mode.systemPrompt || '')?.trim() || '',
    );
    const synthCompactConstraint = this.buildSynthCompactConstraint();
    const synthSystem = [synthPrompt, noToolConstraint, synthCompactConstraint]
      .filter(Boolean)
      .join('\n\n');
    const rolePayload = roleResults.map((r) => ({
      role: r.role.key,
      name: r.role.name,
      ok: r.ok,
      result: this.compactRoleResultForSynth(r.trace.parseResult),
      error: r.ok ? undefined : r.trace.errorMessage || '未返回有效 JSON',
    }));
    // 汇总步默认只发输入摘要（含股票代码清单），不重复发送完整输入，降低 token 成本
    const synthInputDigest = this.buildSynthInputDigest(dto.input, agentConfig);
    const synthUser = `${synthInputDigest}\n\n## ${roles.length} 个角色分析结果（已压缩）\n${JSON.stringify(rolePayload)}\n\n说明：ok=false 的角色可忽略其 result，综合其余角色给出结论。必须覆盖输入中全部股票代码。指标/战法分析必须使用摘要中的权威快照，不得因「没有完整输入」而留空。`;
    const synthMessages: { role: string; content: string }[] = [];
    if (synthSystem) synthMessages.push({ role: 'system', content: synthSystem });
    synthMessages.push({ role: 'user', content: synthUser });
    // 汇总输出股票多时易触顶：基础值按模式配置 ×2（未配置默认 16384），
    // 再按模型能力夹紧（deepseek-chat 单次输出上限 8192），避免发出必然 400 的请求
    const synthBaseMaxTokens = llmOptions.maxTokens && llmOptions.maxTokens > 0
      ? llmOptions.maxTokens * 2
      : LLM_SYNTH_MAX_TOKENS_FALLBACK;
    const synthMaxTokens = clampMaxOutputTokens(
      synthBaseMaxTokens,
      resolveLlmModelCapability(synthModel.model).maxOutputTokens,
    );
    const synthTimeout = this.resolveCallTimeout(synthModel, dto.timeoutMs);
    requestSteps.push({
      role: 'synth',
      name: '汇总',
      apiUrl: synthModel.apiUrl,
      model: synthModel.model,
      modelName: synthModel.modelName,
      timeout: synthTimeout,
      maxTokens: synthMaxTokens,
      messagePreview: { systemLen: synthSystem.length, userLen: synthUser.length },
    });

    let responseLog = '';
    let status: 'success' | 'error' | 'cancelled' = 'success';
    let errorMessage: string | null = null;
    let parseStatus: 'none' | 'success' | 'failed' = 'none';
    let parseResult: Record<string, any> | null = null;
    let synthUsage: LlmUsage | undefined;

    const synthStarted = Date.now();
    try {
      const { content, usage, parsed, callCount, finishReason } = await this.callLlmForJson(synthModel, synthMessages, synthTimeout, {
        ...llmOptions,
        maxTokens: synthMaxTokens,
      });
      llmCallCount += callCount;
      responseLog = content;
      synthUsage = usage;
      parseStatus = parsed.status;
      const synthTrace: AgentTrace = {
        role: 'synth',
        name: '汇总',
        status: 'success',
        durationMs: Date.now() - synthStarted,
        parseStatus: parsed.status,
        parseResult: parsed.result,
        responseLog,
        usage,
      };
      agentTraces.push(synthTrace);
      parseResult = parsed.result
        ? { ...parsed.result, agentTraces }
        : { agentTraces };
      if (parsed.status !== 'success') {
        status = 'error';
        // finish_reason=length 是权威截断信号，优先于文本启发式判断
        errorMessage = finishReason === 'length' || this.looksLikeTruncatedJson(responseLog)
          ? '汇总输出疑似被截断（持仓过多或 max_tokens 不足），请重试或减少单次复盘股票数'
          : '汇总Agent未返回有效 JSON';
      }
    } catch (error: any) {
      const cancelled = llmOptions.signal?.aborted === true;
      status = cancelled ? 'cancelled' : 'error';
      errorMessage = cancelled ? '运行已取消' : this.classifyLlmError(error);
      agentTraces.push({
        role: 'synth',
        name: '汇总',
        status: 'error',
        durationMs: Date.now() - synthStarted,
        parseStatus: 'none',
        parseResult: null,
        responseLog: '',
        errorMessage,
      });
      parseResult = { agentTraces };
      logger.warn(`多Agent汇总失败: modeId=${mode.id}, error=${errorMessage}`);
    }

    // 占位废话防线（汇总步）：检测 → 仅重跑 synth 定向纠偏（不重跑四角色，避免成本翻倍）→ 净化兜底
    // 仅对 synth 成功产出的结果对象处理；agentTraces 为引用，重跑后一并携带
    if (status === 'success' && parseStatus === 'success' && parseResult && !llmOptions.signal?.aborted) {
      const issues = collectPlaceholderIssues(parseResult);
      if (issues.length) {
        const correction = buildPlaceholderCorrection(issues);
        logger.warn(
          `多Agent汇总输出含 ${issues.length} 个占位说明字段，仅重跑汇总步纠偏: modeId=${mode.id}, ` +
          `fields=${issues.map((i) => i.target).join('、')}`,
        );
        const retryMessages = [
          ...synthMessages,
          { role: 'assistant', content: responseLog },
          { role: 'user', content: correction },
        ];
        const retryStarted = Date.now();
        try {
          const { content, usage, parsed, callCount } = await this.callLlmForJson(synthModel, retryMessages, synthTimeout, {
            ...llmOptions,
            maxTokens: synthMaxTokens,
          });
          llmCallCount += callCount;
          if (parsed.status === 'success' && parsed.result) {
            responseLog = content;
            synthUsage = this.sumUsage([synthUsage, usage]);
            parseResult = { ...parsed.result, agentTraces };
            agentTraces.push({
              role: 'synth-retry',
              name: '汇总纠偏',
              status: 'success',
              durationMs: Date.now() - retryStarted,
              parseStatus: parsed.status,
              parseResult: parsed.result,
              responseLog: content,
              usage,
            });
            requestSteps.push({
              role: 'synth-retry',
              name: '汇总纠偏',
              apiUrl: synthModel.apiUrl,
              model: synthModel.model,
              modelName: synthModel.modelName,
              timeout: synthTimeout,
              maxTokens: synthMaxTokens,
            });
          }
        } catch (e: any) {
          // 重跑失败保留原输出，由净化兜底杜绝占位透出
          logger.warn(`多Agent占位纠偏重跑失败（保留原输出走净化）: modeId=${mode.id}, error=${e?.message || e}`);
        }
      }
    }

    // 汇总后：把四角色各自的单股观点确定性回填到 stocks[].roleViews。
    // 原因：多角色模式（如「多角色持仓分析」）各角色先并行产出每只股票观点（view），
    // 但汇总步为控制输出体量不写 roleViews；此处用角色真实产出回填，保证前端四角色块可渲染。
    if (parseResult) {
      this.mergeRoleViewsFromRoles(parseResult, roleResults);
      // 净化兜底：重跑后仍为占位的字段（含 synth 自写 roleViews）置空，前端块自动隐藏
      const removed = sanitizePlaceholderFields(parseResult);
      if (removed > 0) logger.warn(`多Agent占位净化兜底：置空 ${removed} 个仍为占位的字段: modeId=${mode.id}`);
    }

    const requestLog = JSON.stringify({ runMode: 'multi_agent', steps: requestSteps }, null, 2);
    return this.withCallCount(await this.persistRun({
      modeId: mode.id,
      model,
      input: dto.input,
      requestLog,
      responseLog,
      parseResult,
      parseStatus: status === 'success' ? parseStatus : (parseStatus === 'success' ? parseStatus : status === 'cancelled' ? 'none' : 'failed'),
      status,
      errorMessage,
      durationMs: Date.now() - startedAt,
      usage: this.sumUsage(agentTraces.map((t) => t.usage)),
      costYuan: this.sumCost([
        ...roleResults.map((r) => ({ model: r.model, usage: r.trace.usage })),
        { model: synthModel, usage: synthUsage },
      ]),
      runId: exec.runId,
    }), llmCallCount);
  }

  // ==================================================================
  // A+B：单请求四角色（single_pass_roles）/ 强制两段式（two_pass_roles）
  // ==================================================================

  /**
   * 合并调用前置校验：总开关 + 灰度白名单（两道门）。
   * 为什么两道门都要：总开关是全局闸门，白名单决定灰度范围；
   * 任一不满足都回并行角色路径，保证「开关关闭时行为与改造前一致」。
   * 白名单留空按「不命中任何人」处理（避免误开总开关就全量合并）。
   */
  private async resolveSinglePassGate(
    userId?: number,
  ): Promise<{ allowed: boolean; reason: string; maxTokens: number }> {
    try {
      const settings = await sysConfigService.getSinglePassSettings();
      if (!settings.enabled) {
        return { allowed: false, reason: '总开关 ai_mode_single_pass_enabled=false', maxTokens: settings.maxTokens };
      }
      const whitelist = parseSinglePassUserWhitelist(settings.userWhitelist);
      if (!whitelist.length) {
        return { allowed: false, reason: '灰度白名单为空', maxTokens: settings.maxTokens };
      }
      if (!whitelist.includes('*')) {
        const uid = Number(userId);
        if (!Number.isFinite(uid) || uid <= 0) {
          return { allowed: false, reason: '无用户上下文，白名单不命中', maxTokens: settings.maxTokens };
        }
        if (!whitelist.includes(String(Math.floor(uid)))) {
          return { allowed: false, reason: `用户 ${Math.floor(uid)} 不在灰度白名单`, maxTokens: settings.maxTokens };
        }
      }
      return { allowed: true, reason: 'ok', maxTokens: settings.maxTokens };
    } catch (error: any) {
      logger.warn(`读取单请求四角色开关失败，按关闭处理: ${error?.message || error}`);
      return { allowed: false, reason: '开关配置读取失败', maxTokens: AI_MODE_SINGLE_PASS_DEFAULT_MAX_TOKENS };
    }
  }

  /**
   * 合并调用里角色提示词的裁剪：只保留「本视角要求」。
   * 角色原文是写给「单一视角 Agent」的完整任务，含 role/stance/overall 的 JSON 输出要求；
   * 合并后输出结构由统一契约定义，两套结构同时存在会让模型按旧结构输出，进而触发回退。
   * P0 收敛后统一交给 agentPromptCompat：剥离输出契约 + 去掉跨角色义务 + 统一缺数据口径。
   */
  private trimRolePromptForMerge(prompt: string): string {
    return normalizeRolePromptForMerge(prompt);
  }

  /** 各角色视角段落 */
  private buildMergedRoleSections(roles: AgentRoleConfig[]): string {
    return roles
      .map((role) => `### 视角 ${role.key}（${role.name}）\n${this.trimRolePromptForMerge(role.systemPrompt)}`)
      .join('\n\n');
  }

  /**
   * 合并调用的统一输出契约。
   * includeSummary=true 为单请求（四角色观点 + 汇总一次产出）；
   * false 为两段式的第一段（只出四角色观点与各视角整体看法）。
   */
  private buildMergedOutputContract(roles: AgentRoleConfig[], includeSummary: boolean): string {
    const roleViewsExample = roles
      .map((role) => `        "${role.key}": "${role.name}视角结论（≤60字白话，只讲本视角理由）"`)
      .join(',\n');
    const overallsExample = roles
      .map((role) => `    "${role.key}": "${role.name}视角整体看法（≤80字白话）"`)
      .join(',\n');
    const body = includeSummary
      ? `{
  "stocks": [
    {
      "code": "000063",
      "name": "中兴通讯",
      "roleViews": {
${roleViewsExample}
      },
      "assessment": "综合评估（≤80字白话，先结论）",
      "advice": "操作建议（≤80字白话，仅参考）",
      "suggest": "关注",
      "reason": "建议理由（≤80字白话）"
    }
  ],
  "overallAnalysis": "整体分析（≤200字白话，先结论）",
  "suggestions": ["建议1（≤40字白话）", "建议2"]
}`
      : `{
  "stocks": [
    {
      "code": "000063",
      "name": "中兴通讯",
      "roleViews": {
${roleViewsExample}
      }
    }
  ],
  "roleOveralls": {
${overallsExample}
  }
}`;
    return `## 输出结构（唯一合法 JSON，字段名不可增删改名）\n${body}`;
  }

  /** 合并调用的硬性约束 */
  private buildMergedRules(roles: AgentRoleConfig[], includeSummary: boolean): string {
    const keys = roles.map((role) => role.key);
    return `## 硬性约束
1. 只输出一个完整合法 JSON（不要 markdown 代码围栏、不要工具调用/DSML/tool_used/其它文字）。
2. 每只股票必须给出全部 ${keys.length} 个 roleViews 键（${keys.join('/')}）；每个键写本视角自己的结论，四个视角不得互相复述同一句话。
3. 角色视角互相独立：多头只给本视角的持有/加仓理由，空头只给本视角的回撤/减仓理由，行业、成交量同理；不要替其它视角辩解。
4. roleViews 每条 ≤60 字白话；结构化分析字段（indicatorAnalysis/strategyAnalysis）缺数据直接输出 null。
5. 数据缺失时统一写「${MISSING_DATA_WORDING}」，禁止写「暂无法确认」「暂无权威数据」「XX」等占位说明。
6. 必须覆盖输入中出现的全部股票代码${includeSummary ? '；suggest 仅限 关注/观望/不建议' : ''}。`;
  }

  /** 单请求（A）系统提示词：四角色视角 + 汇总，一次产出 */
  private buildSinglePassSystemPrompt(roles: AgentRoleConfig[], noToolConstraint: string): string {
    return [
      `你是 A 股分析中的多视角 Agent。一次请求内分别以 ${roles.map((r) => r.name).join('、')} 视角独立分析同一批股票，并直接给出综合结论。`,
      '## 各视角要求（视角之间互相独立）',
      this.buildMergedRoleSections(roles),
      this.buildMergedOutputContract(roles, true),
      this.buildMergedRules(roles, true),
      noToolConstraint,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /** 两段式（B）第一段系统提示词：只产出四角色观点与各视角整体看法 */
  private buildTwoPassRoleSystemPrompt(roles: AgentRoleConfig[], noToolConstraint: string): string {
    return [
      `你是 A 股分析中的多视角 Agent。一次请求内分别以 ${roles.map((r) => r.name).join('、')} 视角独立分析同一批股票，本次只输出各视角观点。`,
      '## 各视角要求（视角之间互相独立）',
      this.buildMergedRoleSections(roles),
      this.buildMergedOutputContract(roles, false),
      this.buildMergedRules(roles, false),
      noToolConstraint,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /**
   * roleViews 下沉归一化 + 一次纠偏：
   * 键名大小写/空白差异、模型把观点写到 view/扁平字段、占位文案，都按「缺键」处理；
   * 返回 missing 供调用方决定是否回退两段式。
   */
  private normalizeMergedRoleViews(
    parseResult: Record<string, any>,
    roles: AgentRoleConfig[],
  ): { ok: boolean; missing: string[] } {
    const stocks = Array.isArray(parseResult?.stocks) ? (parseResult.stocks as Record<string, any>[]) : [];
    if (!stocks.length) return { ok: false, missing: ['stocks'] };
    const missing: string[] = [];
    for (const stock of stocks) {
      const rawViews = stock?.roleViews && typeof stock.roleViews === 'object' ? stock.roleViews as Record<string, any> : {};
      const upperViews = stock?.role_views && typeof stock.role_views === 'object' ? stock.role_views as Record<string, any> : {};
      const flatViews = stock?.views && typeof stock.views === 'object' ? stock.views as Record<string, any> : {};
      const resolved: Record<string, string> = {};
      for (const role of roles) {
        const lowerKey = role.key.toLowerCase();
        const matchedKey = Object.keys(rawViews).find((k) => String(k).trim().toLowerCase() === lowerKey)
          ?? Object.keys(upperViews).find((k) => String(k).trim().toLowerCase() === lowerKey);
        let value = matchedKey ? String(rawViews[matchedKey] ?? upperViews[matchedKey] ?? '').trim() : '';
        if (!value) value = String(flatViews[role.key] ?? '').trim();
        if (!value && typeof stock?.[role.key] === 'string') value = String(stock[role.key]).trim();
        if (!value || value === 'null' || isPlaceholderText(value)) {
          missing.push(`${String(stock?.code || stock?.name || '未命名')}.${role.key}`);
          continue;
        }
        resolved[role.key] = value;
      }
      stock.roleViews = { ...rawViews, ...upperViews, ...resolved };
    }
    return { ok: missing.length === 0, missing };
  }

  /**
   * 单请求质量校验：解析 / 截断 / roleViews 完整 / 观点差异度。
   * 返回 null=合格；返回字符串=回退两段式的原因（写进 request_log，便于统计回退率）。
   */
  private inspectSinglePassResult(
    parsed: { result: Record<string, any> | null; status: 'success' | 'failed' },
    finishReason: string | undefined,
    content: string,
    roles: AgentRoleConfig[],
  ): string | null {
    if (parsed.status !== 'success' || !parsed.result) return '输出无法解析为 JSON';
    if (finishReason === 'length') return '输出被 max_tokens 截断';
    if (this.looksLikeTruncatedJson(content)) return '输出疑似截断';
    const normalized = this.normalizeMergedRoleViews(parsed.result, roles);
    if (!normalized.ok) return `roleViews 缺键：${normalized.missing.slice(0, 6).join('、')}`;
    const diversity = assessRoleViewDiversity(
      Array.isArray(parsed.result.stocks) ? parsed.result.stocks : [],
      roles.map((role) => role.key),
    );
    if (diversity.homogeneous) return diversity.reason || '角色观点同质化';
    return null;
  }

  /**
   * 合并调用主流程。
   * 返回 null = 前置校验要求回并行路径（调用方继续走原并行实现）；
   * 返回结果 = 已经落库的 AiModeRunResult。
   *
   * 记账口径：回退两段式时保留 A 已发生的 token 与调用次数（llmCallCount/usageList 不重置）。
   */
  private async runMergedRoles(
    mode: any,
    model: any,
    dto: RunAiModeDto,
    llmOptions: { temperature?: number; maxTokens?: number; signal?: AbortSignal } = {},
    exec: { runId?: number } = {},
    agentConfig: AgentConfig,
    resolved: { roleModels: Map<string, any>; synthModel: any },
  ): Promise<AiModeRunResult | null> {
    const roles = agentConfig.roles;
    const requestedMode = agentConfig.executionMode === 'single_pass_roles' ? 'single_pass_roles' : 'two_pass_roles';

    // 前置 1：四角色与汇总必须是同一个模型，不一致时禁止强行合并
    const modelIds = new Set<number>();
    for (const role of roles) modelIds.add(Number(resolved.roleModels.get(role.key)?.id ?? 0));
    modelIds.add(Number(resolved.synthModel?.id ?? 0));
    if (modelIds.size !== 1) {
      logger.warn(
        `多Agent合并调用跳过（角色/汇总模型不一致），回并行角色路径: modeId=${mode.id}, models=${[...modelIds].join(',')}`,
      );
      return null;
    }
    const mergedModel = resolved.synthModel ?? model;

    // 前置 2：总开关 + 灰度白名单
    const gate = await this.resolveSinglePassGate(dto.userId);
    if (!gate.allowed) {
      logger.info(`多Agent合并调用未生效（${gate.reason}），回并行角色路径: modeId=${mode.id}`);
      return null;
    }

    const noToolConstraint = this.buildMultiAgentNoToolConstraint();
    const startedAt = Date.now();
    const agentTraces: AgentTrace[] = [];
    const requestSteps: any[] = [];
    const usageList: (LlmUsage | undefined)[] = [];
    let llmCallCount = 0;
    let responseLog = '';
    let fallbackReason: string | null = null;
    const capability = resolveLlmModelCapability(mergedModel.model);

    /** 占位废话防线：检测 → 定向纠偏重做一次 → 返回（净化兜底由调用方做） */
    const applyPlaceholderDefense = async (
      result: Record<string, any>,
      messages: { role: string; content: string }[],
      timeout: number,
      maxTokens: number,
    ): Promise<Record<string, any>> => {
      const issues = collectPlaceholderIssues(result);
      if (!issues.length || llmOptions.signal?.aborted) return result;
      const correction = buildPlaceholderCorrection(issues);
      logger.warn(
        `合并调用输出含 ${issues.length} 个占位说明字段，触发纠偏重做: modeId=${mode.id}, fields=${issues.map((i) => i.target).join('、')}`,
      );
      const retryStarted = Date.now();
      try {
        const retry = await this.callLlmForJson(
          mergedModel,
          [...messages, { role: 'assistant', content: responseLog }, { role: 'user', content: correction }],
          timeout,
          { ...llmOptions, maxTokens },
        );
        llmCallCount += retry.callCount;
        usageList.push(retry.usage);
        if (retry.parsed.status === 'success' && retry.parsed.result) {
          responseLog = retry.content;
          agentTraces.push({
            role: 'placeholder-retry',
            name: '占位纠偏',
            status: 'success',
            durationMs: Date.now() - retryStarted,
            parseStatus: retry.parsed.status,
            parseResult: retry.parsed.result,
            responseLog: retry.content,
            usage: retry.usage,
          });
          return retry.parsed.result;
        }
      } catch (error: any) {
        // 重做失败保留原输出，由净化兜底杜绝占位透出
        logger.warn(`合并调用占位纠偏失败（保留原输出走净化）: modeId=${mode.id}, error=${error?.message || error}`);
      }
      return result;
    };

    // ---- A：单请求四角色 + 汇总 ----
    if (requestedMode === 'single_pass_roles') {
      const system = this.buildSinglePassSystemPrompt(roles, noToolConstraint);
      const timeout = this.resolveCallTimeout(mergedModel, dto.timeoutMs);
      // 单请求输出上限取 sys_config，最终按模型能力夹紧（deepseek-chat 单次上限 8192）
      const maxTokens = clampMaxOutputTokens(gate.maxTokens, capability.maxOutputTokens);
      const messages = [
        { role: 'system', content: system },
        { role: 'user', content: dto.input },
      ];
      requestSteps.push({
        role: 'single_pass',
        name: '四角色合并',
        apiUrl: mergedModel.apiUrl,
        model: mergedModel.model,
        modelName: mergedModel.modelName,
        timeout,
        maxTokens,
        messagePreview: { systemLen: system.length, userLen: dto.input.length },
      });
      const stepStarted = Date.now();
      try {
        const single = await this.callLlmForJson(mergedModel, messages, timeout, { ...llmOptions, maxTokens });
        llmCallCount += single.callCount;
        usageList.push(single.usage);
        responseLog = single.content;
        agentTraces.push({
          role: 'single_pass',
          name: '四角色合并',
          status: 'success',
          durationMs: Date.now() - stepStarted,
          parseStatus: single.parsed.status,
          parseResult: single.parsed.result,
          responseLog: single.content,
          usage: single.usage,
        });
        if (llmOptions.signal?.aborted) {
          return this.persistMergedRun({
            mode, model: mergedModel, dto, exec, startedAt, runMode: requestedMode,
            agentTraces, requestSteps, usageList, llmCallCount, responseLog,
            parseResult: { agentTraces }, parseStatus: 'none', status: 'cancelled',
            errorMessage: '运行已取消', fallbackReason: null,
          });
        }
        const issue = this.inspectSinglePassResult(single.parsed, single.finishReason, single.content, roles);
        if (!issue && single.parsed.result) {
          const defended = await applyPlaceholderDefense(single.parsed.result, messages, timeout, maxTokens);
          const removed = sanitizePlaceholderFields(defended);
          if (removed > 0) logger.warn(`合并调用占位净化兜底：置空 ${removed} 个字段: modeId=${mode.id}`);
          return this.persistMergedRun({
            mode, model: mergedModel, dto, exec, startedAt, runMode: requestedMode,
            agentTraces, requestSteps, usageList, llmCallCount, responseLog,
            parseResult: { ...defended, agentTraces }, parseStatus: 'success', status: 'success',
            errorMessage: null, fallbackReason: null,
          });
        }
        fallbackReason = issue || '单请求结果不合格';
      } catch (error: any) {
        if (llmOptions.signal?.aborted) {
          agentTraces.push({
            role: 'single_pass', name: '四角色合并', status: 'error',
            durationMs: Date.now() - stepStarted, parseStatus: 'none', parseResult: null,
            responseLog: '', errorMessage: '运行已取消',
          });
          return this.persistMergedRun({
            mode, model: mergedModel, dto, exec, startedAt, runMode: requestedMode,
            agentTraces, requestSteps, usageList, llmCallCount, responseLog,
            parseResult: { agentTraces }, parseStatus: 'none', status: 'cancelled',
            errorMessage: '运行已取消', fallbackReason: null,
          });
        }
        fallbackReason = `单请求失败：${this.classifyLlmError(error)}`;
        agentTraces.push({
          role: 'single_pass', name: '四角色合并', status: 'error',
          durationMs: Date.now() - stepStarted, parseStatus: 'none', parseResult: null,
          responseLog: '', errorMessage: fallbackReason,
        });
      }
      logger.warn(`单请求四角色回退两段式: modeId=${mode.id}, reason=${fallbackReason}`);
    }

    // ---- B：两段式（角色观点 1 次 + 汇总 1 次）----
    const roleSystem = this.buildTwoPassRoleSystemPrompt(roles, noToolConstraint);
    const roleTimeout = this.resolveCallTimeout(mergedModel, dto.timeoutMs);
    const roleMaxTokens = clampMaxOutputTokens(
      llmOptions.maxTokens && llmOptions.maxTokens > 0
        ? Math.max(llmOptions.maxTokens, LLM_DEFAULT_MAX_OUTPUT_TOKENS)
        : LLM_SYNTH_MAX_TOKENS_FALLBACK,
      capability.maxOutputTokens,
    );
    const roleMessages = [
      { role: 'system', content: roleSystem },
      { role: 'user', content: dto.input },
    ];
    requestSteps.push({
      role: 'roles',
      name: '四角色观点',
      apiUrl: mergedModel.apiUrl,
      model: mergedModel.model,
      modelName: mergedModel.modelName,
      timeout: roleTimeout,
      maxTokens: roleMaxTokens,
      messagePreview: { systemLen: roleSystem.length, userLen: dto.input.length },
    });

    let roleResult: Record<string, any> | null = null;
    const pass1Started = Date.now();
    try {
      const pass1 = await this.callLlmForJson(mergedModel, roleMessages, roleTimeout, {
        ...llmOptions,
        maxTokens: roleMaxTokens,
      });
      llmCallCount += pass1.callCount;
      usageList.push(pass1.usage);
      responseLog = pass1.content;
      agentTraces.push({
        role: 'roles',
        name: '四角色观点',
        status: 'success',
        durationMs: Date.now() - pass1Started,
        parseStatus: pass1.parsed.status,
        parseResult: pass1.parsed.result,
        responseLog: pass1.content,
        usage: pass1.usage,
      });
      if (llmOptions.signal?.aborted) {
        return this.persistMergedRun({
          mode, model: mergedModel, dto, exec, startedAt, runMode: 'two_pass_roles',
          agentTraces, requestSteps, usageList, llmCallCount, responseLog,
          parseResult: { agentTraces }, parseStatus: 'none', status: 'cancelled',
          errorMessage: '运行已取消', fallbackReason,
        });
      }
      if (pass1.parsed.status === 'success' && pass1.parsed.result) {
        roleResult = pass1.parsed.result;
        // 两段式下缺键只告警不阻断：汇总仍可基于其余视角产出（避免整次复盘白跑）
        const normalized = this.normalizeMergedRoleViews(roleResult, roles);
        if (!normalized.ok) {
          logger.warn(
            `两段式角色观点缺键（汇总继续）: modeId=${mode.id}, missing=${normalized.missing.slice(0, 8).join('、')}`,
          );
        }
      } else {
        const truncated = pass1.finishReason === 'length' || this.looksLikeTruncatedJson(pass1.content);
        return this.persistMergedRun({
          mode, model: mergedModel, dto, exec, startedAt, runMode: 'two_pass_roles',
          agentTraces, requestSteps, usageList, llmCallCount, responseLog,
          parseResult: { agentTraces }, parseStatus: 'failed', status: 'error',
          errorMessage: truncated
            ? '角色观点输出疑似被截断（max_tokens 不足），请重试或减少单次复盘股票数'
            : '角色观点未返回有效 JSON',
          fallbackReason,
        });
      }
    } catch (error: any) {
      const cancelled = llmOptions.signal?.aborted === true;
      const message = cancelled ? '运行已取消' : this.classifyLlmError(error);
      agentTraces.push({
        role: 'roles', name: '四角色观点', status: 'error',
        durationMs: Date.now() - pass1Started, parseStatus: 'none', parseResult: null,
        responseLog: '', errorMessage: message,
      });
      logger.warn(`两段式角色观点失败: modeId=${mode.id}, error=${message}`);
      return this.persistMergedRun({
        mode, model: mergedModel, dto, exec, startedAt, runMode: 'two_pass_roles',
        agentTraces, requestSteps, usageList, llmCallCount, responseLog,
        parseResult: { agentTraces }, parseStatus: cancelled ? 'none' : 'failed',
        status: cancelled ? 'cancelled' : 'error', errorMessage: message, fallbackReason,
      });
    }

    // ---- 汇总步：纳入角色 view（≤60 字）与 overall（≤80 字）----
    const overalls = roleResult && roleResult.roleOveralls && typeof roleResult.roleOveralls === 'object'
      ? roleResult.roleOveralls as Record<string, any>
      : {};
    const roleStocks = Array.isArray(roleResult?.stocks) ? roleResult!.stocks as Record<string, any>[] : [];
    const rolePayload = roles.map((role) => ({
      role: role.key,
      name: role.name,
      ok: true,
      overall: this.truncateText(overalls?.[role.key], 80),
      stocks: roleStocks.map((stock) => ({
        code: stock?.code,
        name: stock?.name,
        view: this.truncateText(
          stock?.roleViews && typeof stock.roleViews === 'object' ? stock.roleViews[role.key] : null,
          60,
        ),
      })),
    }));
    const synthPrompt = withAntiPlaceholderRule(
      (dto.systemPrompt !== undefined ? dto.systemPrompt : mode.systemPrompt || '')?.trim() || '',
    );
    const synthSystem = [synthPrompt, noToolConstraint, this.buildSynthCompactConstraint()]
      .filter(Boolean)
      .join('\n\n');
    const synthUser = `${this.buildSynthInputDigest(dto.input, agentConfig)}\n\n## ${roles.length} 个角色分析结果（已压缩）\n${JSON.stringify(rolePayload)}\n\n说明：综合每个角色的 stocks[].view（单股观点）与 overall（该视角整体看法）给出结论，不得无视任一角色的关键风险点；必须覆盖输入中全部股票代码。指标/战法分析必须使用摘要中的权威快照，不得因「没有完整输入」而留空。`;
    const synthMessages = [
      { role: 'system', content: synthSystem },
      { role: 'user', content: synthUser },
    ];
    const synthBaseMaxTokens = llmOptions.maxTokens && llmOptions.maxTokens > 0
      ? llmOptions.maxTokens * 2
      : LLM_SYNTH_MAX_TOKENS_FALLBACK;
    const synthMaxTokens = clampMaxOutputTokens(synthBaseMaxTokens, capability.maxOutputTokens);
    const synthTimeout = this.resolveCallTimeout(mergedModel, dto.timeoutMs);
    requestSteps.push({
      role: 'synth',
      name: '汇总',
      apiUrl: mergedModel.apiUrl,
      model: mergedModel.model,
      modelName: mergedModel.modelName,
      timeout: synthTimeout,
      maxTokens: synthMaxTokens,
      messagePreview: { systemLen: synthSystem.length, userLen: synthUser.length },
    });

    const synthStarted = Date.now();
    try {
      const synth = await this.callLlmForJson(mergedModel, synthMessages, synthTimeout, {
        ...llmOptions,
        maxTokens: synthMaxTokens,
      });
      llmCallCount += synth.callCount;
      usageList.push(synth.usage);
      responseLog = synth.content;
      agentTraces.push({
        role: 'synth',
        name: '汇总',
        status: 'success',
        durationMs: Date.now() - synthStarted,
        parseStatus: synth.parsed.status,
        parseResult: synth.parsed.result,
        responseLog: synth.content,
        usage: synth.usage,
      });
      if (synth.parsed.status === 'success' && synth.parsed.result) {
        const defended = await applyPlaceholderDefense(synth.parsed.result, synthMessages, synthTimeout, synthMaxTokens);
        const removed = sanitizePlaceholderFields(defended);
        if (removed > 0) logger.warn(`合并调用占位净化兜底：置空 ${removed} 个字段: modeId=${mode.id}`);
        return this.persistMergedRun({
          mode, model: mergedModel, dto, exec, startedAt, runMode: 'two_pass_roles',
          agentTraces, requestSteps, usageList, llmCallCount, responseLog,
          parseResult: { ...defended, agentTraces }, parseStatus: 'success', status: 'success',
          errorMessage: null, fallbackReason,
        });
      }
      const truncated = synth.finishReason === 'length' || this.looksLikeTruncatedJson(synth.content);
      return this.persistMergedRun({
        mode, model: mergedModel, dto, exec, startedAt, runMode: 'two_pass_roles',
        agentTraces, requestSteps, usageList, llmCallCount, responseLog,
        parseResult: { agentTraces }, parseStatus: 'failed', status: 'error',
        errorMessage: truncated
          ? '汇总输出疑似被截断（持仓过多或 max_tokens 不足），请重试或减少单次复盘股票数'
          : '汇总Agent未返回有效 JSON',
        fallbackReason,
      });
    } catch (error: any) {
      const cancelled = llmOptions.signal?.aborted === true;
      const message = cancelled ? '运行已取消' : this.classifyLlmError(error);
      agentTraces.push({
        role: 'synth', name: '汇总', status: 'error',
        durationMs: Date.now() - synthStarted, parseStatus: 'none', parseResult: null,
        responseLog: '', errorMessage: message,
      });
      logger.warn(`两段式汇总失败: modeId=${mode.id}, error=${message}`);
      return this.persistMergedRun({
        mode, model: mergedModel, dto, exec, startedAt, runMode: 'two_pass_roles',
        agentTraces, requestSteps, usageList, llmCallCount, responseLog,
        parseResult: { agentTraces }, parseStatus: cancelled ? 'none' : 'failed',
        status: cancelled ? 'cancelled' : 'error', errorMessage: message, fallbackReason,
      });
    }
  }

  /** 合并调用落库：request_log 里带 runMode 与回退标记，便于统计回退率 */
  private async persistMergedRun(params: {
    mode: any;
    model: any;
    dto: RunAiModeDto;
    exec: { runId?: number };
    startedAt: number;
    runMode: 'single_pass_roles' | 'two_pass_roles';
    agentTraces: AgentTrace[];
    requestSteps: any[];
    usageList: (LlmUsage | undefined)[];
    llmCallCount: number;
    responseLog: string;
    parseResult: Record<string, any> | null;
    parseStatus: 'none' | 'success' | 'failed';
    status: 'success' | 'error' | 'cancelled';
    errorMessage: string | null;
    fallbackReason: string | null;
  }): Promise<AiModeRunResult> {
    const requestLog = JSON.stringify(
      {
        runMode: params.runMode,
        ...(params.fallbackReason
          ? { single_pass_fallback: true, fallbackTo: 'two_pass_roles', fallbackReason: params.fallbackReason }
          : {}),
        steps: params.requestSteps,
      },
      null,
      2,
    );
    const usage = this.sumUsage(params.usageList);
    return this.withCallCount(await this.persistRun({
      modeId: params.mode.id,
      model: params.model,
      input: params.dto.input,
      requestLog,
      responseLog: params.responseLog,
      parseResult: params.parseResult,
      parseStatus: params.parseStatus,
      status: params.status,
      errorMessage: params.errorMessage,
      durationMs: Date.now() - params.startedAt,
      usage,
      costYuan: this.computeCostYuan(params.model, usage),
      runId: params.exec.runId,
    }), params.llmCallCount);
  }

  /**
   * 解析并校验 agent_config（roles 2~8 个 + 可选 synthModelId / keepInputInSynth）
   * 配置非法时抛出带具体原因的错误（JSON 语法 / 缺字段 / key 重复 / 数量越界）
   */
  private parseAgentConfig(raw: string | null | undefined): AgentConfig {
    if (!raw) throw new Error('多Agent模式缺少 agent_config 角色配置');
    let cfg: any;
    try {
      cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e: any) {
      throw new Error(`agent_config JSON 语法错误：${e.message}`);
    }
    const roles = Array.isArray(cfg?.roles) ? cfg.roles : null;
    if (!roles) throw new Error('agent_config 缺少 roles 数组');
    if (roles.length < 2 || roles.length > 8) {
      throw new Error(`多Agent模式需配置 2~8 个角色，当前 ${roles.length} 个`);
    }
    const keys = new Set<string>();
    const parsedRoles: AgentRoleConfig[] = roles.map((r: any, i: number) => {
      const missing = ['key', 'name', 'systemPrompt'].filter((f) => !r?.[f] || !String(r[f]).trim());
      if (missing.length) throw new Error(`agent_config roles[${i}] 缺少字段：${missing.join('、')}`);
      const key = String(r.key);
      if (keys.has(key)) throw new Error(`agent_config roles[${i}].key「${key}」与其它角色重复`);
      keys.add(key);
      const role: AgentRoleConfig = { key, name: String(r.name), systemPrompt: String(r.systemPrompt) };
      if (r.modelId != null && r.modelId !== '') {
        const mid = Number(r.modelId);
        if (!Number.isInteger(mid) || mid <= 0) throw new Error(`agent_config roles[${i}].modelId 非法：${r.modelId}`);
        role.modelId = mid;
      }
      return role;
    });
    let synthModelId: number | undefined;
    if (cfg.synthModelId != null && cfg.synthModelId !== '') {
      const mid = Number(cfg.synthModelId);
      if (!Number.isInteger(mid) || mid <= 0) throw new Error(`agent_config synthModelId 非法：${cfg.synthModelId}`);
      synthModelId = mid;
    }
    // 执行方式：未配置=并行（改造前行为）；非法值直接报错，避免拼错后静默回并行难以排查
    let executionMode: AiModeExecutionMode = 'parallel_roles';
    const rawExecutionMode = cfg.executionMode == null ? '' : String(cfg.executionMode).trim();
    if (rawExecutionMode) {
      if (!AI_MODE_EXECUTION_MODES.includes(rawExecutionMode as AiModeExecutionMode)) {
        throw new Error(
          `agent_config executionMode 非法：${rawExecutionMode}（可选 ${AI_MODE_EXECUTION_MODES.join(' / ')}）`,
        );
      }
      executionMode = rawExecutionMode as AiModeExecutionMode;
    }
    return { roles: parsedRoles, synthModelId, keepInputInSynth: cfg.keepInputInSynth === true, executionMode };
  }

  /**
   * 保存时校验：用户把模式设为 multi_agent 或改了 agent_config 时立即校验，
   * 提前失败，别等到运行才报错
   */
  private validateAgentConfigForSave(data: SaveAiModeDto) {
    if (data.runMode === 'multi_agent' || data.agentConfig !== undefined) {
      this.parseAgentConfig(data.agentConfig);
    }
  }

  /**
   * 汇总步输入摘要：保留含股票代码的行 + 权威快照块，避免把完整输入重复发给汇总（省 token）
   * 为什么保留快照块：指标/战法快照行不含股票代码，仅按代码行过滤会让汇总步拿不到数值，
   * 只能把 indicatorAnalysis/strategyAnalysis 输出为 null；保留块头 + 块内行即可让汇总步有据可依。
   * agentConfig.keepInputInSynth = true 时保留完整输入（调试用）
   */
  private buildSynthInputDigest(input: string, agentConfig: AgentConfig): string {
    if (agentConfig.keepInputInSynth) return input;
    const lines = input.split('\n');
    const kept: string[] = [];
    let keepBlock = false;
    for (const line of lines) {
      // 块头行切换保留状态；块内后续行按同一状态处理
      if (/^\s*【[^】]+】/.test(line)) keepBlock = SYNTH_DIGEST_KEEP_HEADERS.test(line.trim());
      if (keepBlock || /\b\d{6}\b/.test(line)) kept.push(line);
    }
    let digest = kept.join('\n').trim();
    // 兜底：完全没命中时退回截断原文（保持旧行为）
    if (!digest) digest = input.slice(0, 1000);
    if (digest.length > SYNTH_DIGEST_MAX_CHARS) digest = digest.slice(0, SYNTH_DIGEST_MAX_CHARS);
    const codes = Array.from(new Set(input.match(/\b\d{6}\b/g) || []));
    return `【输入摘要（股票相关行 + 权威快照块）】\n${digest}\n【必须覆盖的股票代码】${codes.length ? codes.join('、') : '见角色分析结果'}`;
  }

  /** 简单并发限制器：按顺序返回结果，最多 limit 个任务同时在跑 */
  private async mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await fn(items[idx]);
      }
    });
    await Promise.all(workers);
    return results;
  }

  /** 解析绑定技能（调试覆盖优先） */
  private async resolveSkills(mode: any, dto: RunAiModeDto) {
    const db = getDb();
    // skillIds 显式传入（含空数组）表示覆盖模式绑定；未传则用模式默认
    const skillIds =
      dto.skillIds !== undefined
        ? dto.skillIds
        : (mode.skillIds || '').split(',').filter(Boolean).map(Number);
    if (!skillIds.length) return [];
    return db.select().from(aiSkills).where(inArray(aiSkills.id, skillIds));
  }

  /** 拼装 system：提示词 + 技能 */
  private buildSystemContent(systemPrompt: string, skills: any[]) {
    const parts: string[] = [];
    if (systemPrompt) parts.push(systemPrompt);
    const appendix = this.buildSkillAppendix(skills);
    if (appendix) parts.push(appendix);
    return parts.join('\n\n');
  }

  private buildSkillAppendix(skills: any[]) {
    if (!skills.length) return '';
    return skills
      .map((skill) => `=== ${skill.skillName}（${skill.skillKey}）===\n${skill.content || ''}`)
      .join('\n\n');
  }

  /**
   * 调用 LLM（OpenAI 兼容协议）
   * @param options.maxTokens 输出上限；汇总步可提高以避免 JSON 截断
   * @param options.temperature 采样温度，默认 0.1
   * @param options.signal 取消信号（用户取消运行时中断请求）
   * @param options.jsonMode 默认开启 response_format=json_object；为 false 时不带该参数
   * @returns content 原始文本；usage token 用量（接口未返回时为 undefined）；
   *          finishReason 结束原因（length=输出被截断，用于给出可操作报错）
   */
  private async callLlm(
    model: any,
    messages: { role: string; content: string }[],
    timeout: number,
    options?: { maxTokens?: number; temperature?: number; signal?: AbortSignal; jsonMode?: boolean },
  ): Promise<{ content: string; usage?: LlmUsage; finishReason?: string }> {
    // DeepSeek 能力适配：chat 模型输出上限 8192（超限直接 400），reasoner 不支持 json_object/temperature
    const capability = resolveLlmModelCapability(model?.model);
    const maxTokens = clampMaxOutputTokens(
      options?.maxTokens && options.maxTokens > 0 ? options.maxTokens : LLM_DEFAULT_MAX_OUTPUT_TOKENS,
      capability.maxOutputTokens,
    );
    const temperature = options?.temperature !== undefined ? options.temperature : 0.1;
    const body: Record<string, any> = {
      model: model.model,
      messages,
      max_tokens: maxTokens,
    };
    if (capability.supportsTemperature) body.temperature = temperature;
    // 强制 JSON 输出，从源头降低解析失败率；提示词中已有「输出 JSON」约束，满足厂商校验
    if (options?.jsonMode !== false && capability.supportsJsonMode) body.response_format = { type: 'json_object' };
    const requestConfig = {
      headers: {
        Authorization: `Bearer ${model.apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout,
      signal: options?.signal,
    };
    let response;
    /** 每次真实 HTTP 调用都单独记日志（含 response_format 降级重发与重试） */
    const postWithLog = async () => {
      const log = startLlmCall({
        scene: 'AI_MODE',
        model: model?.modelName || model?.model,
        apiUrl: model?.apiUrl,
        request: body,
      });
      try {
        const resp = await axios.post(model.apiUrl, body, requestConfig);
        // 先校验内容再记成功：空响应按失败记录，避免日志里出现「成功但不可用」
        if (!resp.data?.choices?.[0]?.message?.content) {
          throw new Error('响应格式异常：未返回有效内容');
        }
        log.success({
          httpStatus: resp.status,
          usage: resp.data?.usage
            ? {
                promptTokens: resp.data.usage.prompt_tokens,
                completionTokens: resp.data.usage.completion_tokens,
                totalTokens: resp.data.usage.total_tokens,
              }
            : undefined,
          response: resp.data,
        });
        return resp;
      } catch (error) {
        log.failure(error);
        throw error;
      }
    };
    try {
      response = await postWithLog();
    } catch (e: any) {
      // 部分兼容接口不支持 response_format：400 且报错提及该参数时自动降级重发一次
      const errBody = JSON.stringify(e.response?.data || '');
      if (e.response?.status === 400 && body.response_format && /response_format|json_object/i.test(errBody)) {
        logger.warn(`模型接口不支持 response_format，降级为普通请求: model=${model.modelName}`);
        delete body.response_format;
        response = await postWithLog();
      } else {
        throw e;
      }
    }
    const content = response.data?.choices?.[0]?.message?.content || '';
    if (!content) throw new Error('响应格式异常：未返回有效内容');
    const finishReason = response.data?.choices?.[0]?.finish_reason
      ? String(response.data.choices[0].finish_reason)
      : undefined;
    const rawUsage = response.data?.usage;
    const usage: LlmUsage | undefined = rawUsage
      ? {
          promptTokens: rawUsage.prompt_tokens,
          completionTokens: rawUsage.completion_tokens,
          totalTokens: rawUsage.total_tokens,
        }
      : undefined;
    return { content, usage, finishReason };
  }

  /**
   * 网络层重试：429 / 5xx 指数退避（默认 LLM_HTTP_MAX_RETRIES 次），
   * 连接重置/超时类错误只补试 1 次；退避带 0~30% 抖动，上限 LLM_RETRY_MAX_DELAY_MS。
   * 与 callLlmForJson 的内容重试互不干扰；用户取消（signal aborted）时不重试。
   */
  private async callLlmWithRetry(
    model: any,
    messages: { role: string; content: string }[],
    timeout: number,
    options?: { maxTokens?: number; temperature?: number; signal?: AbortSignal; jsonMode?: boolean },
    maxRetries = LLM_HTTP_MAX_RETRIES,
  ): Promise<{ content: string; usage?: LlmUsage; finishReason?: string; attempts: number }> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.callLlm(model, messages, timeout, options);
        return { ...result, attempts: attempt + 1 };
      } catch (e: any) {
        if (options?.signal?.aborted) throw e;
        const status: number | undefined = e.response?.status;
        const isTimeout = e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT';
        const isConnReset = e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED';
        // 超时/连接类错误只补试 1 次（attempt === 0），避免长耗时调用被重复放大
        const retriable = status === 429
          || (status !== undefined && status >= 500 && status < 600)
          || ((isTimeout || isConnReset) && attempt === 0);
        if (!retriable || attempt >= maxRetries) throw e;
        const retryAfter = Number(e.response?.headers?.['retry-after']);
        // Retry-After 优先且不抖动；其余按指数退避 + 0~30% 抖动，避免同刻重试风暴
        const waitMs = retryAfter > 0
          ? Math.min(retryAfter * 1000, LLM_RETRY_MAX_DELAY_MS)
          : Math.min(
            Math.round(LLM_RETRY_BASE_DELAY_MS * 2 ** attempt * (1 + Math.random() * 0.3)),
            LLM_RETRY_MAX_DELAY_MS,
          );
        logger.warn(
          `LLM 调用失败，${waitMs}ms 后重试(${attempt + 1}/${maxRetries}): model=${model.modelName}, status=${status || e.code}`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  /** 汇总多步用量：全部缺失时返回 undefined（落库为 NULL） */
  private sumUsage(usages: (LlmUsage | undefined)[]): LlmUsage | undefined {
    let prompt = 0;
    let completion = 0;
    let has = false;
    for (const u of usages) {
      if (!u) continue;
      if (u.promptTokens != null) { prompt += u.promptTokens; has = true; }
      if (u.completionTokens != null) { completion += u.completionTokens; has = true; }
    }
    if (!has) return undefined;
    return { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion };
  }

  /** 按模型单价估算成本（元）；模型未配单价或无用量时返回 null */
  private computeCostYuan(model: any, usage?: LlmUsage): number | null {
    if (!usage) return null;
    const priceIn = model.priceInput != null ? Number(model.priceInput) : null;
    const priceOut = model.priceOutput != null ? Number(model.priceOutput) : null;
    if (priceIn == null && priceOut == null) return null;
    const cost =
      ((priceIn ?? 0) * (usage.promptTokens ?? 0)) / 1e6 + ((priceOut ?? 0) * (usage.completionTokens ?? 0)) / 1e6;
    return Math.round(cost * 1e6) / 1e6;
  }

  /** 多步成本合计（各步可按不同模型单价计算）；全部不可计时返回 null */
  private sumCost(pairs: { model: any; usage?: LlmUsage }[]): number | null {
    let total = 0;
    let has = false;
    for (const p of pairs) {
      const c = this.computeCostYuan(p.model, p.usage);
      if (c != null) {
        total += c;
        has = true;
      }
    }
    return has ? Math.round(total * 1e6) / 1e6 : null;
  }

  /** 附上本次运行真实发生的 LLM 调用次数（工作流引擎按实际口径计入 llm_calls） */
  private withCallCount<T extends AiModeRunResult>(result: T, llmCallCount: number): T {
    return { ...result, llmCallCount } as T;
  }

  /**
   * 落库并返回统一结果
   * params.runId 存在 = 异步入口：更新已落的 running 记录；否则新建记录（同步入口）
   * params.costYuan 可传入预计算成本（多Agent各步模型不同），缺省按单模型+总用量估算
   */
  private async persistRun(params: {
    modeId: number;
    model: any;
    input: string;
    requestLog: string;
    responseLog: string;
    parseResult: Record<string, any> | null;
    parseStatus: string;
    status: 'success' | 'error' | 'cancelled';
    errorMessage: string | null;
    durationMs: number;
    usage?: LlmUsage;
    costYuan?: number | null;
    runId?: number;
  }): Promise<AiModeRunResult> {
    const db = getDb();
    const costYuan = params.costYuan !== undefined ? params.costYuan : this.computeCostYuan(params.model, params.usage);
    const finalValues = {
      requestLog: params.requestLog,
      responseLog: params.responseLog,
      parseResult: params.parseResult ? JSON.stringify(params.parseResult) : null,
      parseStatus: params.parseStatus,
      status: params.status,
      errorMessage: params.errorMessage,
      durationMs: params.durationMs,
      promptTokens: params.usage?.promptTokens ?? null,
      completionTokens: params.usage?.completionTokens ?? null,
      costYuan: costYuan != null ? String(costYuan) : null,
    };
    let runRowId = params.runId;
    if (runRowId) {
      await db.update(aiModeRuns).set(finalValues).where(eq(aiModeRuns.id, runRowId));
    } else {
      const insertResult = await db
        .insert(aiModeRuns)
        .values({
          uuid: generateUuid(),
          modeId: params.modeId,
          modelId: params.model.id,
          modelName: params.model.modelName,
          inputContent: params.input,
          ...finalValues,
        })
        .$returningId();
      runRowId = insertResult[0]?.id;
    }
    const run = await this.getRunById(runRowId);
    return {
      run,
      requestLog: params.requestLog,
      responseLog: params.responseLog,
      parseResult: params.parseResult,
      parseStatus: params.parseStatus,
      errorMessage: params.errorMessage,
    };
  }

  /**
   * 查询某模式的运行历史（分页，按时间倒序）
   */
  async getRuns(modeId: number, page = 1, pageSize = 10) {
    const db = getDb();
    const where = eq(aiModeRuns.modeId, modeId);
    const [totalResult, list] = await Promise.all([
      db.select({ total: count() }).from(aiModeRuns).where(where),
      // 列表显式瘦投影：仅取表格展示字段；剔除 request_log/response_log/parse_result 三个 16MB mediumtext，
      // 避免全列 + orderBy filesort 触发 ER_OUT_OF_SORTMEMORY(1038)。大字段详情走 getRunById。
      // input_content 仅列表 ellipsis 单行展示，substring 截断即可，不必拉整段 text 定宽。
      db
        .select({
          uuid: aiModeRuns.uuid,
          id: aiModeRuns.id,
          modeId: aiModeRuns.modeId,
          modelId: aiModeRuns.modelId,
          modelName: aiModeRuns.modelName,
          inputContent: sql<string>`substring(${aiModeRuns.inputContent}, 1, 200)`,
          parseStatus: aiModeRuns.parseStatus,
          status: aiModeRuns.status,
          errorMessage: aiModeRuns.errorMessage,
          durationMs: aiModeRuns.durationMs,
          promptTokens: aiModeRuns.promptTokens,
          completionTokens: aiModeRuns.completionTokens,
          costYuan: aiModeRuns.costYuan,
          createdAt: aiModeRuns.createdAt,
        })
        .from(aiModeRuns)
        .where(where)
        .orderBy(desc(aiModeRuns.createdAt))
        .limit(pageSize)
        .offset((page - 1) * pageSize),
    ]);
    return { list, total: Number(totalResult[0]?.total || 0) };
  }

  /**
   * 用量统计：近 N 天该模式的调用次数 / tokens / 成本 / 平均耗时，按模型分组
   * cost 为 null 的记录不参与成本合计（模型未配单价）
   */
  async getUsageStats(modeId: number, days = 30) {
    const db = getDb();
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);
    const rows = await db
      .select({
        modelName: aiModeRuns.modelName,
        status: aiModeRuns.status,
        promptTokens: aiModeRuns.promptTokens,
        completionTokens: aiModeRuns.completionTokens,
        costYuan: aiModeRuns.costYuan,
        durationMs: aiModeRuns.durationMs,
      })
      .from(aiModeRuns)
      .where(and(eq(aiModeRuns.modeId, modeId), gte(aiModeRuns.createdAt, since)));

    const byModel = new Map<string, {
      modelName: string;
      runs: number;
      successRuns: number;
      promptTokens: number;
      completionTokens: number;
      costYuan: number;
      hasCost: boolean;
      totalDurationMs: number;
    }>();
    for (const r of rows) {
      const key = r.modelName || '未知模型';
      if (!byModel.has(key)) {
        byModel.set(key, {
          modelName: key,
          runs: 0,
          successRuns: 0,
          promptTokens: 0,
          completionTokens: 0,
          costYuan: 0,
          hasCost: false,
          totalDurationMs: 0,
        });
      }
      const agg = byModel.get(key)!;
      agg.runs += 1;
      if (r.status === 'success') agg.successRuns += 1;
      agg.promptTokens += r.promptTokens ?? 0;
      agg.completionTokens += r.completionTokens ?? 0;
      if (r.costYuan != null) {
        agg.costYuan += Number(r.costYuan);
        agg.hasCost = true;
      }
      agg.totalDurationMs += r.durationMs ?? 0;
    }
    const models = Array.from(byModel.values()).map((m) => ({
      modelName: m.modelName,
      runs: m.runs,
      successRuns: m.successRuns,
      promptTokens: m.promptTokens,
      completionTokens: m.completionTokens,
      totalTokens: m.promptTokens + m.completionTokens,
      costYuan: m.hasCost ? Math.round(m.costYuan * 1e6) / 1e6 : null,
      avgDurationMs: m.runs ? Math.round(m.totalDurationMs / m.runs) : null,
    }));
    return {
      days,
      totalRuns: rows.length,
      models,
    };
  }

  /**
   * 按 id 查询单条运行记录
   */
  async getRunById(id: number | undefined) {
    if (!id) return null;
    const db = getDb();
    const result = await db
      .select()
      .from(aiModeRuns)
      .where(eq(aiModeRuns.id, id))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 聚合技能详情到模式列表（私有）
   * 绑定关系读中间表 ai_mode_skills（按 sort 顺序）。
   * skillIds 与 skills 必须同源：都由「技能表中仍存在且未软删」的技能反推，
   * 否则列表（按 skills 渲染）与编辑弹窗（按 skillIds 回显）会出现前后不一致。
   */
  private async attachSkills(modes: any[]) {
    if (!modes.length) return modes;
    const db = getDb();
    const modeIds = modes.map((m) => m.id);
    const bindings = await db
      .select()
      .from(aiModeSkills)
      .where(inArray(aiModeSkills.modeId, modeIds))
      .orderBy(aiModeSkills.sort);
    const modeSkillIdMap = new Map<number, number[]>();
    bindings.forEach((b) => {
      if (!modeSkillIdMap.has(b.modeId)) modeSkillIdMap.set(b.modeId, []);
      modeSkillIdMap.get(b.modeId)!.push(b.skillId);
    });

    const ids = new Set<number>();
    bindings.forEach((b) => ids.add(b.skillId));
    const skills = ids.size
      ? await db
          .select()
          .from(aiSkills)
          .where(and(inArray(aiSkills.id, Array.from(ids)), isNull(aiSkills.deletedAt)))
      : [];
    const skillMap = new Map(skills.map((s) => [s.id, s]));

    return modes.map((m) => {
      const modeSkills = (modeSkillIdMap.get(m.id) || [])
        .filter((skillId) => skillMap.has(skillId))
        .map((skillId) => {
          const skill = skillMap.get(skillId)!;
          return { id: skillId, skillName: skill.skillName, skillKey: skill.skillKey };
        });
      return {
        ...m,
        skillIds: modeSkills.length ? modeSkills.map((s) => s.id).join(',') : null,
        skills: modeSkills,
      };
    });
  }

  /** 多 Agent 运行约束：禁止工具调用，强制只出 JSON */
  private buildMultiAgentNoToolConstraint(): string {
    return `## 运行约束（必须遵守）
1. 当前环境不支持技能/工具调用；禁止输出 tool_calls、tool_used、DSML、函数调用、XML/标签或解释性散文。
2. 只输出一个完整合法 JSON 对象（不要 markdown 代码围栏）。
3. 缺少权威行情/财务数字时，在对应文字字段写「${MISSING_DATA_WORDING}」，严禁编造具体数值；结构化字段缺数据直接输出 null。`;
  }

  /** 汇总 Agent 短 JSON 约束：降低持仓多时输出截断概率 */
  private buildSynthCompactConstraint(): string {
    return `## 汇总输出约束（必须遵守）
1. 只输出一个完整合法 JSON 对象（不要 markdown 代码围栏）。
2. 顶层字段仅限：summary、stocks、overallAnalysis、suggestions。
3. stocks[] 每项可含：code、name、assessment、advice、suggest、reason、dangerLevel、price、changePct、dataDate、indicatorAnalysis、strategyAnalysis；禁止输出 roleViews、skillQueries、sectorAnalysis、trendAnalysis、mainForceAnalysis 等长字段（roleViews 由系统回填）。
4. indicatorAnalysis 固定 6 项（trend|support|reversal|volatility|volume|divergence），strategyAnalysis 按输入中的战法维度输出；每项仅 { dimension, analysis }，analysis ≤50 字，必须基于【输入摘要】里的【权威技术指标快照】【战法维度权威快照】判断；维度项必须齐全，只有摘要中确实没有该维度数值时才允许 analysis=null；禁止编造数值。
5. assessment/advice/reason 各不超过 80 字；overallAnalysis 不超过 200 字；suggestions 最多 5 条、每条不超过 40 字。
6. 必须覆盖输入持仓的全部股票代码；price/changePct/dataDate 使用用户输入中的权威值，禁止编造。`;
  }

  /**
   * 将四角色各自的单股观点合并回汇总结果 stocks[].roleViews
   * 按股票代码（缺代码时按名称）匹配，把每个成功角色的 stocks[].view 写入 roleViews[key]；
   * 已存在的 roleViews 字段保留，角色观点覆盖同键；模板占位说明（…（白话…））跳过。
   */
  private mergeRoleViewsFromRoles(
    parseResult: Record<string, any>,
    roleResults: { role: { key: string }; trace: AgentTrace; ok: boolean }[],
  ): void {
    const stocks = Array.isArray(parseResult.stocks) ? parseResult.stocks : [];
    if (!stocks.length) return;
    const sources = roleResults
      .filter((r) => r.ok && r.trace.parseResult && Array.isArray(r.trace.parseResult.stocks))
      .map((r) => ({ key: r.role.key, stocks: r.trace.parseResult!.stocks as Record<string, any>[] }));
    if (!sources.length) return;

    for (const stock of stocks) {
      const code = String(stock?.code || '').trim();
      const name = String(stock?.name || '').trim();
      if (!code && !name) continue;
      const views: Record<string, string> = {};
      for (const src of sources) {
        const matched = src.stocks.find(
          (s) => String(s?.code || '').trim() === code || (!code && String(s?.name || '').trim() === name),
        );
        const raw = matched?.view;
        const view = raw != null ? String(raw).trim() : '';
        // 跳过「XX观点摘要（白话）」等模板占位说明，避免透出到前端
        if (!view || view === 'null' || /^[\u4e00-\u9fa5A-Za-z（）·]+（白话[^）]*）$/.test(view)) continue;
        views[src.key] = view;
      }
      if (!Object.keys(views).length) continue;
      const existing = stock.roleViews && typeof stock.roleViews === 'object' ? stock.roleViews : {};
      stock.roleViews = { ...existing, ...views };
    }
  }

  /** 截断过长文本 */
  private truncateText(value: unknown, maxLen: number): string | undefined {
    if (value == null) return undefined;
    const s = String(value).trim();
    if (!s) return undefined;
    return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
  }

  /**
   * 压缩各角色 parseResult，仅保留汇总所需短字段，降低 synth user 体积
   */
  private compactRoleResultForSynth(result: Record<string, any> | null): Record<string, any> | null {
    if (!result || typeof result !== 'object') return null;
    const out: Record<string, any> = {};
    if (result.summary && typeof result.summary === 'object') {
      out.summary = {
        date: result.summary.date,
        totalStocks: result.summary.totalStocks,
      };
    }
    if (result.overallAnalysis != null) {
      out.overallAnalysis = this.truncateText(result.overallAnalysis, 120);
    }
    // P0：汇总步必须真正拿到角色观点（view ≤60 字）与各视角整体看法（overall ≤80 字），
    // 否则「综合四角色」只是口头要求，汇总只能看到代码/名称。
    if (result.overall != null) {
      out.overall = this.truncateText(result.overall, 80);
    }
    if (Array.isArray(result.suggestions)) {
      out.suggestions = result.suggestions
        .slice(0, 5)
        .map((s: unknown) => this.truncateText(s, 40))
        .filter(Boolean);
    }
    if (Array.isArray(result.stocks)) {
      out.stocks = result.stocks.map((s: any) => ({
        code: s?.code,
        name: s?.name,
        // 角色单股观点：并行模式下汇总原本拿不到 view，导致 roleViews 只能靠事后回填
        view: this.truncateText(s?.view, 60),
        assessment: this.truncateText(s?.assessment, 80),
        advice: this.truncateText(s?.advice, 60),
        suggest: s?.suggest,
        dangerLevel: s?.dangerLevel,
        price: s?.price,
        dataDate: s?.dataDate,
      }));
    } else {
      // 角色若返回扁平结构，尽量保留短结论字段
      for (const key of ['assessment', 'advice', 'suggest', 'reason', 'conclusion', 'view']) {
        if (result[key] != null) out[key] = this.truncateText(result[key], 80);
      }
    }
    return out;
  }

  /** 判断模型是否在尝试工具调用而非返回 JSON */
  private looksLikeToolCall(text: string): boolean {
    const t = (text || '').trim();
    if (!t || t.startsWith('{')) return false;
    return /tool_calls|tool_used|DSML|<\/?invoke\b|mx_data\.py|function_call/i.test(t);
  }

  /** 判断文本是否像被截断的 JSON（括号未闭合或以中间字段结尾） */
  private looksLikeTruncatedJson(text: string): boolean {
    const t = (text || '').trim();
    if (!t || !t.includes('{')) return false;
    const openCurly = (t.match(/\{/g) || []).length;
    const closeCurly = (t.match(/\}/g) || []).length;
    if (openCurly > closeCurly) return true;
    const openSquare = (t.match(/\[/g) || []).length;
    const closeSquare = (t.match(/\]/g) || []).length;
    if (openSquare > closeSquare) return true;
    // 以逗号、冒号或未闭合字符串结尾
    if (/[,:]\s*$/.test(t)) return true;
    if (!/\}\s*$/.test(t) && t.startsWith('{')) return true;
    return false;
  }

  /**
   * 用指定大模型直连调用 LLM 并强制解析 JSON（供定时计划等无 智能体依赖场景复用）
   * @param model ai_models 行（需含 apiUrl / apiKey / model / timeout）
   * @returns content 原始返回文本；parsed 解析后的 JSON 对象，解析失败为 null；
   *          usage/llmCallCount/costYuan 为真实调用口径（含重试），供工作流引擎按实际计费
   */
  async runDirectLlmJson(
    model: any,
    systemPrompt: string,
    userInput: string,
    options?: { maxTokens?: number; temperature?: number; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{
    content: string;
    parsed: Record<string, any> | null;
    usage?: LlmUsage;
    llmCallCount: number;
    costYuan: number | null;
  }> {
    const messages: { role: string; content: string }[] = [];
    if (systemPrompt && systemPrompt.trim()) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userInput });
    const timeout = this.resolveCallTimeout(model, options?.timeoutMs);
    const { content, parsed, usage, callCount } = await this.callLlmForJson(model, messages, timeout, options);
    return {
      content,
      parsed: parsed.result,
      usage,
      llmCallCount: Math.max(1, callCount),
      costYuan: this.computeCostYuan(model, usage),
    };
  }

  /**
   * 调用 LLM 并解析 JSON；若误输出工具调用则再强制重试一次
   * finish_reason=length 时不再重试：截断是 max_tokens 上限问题，重试必然还是截断，只会多花一次钱。
   */
  private async callLlmForJson(
    model: any,
    messages: { role: string; content: string }[],
    timeout: number,
    options?: { maxTokens?: number; temperature?: number; signal?: AbortSignal; jsonMode?: boolean },
  ): Promise<{
    content: string;
    usage?: LlmUsage;
    parsed: { result: Record<string, any> | null; status: 'success' | 'failed' };
    callCount: number;
    finishReason?: string;
  }> {
    const first = await this.callLlmWithRetry(model, messages, timeout, options);
    let content = first.content;
    let parsed = this.extractJsonFromText(content);
    if (parsed.status === 'success' && parsed.result) {
      return { content, usage: first.usage, parsed, callCount: first.attempts, finishReason: first.finishReason };
    }

    // 输出被截断：直接返回失败，交给上层给出「max_tokens 不足」的可操作报错
    if (first.finishReason === 'length') {
      return { content, usage: first.usage, parsed, callCount: first.attempts, finishReason: first.finishReason };
    }

    if (this.looksLikeToolCall(content) || parsed.status === 'failed') {
      const retryMessages = [
        ...messages,
        { role: 'assistant', content },
        {
          role: 'user',
          content:
            '你刚才输出了工具调用或非 JSON 内容。本环境不能执行任何工具。请立刻只输出一个合法 JSON 对象，不要 markdown、不要工具标签、不要其它文字。',
        },
      ];
      const second = await this.callLlmWithRetry(model, retryMessages, timeout, options);
      content = second.content;
      parsed = this.extractJsonFromText(content);
      return {
        content,
        usage: second.usage,
        parsed,
        callCount: first.attempts + second.attempts,
        finishReason: second.finishReason,
      };
    }

    return { content, usage: first.usage, parsed, callCount: first.attempts, finishReason: first.finishReason };
  }

  /**
   * 从 LLM 返回文本中提取 JSON
   */
  private extractJsonFromText(text: string): { result: Record<string, any> | null; status: 'success' | 'failed' } {
    const t = (text || '').trim();
    if (!t) return { result: null, status: 'failed' };

    try {
      const direct = JSON.parse(t);
      if (direct && typeof direct === 'object') return { result: direct, status: 'success' };
    } catch {
      // 继续
    }

    const codeMatch = t.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (codeMatch) {
      try {
        const block = JSON.parse(codeMatch[1].trim());
        if (block && typeof block === 'object') return { result: block, status: 'success' };
      } catch {
        // 继续
      }
    }

    const first = t.indexOf('{');
    const last = t.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        const sliced = JSON.parse(t.slice(first, last + 1));
        if (sliced && typeof sliced === 'object') return { result: sliced, status: 'success' };
      } catch {
        // 解析失败
      }
    }

    return { result: null, status: 'failed' };
  }

  /**
   * LLM 调用错误分类
   */
  private classifyLlmError(error: any): string {
    if (error.code === 'ERR_CANCELED' || error.name === 'CanceledError') return '运行已取消';
    if (error.response) {
      const httpStatus = error.response.status;
      if (httpStatus === 401 || httpStatus === 403) return '鉴权失败，请检查 API Key 是否正确';
      if (httpStatus === 404) return '接口地址不存在，请检查 API 地址';
      const detail = error.response.data?.error?.message || error.response.data?.message || '请求失败';
      return `HTTP ${httpStatus}：${detail}`;
    }
    if (error.code === 'ECONNABORTED') return '请求超时，请检查 API 地址或网络';
    if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED' || error.code === 'ERR_INVALID_URL') {
      return '无法连接 API 地址，请检查地址是否可访问';
    }
    // 非网络类异常（如「响应格式异常：未返回有效内容」）不能包装成连接失败，否则会误导排查方向
    return `模型输出异常：${error.message}`;
  }
}

export const aiModeService = new AiModeService();
