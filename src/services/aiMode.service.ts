import { eq, and, isNull, like, desc, inArray, count } from 'drizzle-orm';
import axios from 'axios';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { aiModes, aiModeRuns, aiSkills } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { aiModelService } from './aiModel.service.js';
import type { SaveAiModeDto, RunAiModeDto, AiModeRunResult } from '../types/index.js';

/**
 * AI 模式服务 — 大模型 + Skills 调试台
 * 模式（ai_modes）：可复用的调试配置（名称/说明/系统提示词/绑定技能/启停）
 * 运行（ai_mode_runs）：每次调试调用 LLM 的完整记录（请求/返回/解析结果落库）
 * 技能绑定：ai_modes.skill_ids 存逗号分隔的技能 ID，列表返回时聚合技能名称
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
   * 调试运行：拼装系统提示词（自定义提示词 + 绑定技能内容）→ 调用 LLM → 解析 → 落库
   * @returns 运行记录 + 请求日志 + 返回日志 + 解析结果（前端直接展示）
   */
  async run(id: number, dto: RunAiModeDto): Promise<AiModeRunResult> {
    const db = getDb();
    const mode = await this.getById(id);
    if (!mode) throw new Error('AI 模式不存在');
    if (!mode.enabled) throw new Error('该 AI 模式已停用，请先启用');

    // 1. 解析模型配置（真实 apiKey）
    const model = await aiModelService.getById(dto.modelId);
    if (!model) throw new Error('AI 模型不存在');
    if (!model.apiUrl) throw new Error('模型配置不完整：API 地址未填写');
    if (!model.apiKey) throw new Error('模型配置不完整：API Key 未填写');
    if (!model.model) throw new Error('模型配置不完整：模型名未填写');

    // 2. 技能范围：优先使用调试台临时覆盖，缺省用模式绑定
    const skillIds = dto.skillIds && dto.skillIds.length
      ? dto.skillIds
      : (mode.skillIds || '').split(',').filter(Boolean).map(Number);
    const skills = skillIds.length
      ? await db.select().from(aiSkills).where(inArray(aiSkills.id, skillIds))
      : [];

    // 3. 拼装 system 消息：自定义系统提示词（可空） + 各技能内容（带分隔头）
    const systemPrompt = (dto.systemPrompt !== undefined ? dto.systemPrompt : mode.systemPrompt || '')?.trim() || '';
    const parts: string[] = [];
    if (systemPrompt) parts.push(systemPrompt);
    for (const skill of skills) {
      parts.push(`=== ${skill.skillName}（${skill.skillKey}）===\n${skill.content || ''}`);
    }
    const systemContent = parts.join('\n\n');

    const messages: { role: string; content: string }[] = [];
    if (systemContent.trim()) messages.push({ role: 'system', content: systemContent });
    messages.push({ role: 'user', content: dto.input });

    // 4. 调用 LLM（OpenAI 兼容协议）
    // 注意：完整请求体较大（含多技能全文 + 长输出），DeepSeek 处理耗时可能超过 30s，
    // 因此调试运行超时放宽至最多 120s，避免大请求被 10s 默认超时误杀
    const timeout = Math.min(model.timeout || 60000, 120000);
    const requestLog = JSON.stringify(
      { apiUrl: model.apiUrl, model: model.model, timeout, messages },
      null,
      2
    );
    const startedAt = Date.now();
    let responseLog = '';
    let status: 'success' | 'error' = 'success';
    let errorMessage: string | null = null;
    let parseStatus: 'none' | 'success' | 'failed' = 'none';
    let parseResult: Record<string, any> | null = null;

    try {
      const response = await axios.post(
        model.apiUrl,
        {
          model: model.model,
          messages,
          temperature: 0.1,
          // 输出上限放宽：多持仓股完整 JSON（含每只的评估/建议/技能查询）可能超过 3000 tokens，
          // 2000 会导致输出被截断、JSON 解析失败
          max_tokens: 6000,
        },
        {
          headers: {
            'Authorization': `Bearer ${model.apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout,
        }
      );
      responseLog = response.data?.choices?.[0]?.message?.content || '';
      if (!responseLog) throw new Error('响应格式异常：未返回有效内容');

      // 5. 从返回文本提取 JSON
      const parsed = this.extractJsonFromText(responseLog);
      parseResult = parsed.result;
      parseStatus = parsed.status;
    } catch (error: any) {
      status = 'error';
      errorMessage = this.classifyLlmError(error);
      logger.warn(`AI 模式调试运行失败: modeId=${id}, model=${model.modelName}, error=${errorMessage}`);
    }

    const durationMs = Date.now() - startedAt;

    // 6. 落库运行记录（成功/失败都记录，便于回看）
    const insertResult = await db
      .insert(aiModeRuns)
      .values({
        uuid: generateUuid(),
        modeId: id,
        modelId: model.id,
        modelName: model.modelName,
        inputContent: dto.input,
        requestLog,
        responseLog,
        parseResult: parseResult ? JSON.stringify(parseResult) : null,
        parseStatus,
        status,
        errorMessage,
        durationMs,
      })
      .$returningId();
    const run = await this.getRunById(insertResult[0]?.id);

    return {
      run,
      requestLog,
      responseLog,
      parseResult,
      parseStatus,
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

  /**
   * 从 LLM 返回文本中提取 JSON
   * 尝试顺序：直接解析 → ```json 代码块 → 截取首个 { 至最后一个 }
   */
  private extractJsonFromText(text: string): { result: Record<string, any> | null; status: 'success' | 'failed' } {
    const t = (text || '').trim();
    if (!t) return { result: null, status: 'failed' };

    // ① 直接解析
    try {
      const direct = JSON.parse(t);
      if (direct && typeof direct === 'object') return { result: direct, status: 'success' };
    } catch {
      // 继续尝试下一种
    }

    // ② 匹配 ```json ... ``` 代码块
    const codeMatch = t.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (codeMatch) {
      try {
        const block = JSON.parse(codeMatch[1].trim());
        if (block && typeof block === 'object') return { result: block, status: 'success' };
      } catch {
        // 继续尝试下一种
      }
    }

    // ③ 截取首个 { 至最后一个 }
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
   * LLM 调用错误分类，输出可排查的友好信息（与 aiModel.testModel 规则一致）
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
