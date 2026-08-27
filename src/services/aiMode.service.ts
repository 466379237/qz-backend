import { eq, and, isNull, like, desc, inArray, count } from 'drizzle-orm';
import axios from 'axios';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { aiModes, aiModeRuns, aiSkills } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { aiModelService } from './aiModel.service.js';
import { hotspotSnapshotService } from './hotspotSnapshot.service.js';
import type { SaveAiModeDto, RunAiModeDto, AiModeRunResult } from '../types/index.js';

/** 多 Agent 角色配置 */
interface AgentRoleConfig {
  key: string;
  name: string;
  systemPrompt: string;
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
}

/**
 * AI 模式服务 — 大模型 + Skills 调试台
 * 模式（ai_modes）：可复用的调试配置（名称/说明/系统提示词/绑定技能/启停）
 * 运行（ai_mode_runs）：每次调试调用 LLM 的完整记录（请求/返回/解析结果落库）
 * 技能绑定：ai_modes.skill_ids 存逗号分隔的技能 ID，列表返回时聚合技能名称
 * run_mode=multi_agent 时：四角色并行 + 汇总串行（真多 Agent）
 */
export class AiModeService {
  /**
   * 查询模式列表（未软删除），支持按名称关键词过滤
   * 返回时聚合绑定技能详情（id/skillName/skillKey）
   */
  async getList(params: { keyword?: string } = {}) {
    const db = getDb();
    const conditions = [isNull(aiModes.deletedAt)];
    if (params.keyword) {
      conditions.push(like(aiModes.modeName, `%${params.keyword}%`) as any);
    }
    const list = await db
      .select()
      .from(aiModes)
      .where(and(...conditions))
      .orderBy(aiModes.createdAt);
    return this.attachSkills(list);
  }

  /**
   * 按 id 查询模式（未软删除），返回原始行（skillIds 为逗号分隔字符串）
   */
  async getById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(aiModes)
      .where(and(eq(aiModes.id, id), isNull(aiModes.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 新增模式
   */
  async create(data: SaveAiModeDto) {
    const db = getDb();
    const result = await db
      .insert(aiModes)
      .values({
        uuid: generateUuid(),
        modeName: data.modeName!,
        description: data.description || null,
        systemPrompt: data.systemPrompt || null,
        skillIds: this.toSkillIds(data.skillIds),
        enabled: data.enabled !== undefined ? data.enabled : true,
        runMode: data.runMode || 'single',
        agentConfig: data.agentConfig || null,
      })
      .$returningId();
    const modeId = result[0]?.id;
    logger.info(`AI 模式已创建: id=${modeId}, modeName=${data.modeName}`);
    return this.getById(modeId);
  }

  /**
   * 更新模式
   */
  async update(id: number, data: SaveAiModeDto) {
    const db = getDb();
    const mode = await this.getById(id);
    if (!mode) throw new Error('AI 模式不存在');

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.modeName !== undefined) updateData.modeName = data.modeName;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.systemPrompt !== undefined) updateData.systemPrompt = data.systemPrompt;
    if (data.skillIds !== undefined) updateData.skillIds = this.toSkillIds(data.skillIds);
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    if (data.runMode !== undefined) updateData.runMode = data.runMode;
    if (data.agentConfig !== undefined) updateData.agentConfig = data.agentConfig;

    await db.update(aiModes).set(updateData).where(eq(aiModes.id, id));
    logger.info(`AI 模式已更新: id=${id}`);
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
    logger.info(`AI 模式已删除（软删除）: id=${id}`);
  }

  /**
   * 调试运行入口：按 run_mode 分流单次 / 真多 Agent
   */
  async run(id: number, dto: RunAiModeDto): Promise<AiModeRunResult> {
    const mode = await this.getById(id);
    if (!mode) throw new Error('AI 模式不存在');
    if (!mode.enabled) throw new Error('该 AI 模式已停用，请先启用');

    const model = await aiModelService.getById(dto.modelId);
    if (!model) throw new Error('AI 模型不存在');
    if (!model.apiUrl) throw new Error('模型配置不完整：API 地址未填写');
    if (!model.apiKey) throw new Error('模型配置不完整：API Key 未填写');
    if (!model.model) throw new Error('模型配置不完整：模型名未填写');

    if ((mode as any).runMode === 'multi_agent') {
      return this.runMultiAgent(mode, model, dto);
    }
    return this.runSingle(mode, model, dto);
  }

  /**
   * 单次调用（原逻辑）
   */
  private async runSingle(mode: any, model: any, dto: RunAiModeDto): Promise<AiModeRunResult> {
    const db = getDb();
    const skills = await this.resolveSkills(mode, dto);
    const systemPrompt = (dto.systemPrompt !== undefined ? dto.systemPrompt : mode.systemPrompt || '')?.trim() || '';
    const systemContent = this.buildSystemContent(systemPrompt, skills);
    // 热点风向：管线不执行 mx 脚本，注入落盘权威快照，避免模型用过期知识编造条数/涨跌幅
    const userInput = !dto.skipSnapshotEnrich
      && hotspotSnapshotService.isHotspotMode(mode.modeName)
      ? hotspotSnapshotService.enrichUserInput(dto.input)
      : dto.input;
    const messages: { role: string; content: string }[] = [];
    if (systemContent.trim()) messages.push({ role: 'system', content: systemContent });
    messages.push({ role: 'user', content: userInput });

    const timeout = Math.min(model.timeout || 60000, 120000);
    const requestLog = JSON.stringify(
      { runMode: 'single', apiUrl: model.apiUrl, model: model.model, timeout, messages },
      null,
      2,
    );
    const startedAt = Date.now();
    let responseLog = '';
    let status: 'success' | 'error' = 'success';
    let errorMessage: string | null = null;
    let parseStatus: 'none' | 'success' | 'failed' = 'none';
    let parseResult: Record<string, any> | null = null;

    try {
      const llm = await this.callLlm(model, messages, timeout);
      responseLog = llm.content;
      const parsed = this.extractJsonFromText(responseLog);
      parseResult = parsed.result;
      parseStatus = parsed.status;
    } catch (error: any) {
      status = 'error';
      errorMessage = this.classifyLlmError(error);
      logger.warn(`AI 模式调试运行失败: modeId=${mode.id}, model=${model.modelName}, error=${errorMessage}`);
    }

    const durationMs = Date.now() - startedAt;
    return this.persistRun({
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
    });
  }

  /**
   * 真多 Agent：四角色并行 + 汇总串行
   * 说明：当前管线不执行技能脚本；若把 mx-data 等工具说明塞进 system，模型会输出 tool_calls 而非 JSON。
   */
  private async runMultiAgent(mode: any, model: any, dto: RunAiModeDto): Promise<AiModeRunResult> {
    const roles = this.parseAgentRoles(mode.agentConfig);
    if (roles.length !== 4) {
      throw new Error('多Agent模式需配置恰好 4 个角色（agent_config.roles）');
    }

    const noToolConstraint = this.buildMultiAgentNoToolConstraint();
    const timeout = Math.min(model.timeout || 60000, 120000);
    const startedAt = Date.now();
    const agentTraces: AgentTrace[] = [];
    const requestSteps: any[] = [];

    // 1. 四角色并行
    const roleResults = await Promise.all(
      roles.map(async (role) => {
        const systemContent = [role.systemPrompt.trim(), noToolConstraint].filter(Boolean).join('\n\n');
        const messages: { role: string; content: string }[] = [];
        if (systemContent) messages.push({ role: 'system', content: systemContent });
        messages.push({ role: 'user', content: dto.input });
        requestSteps.push({
          role: role.key,
          name: role.name,
          apiUrl: model.apiUrl,
          model: model.model,
          timeout,
          messagePreview: {
            systemLen: systemContent.length,
            userLen: dto.input.length,
          },
        });

        const stepStarted = Date.now();
        try {
          const { content, parsed } = await this.callLlmForJson(model, messages, timeout);
          const ok = parsed.status === 'success' && !!parsed.result;
          const trace: AgentTrace = {
            role: role.key,
            name: role.name,
            status: 'success',
            durationMs: Date.now() - stepStarted,
            parseStatus: parsed.status,
            parseResult: parsed.result,
            responseLog: content,
          };
          agentTraces.push(trace);
          return { role, trace, ok };
        } catch (error: any) {
          const trace: AgentTrace = {
            role: role.key,
            name: role.name,
            status: 'error',
            durationMs: Date.now() - stepStarted,
            parseStatus: 'none',
            parseResult: null,
            responseLog: '',
            errorMessage: this.classifyLlmError(error),
          };
          agentTraces.push(trace);
          return { role, trace, ok: false };
        }
      }),
    );

    // 保证 traces 按 roles 顺序
    agentTraces.sort((a, b) => roles.findIndex((r) => r.key === a.role) - roles.findIndex((r) => r.key === b.role));

    const okRoleResults = roleResults.filter((r) => r.ok);
    if (!okRoleResults.length) {
      const failedRole = roleResults.find((r) => !r.ok) || roleResults[0];
      const msg =
        failedRole.trace.errorMessage ||
        `角色「${failedRole.role.name}」分析失败或未返回有效 JSON`;
      logger.warn(`多Agent角色阶段全部失败: modeId=${mode.id}, role=${failedRole.role.key}, error=${msg}`);
      const requestLog = JSON.stringify({ runMode: 'multi_agent', steps: requestSteps }, null, 2);
      return this.persistRun({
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
      });
    }

    if (okRoleResults.length < roleResults.length) {
      const failedNames = roleResults.filter((r) => !r.ok).map((r) => r.role.name).join('、');
      logger.warn(`多Agent部分角色失败，将用成功角色继续汇总: modeId=${mode.id}, failed=${failedNames}`);
    }

    // 2. 汇总 Agent（不注入技能工具说明；压缩角色载荷 + 短 JSON 约束，避免输出截断）
    const synthPrompt =
      (dto.systemPrompt !== undefined ? dto.systemPrompt : mode.systemPrompt || '')?.trim() || '';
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
    const synthUser = `${dto.input}\n\n## 四角色分析结果（已压缩）\n${JSON.stringify(rolePayload)}\n\n说明：ok=false 的角色可忽略其 result，综合其余角色给出结论。必须覆盖输入中全部股票代码。`;
    const synthMessages: { role: string; content: string }[] = [];
    if (synthSystem) synthMessages.push({ role: 'system', content: synthSystem });
    synthMessages.push({ role: 'user', content: synthUser });
    // 汇总输出股票多时易触顶，单独提高 max_tokens
    const synthMaxTokens = 16384;
    requestSteps.push({
      role: 'synth',
      name: '汇总',
      apiUrl: model.apiUrl,
      model: model.model,
      timeout,
      maxTokens: synthMaxTokens,
      messagePreview: { systemLen: synthSystem.length, userLen: synthUser.length },
    });

    let responseLog = '';
    let status: 'success' | 'error' = 'success';
    let errorMessage: string | null = null;
    let parseStatus: 'none' | 'success' | 'failed' = 'none';
    let parseResult: Record<string, any> | null = null;

    const synthStarted = Date.now();
    try {
      const { content, parsed } = await this.callLlmForJson(model, synthMessages, timeout, {
        maxTokens: synthMaxTokens,
      });
      responseLog = content;
      parseStatus = parsed.status;
      parseResult = parsed.result
        ? { ...parsed.result, agentTraces: [...agentTraces, {
            role: 'synth',
            name: '汇总',
            status: 'success' as const,
            durationMs: Date.now() - synthStarted,
            parseStatus: parsed.status,
            parseResult: parsed.result,
            responseLog,
          }] }
        : { agentTraces: [...agentTraces, {
            role: 'synth',
            name: '汇总',
            status: 'success' as const,
            durationMs: Date.now() - synthStarted,
            parseStatus: parsed.status,
            parseResult: null,
            responseLog,
          }] };
      if (parsed.status !== 'success') {
        status = 'error';
        errorMessage = this.looksLikeTruncatedJson(responseLog)
          ? '汇总输出疑似被截断（持仓过多或 max_tokens 不足），请重试或减少单次复盘股票数'
          : '汇总Agent未返回有效 JSON';
      }
    } catch (error: any) {
      status = 'error';
      errorMessage = this.classifyLlmError(error);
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

    const requestLog = JSON.stringify({ runMode: 'multi_agent', steps: requestSteps }, null, 2);
    return this.persistRun({
      modeId: mode.id,
      model,
      input: dto.input,
      requestLog,
      responseLog,
      parseResult,
      parseStatus: status === 'success' ? parseStatus : (parseStatus === 'success' ? parseStatus : 'failed'),
      status,
      errorMessage,
      durationMs: Date.now() - startedAt,
    });
  }

  /** 解析 agent_config.roles */
  private parseAgentRoles(raw: string | null | undefined): AgentRoleConfig[] {
    if (!raw) return [];
    try {
      const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const roles = Array.isArray(cfg?.roles) ? cfg.roles : [];
      return roles
        .filter((r: any) => r?.key && r?.name && r?.systemPrompt)
        .map((r: any) => ({
          key: String(r.key),
          name: String(r.name),
          systemPrompt: String(r.systemPrompt),
        }));
    } catch {
      return [];
    }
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
   */
  private async callLlm(
    model: any,
    messages: { role: string; content: string }[],
    timeout: number,
    options?: { maxTokens?: number },
  ): Promise<{ content: string }> {
    const maxTokens = options?.maxTokens && options.maxTokens > 0 ? options.maxTokens : 6000;
    const response = await axios.post(
      model.apiUrl,
      {
        model: model.model,
        messages,
        temperature: 0.1,
        max_tokens: maxTokens,
      },
      {
        headers: {
          Authorization: `Bearer ${model.apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout,
      },
    );
    const content = response.data?.choices?.[0]?.message?.content || '';
    if (!content) throw new Error('响应格式异常：未返回有效内容');
    return { content };
  }

  /** 落库并返回统一结果 */
  private async persistRun(params: {
    modeId: number;
    model: any;
    input: string;
    requestLog: string;
    responseLog: string;
    parseResult: Record<string, any> | null;
    parseStatus: string;
    status: 'success' | 'error';
    errorMessage: string | null;
    durationMs: number;
  }): Promise<AiModeRunResult> {
    const db = getDb();
    const insertResult = await db
      .insert(aiModeRuns)
      .values({
        uuid: generateUuid(),
        modeId: params.modeId,
        modelId: params.model.id,
        modelName: params.model.modelName,
        inputContent: params.input,
        requestLog: params.requestLog,
        responseLog: params.responseLog,
        parseResult: params.parseResult ? JSON.stringify(params.parseResult) : null,
        parseStatus: params.parseStatus,
        status: params.status,
        errorMessage: params.errorMessage,
        durationMs: params.durationMs,
      })
      .$returningId();
    const run = await this.getRunById(insertResult[0]?.id);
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
      db
        .select()
        .from(aiModeRuns)
        .where(where)
        .orderBy(desc(aiModeRuns.createdAt))
        .limit(pageSize)
        .offset((page - 1) * pageSize),
    ]);
    return { list, total: Number(totalResult[0]?.total || 0) };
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
   */
  private async attachSkills(modes: any[]) {
    if (!modes.length) return modes;
    const ids = new Set<number>();
    modes.forEach((m) => {
      (m.skillIds || '').split(',').filter(Boolean).forEach((s: string) => ids.add(parseInt(s, 10)));
    });
    if (!ids.size) return modes;

    const db = getDb();
    const skills = await db.select().from(aiSkills).where(inArray(aiSkills.id, Array.from(ids)));
    const skillMap = new Map(skills.map((s) => [s.id, s]));

    return modes.map((m) => {
      const modeSkillIds = (m.skillIds || '').split(',').filter(Boolean).map(Number);
      return {
        ...m,
        skills: modeSkillIds
          .filter((skillId) => skillMap.has(skillId))
          .map((skillId) => {
            const skill = skillMap.get(skillId)!;
            return { id: skillId, skillName: skill.skillName, skillKey: skill.skillKey };
          }),
      };
    });
  }

  /**
   * 技能 ID 数组转逗号分隔字符串（空数组存 null）
   */
  private toSkillIds(skillIds?: number[]): string | null {
    if (!skillIds || !skillIds.length) return null;
    return skillIds.join(',');
  }

  /** 多 Agent 运行约束：禁止工具调用，强制只出 JSON */
  private buildMultiAgentNoToolConstraint(): string {
    return `## 运行约束（必须遵守）
1. 当前环境不支持技能/工具调用；禁止输出 tool_calls、tool_used、DSML、函数调用、XML/标签或解释性散文。
2. 只输出一个完整合法 JSON 对象（不要 markdown 代码围栏）。
3. 缺少权威行情/财务数字时，在对应文字字段说明「暂无权威数据」，严禁编造具体数值。`;
  }

  /** 汇总 Agent 短 JSON 约束：降低持仓多时输出截断概率 */
  private buildSynthCompactConstraint(): string {
    return `## 汇总输出约束（必须遵守）
1. 只输出一个完整合法 JSON 对象（不要 markdown 代码围栏）。
2. 顶层字段仅限：summary、stocks、overallAnalysis、suggestions。
3. stocks[] 每项仅含：code、name、assessment、advice、suggest、reason、dangerLevel、price、changePct、dataDate；禁止 roleViews、skillQueries、sectorAnalysis、trendAnalysis、mainForceAnalysis 等长字段。
4. assessment/advice/reason 各不超过 80 字；overallAnalysis 不超过 200 字；suggestions 最多 5 条、每条不超过 40 字。
5. 必须覆盖输入持仓的全部股票代码；price/changePct/dataDate 使用用户输入中的权威值，禁止编造。`;
  }

  /** 截断过长文本 */
  private truncateText(value: unknown, maxLen: number): string | undefined {
    if (value == null) return undefined;
    const s = String(value).trim();
    if (!s) return undefined;
    return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
  }

  /**
   * 压缩四角色 parseResult，仅保留汇总所需短字段，降低 synth user 体积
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
   * 用指定大模型直连调用 LLM 并强制解析 JSON（供定时计划等无 AI 模式依赖场景复用）
   * @param model ai_models 行（需含 apiUrl / apiKey / model / timeout）
   * @returns content 原始返回文本；parsed 解析后的 JSON 对象，解析失败为 null
   */
  async runDirectLlmJson(
    model: any,
    systemPrompt: string,
    userInput: string,
    options?: { maxTokens?: number },
  ): Promise<{ content: string; parsed: Record<string, any> | null }> {
    const messages: { role: string; content: string }[] = [];
    if (systemPrompt && systemPrompt.trim()) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userInput });
    const timeout = Math.min(model.timeout || 60000, 120000);
    const { content, parsed } = await this.callLlmForJson(model, messages, timeout, options);
    return { content, parsed: parsed.result };
  }

  /**
   * 调用 LLM 并解析 JSON；若误输出工具调用则再强制重试一次
   */
  private async callLlmForJson(
    model: any,
    messages: { role: string; content: string }[],
    timeout: number,
    options?: { maxTokens?: number },
  ): Promise<{ content: string; parsed: { result: Record<string, any> | null; status: 'success' | 'failed' } }> {
    const first = await this.callLlm(model, messages, timeout, options);
    let content = first.content;
    let parsed = this.extractJsonFromText(content);
    if (parsed.status === 'success' && parsed.result) {
      return { content, parsed };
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
      const second = await this.callLlm(model, retryMessages, timeout, options);
      content = second.content;
      parsed = this.extractJsonFromText(content);
    }

    return { content, parsed };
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
    return `无法连接 API 地址：${error.message}`;
  }
}

export const aiModeService = new AiModeService();
