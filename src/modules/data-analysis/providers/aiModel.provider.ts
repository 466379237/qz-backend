import { eq, and, isNull } from 'drizzle-orm';
import axios from 'axios';
import { generateUuid } from '../../../utils/uuid.js';
import { getDb } from '../../../config/database.js';
import { aiModels } from '../../../db/schema.js';
import { logger } from '../../../utils/logger.js';
import { startLlmCall } from '../../../services/llmCallLog.service.js';
import type { SaveAiModelDto } from '../../../types/index.js';

/**
 * AI 大模型配置服务 — 多模型管理
 * 规则：
 *  - 新增：首个模型自动设为默认（is_default=true），保证系统始终有默认模型可用
 *  - 默认模型互斥：setDefault 先清后设，全局至多一个 is_default=true
 *  - 默认模型禁止停用/删除（避免运行时无默认模型可用）
 *  - 编辑时 apiKey 传空字符串表示不修改原 Key（避免前端回填明文 Key）
 *  - 列表返回时 apiKey 脱敏展示
 */
export class AiModelService {
  /**
   * 查询模型列表（未软删除），按创建时间排序
   */
  async getList() {
    const db = getDb();
    const list = await db
      .select()
      .from(aiModels)
      .where(isNull(aiModels.deletedAt))
      .orderBy(aiModels.createdAt);
    // API Key 脱敏：仅返回前 6 位 + 掩码，避免明文泄露
    return list.map((item) => ({ ...item, apiKey: this.maskApiKey(item.apiKey) }));
  }

  /**
   * 新增模型：首个模型自动设为默认
   */
  async create(data: SaveAiModelDto) {
    const db = getDb();
    const countResult = await db
      .select({ id: aiModels.id })
      .from(aiModels)
      .where(isNull(aiModels.deletedAt))
      .limit(1);
    // 没有任何有效模型时，首个模型自动成为默认模型
    const isFirst = countResult.length === 0;

    const result = await db
      .insert(aiModels)
      .values({
        uuid: generateUuid(),
        modelName: data.modelName!,
        apiUrl: data.apiUrl!,
        apiKey: data.apiKey || '',
        model: data.model!,
        timeout: data.timeout || 10000,
        // decimal 列在 drizzle 类型中为 string，DTO 传 number 需转换
        priceInput: data.priceInput != null ? String(data.priceInput) : null,
        priceOutput: data.priceOutput != null ? String(data.priceOutput) : null,
        remark: data.remark || null,
        enabled: data.enabled !== undefined ? data.enabled : true,
        isDefault: isFirst,
      })
      .$returningId();

    const modelId = result[0]?.id;
    logger.info(`AI 模型已创建: id=${modelId}, modelName=${data.modelName}${isFirst ? '（首个，设为默认）' : ''}`);
    return this.getById(modelId);
  }

  /**
   * 更新模型：apiKey 传空字符串表示不修改原 Key
   */
  async update(id: number, data: SaveAiModelDto) {
    const db = getDb();
    const model = await this.getById(id);
    if (!model) throw new Error('AI 模型不存在');

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.modelName !== undefined) updateData.modelName = data.modelName;
    if (data.apiUrl !== undefined) updateData.apiUrl = data.apiUrl;
    // 编辑时 Key 不回填：留空/空串 = 保持原 Key 不变
    if (data.apiKey !== undefined && data.apiKey !== '') updateData.apiKey = data.apiKey;
    if (data.model !== undefined) updateData.model = data.model;
    if (data.timeout !== undefined) updateData.timeout = data.timeout;
    if (data.priceInput !== undefined) updateData.priceInput = data.priceInput;
    if (data.priceOutput !== undefined) updateData.priceOutput = data.priceOutput;
    if (data.remark !== undefined) updateData.remark = data.remark;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;

    await db.update(aiModels).set(updateData).where(eq(aiModels.id, id));
    logger.info(`AI 模型已更新: id=${id}`);
    return this.getById(id);
  }

  /**
   * 切换启用状态（默认模型禁止停用）
   */
  async toggleEnabled(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(aiModels)
      .where(and(eq(aiModels.id, id), isNull(aiModels.deletedAt)))
      .limit(1);
    if (!result[0]) return null;
    if (result[0].isDefault) throw new Error('默认模型不可停用，请先切换默认模型');
    const newEnabled = !result[0].enabled;
    await db
      .update(aiModels)
      .set({ enabled: newEnabled, updatedAt: new Date() })
      .where(eq(aiModels.id, id));
    return newEnabled;
  }

  /**
   * 设置默认模型：先清除全部默认标记，再设置目标模型（保证至多一个默认）
   * 校验：目标模型必须处于启用状态，避免出现「停用的默认模型」
   */
  async setDefault(id: number) {
    const db = getDb();
    const model = await this.getById(id);
    if (!model) throw new Error('AI 模型不存在');
    if (!model.enabled) throw new Error('请先启用该模型，再设为默认');
    // 事务保证互斥
    await db.transaction(async (tx) => {
      await tx.update(aiModels).set({ isDefault: false }).where(eq(aiModels.isDefault, true));
      await tx.update(aiModels).set({ isDefault: true, updatedAt: new Date() }).where(eq(aiModels.id, id));
    });
    logger.info(`默认模型已切换: id=${id}, modelName=${model.modelName}`);
    return true;
  }

  /**
   * 软删除模型（默认模型禁止删除）
   */
  async delete(id: number) {
    const db = getDb();
    const model = await this.getById(id);
    if (!model) return;
    if (model.isDefault) throw new Error('默认模型不可删除，请先切换默认模型');
    await db
      .update(aiModels)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(aiModels.id, id));
    logger.info(`AI 模型已删除（软删除）: id=${id}`);
  }

  /**
   * 按 id 查询模型（未软删除），返回完整 Key（供运行时调用使用）
   */
  async getById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(aiModels)
      .where(and(eq(aiModels.id, id), isNull(aiModels.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 查询默认且启用的模型（供 LLM 调用运行时使用）
   * 优先取 is_default=true，其次取第一个启用模型，均无则返回 null
   */
  async getDefaultEnabled() {
    const db = getDb();
    const list = await db
      .select()
      .from(aiModels)
      .where(and(isNull(aiModels.deletedAt), eq(aiModels.enabled, true)))
      .orderBy(aiModels.createdAt);
    return list.find((m) => m.isDefault) || list[0] || null;
  }

  /**
   * 测试模型连通性：向该模型 API 真实发送一条固定测试消息，验证配置是否可用
   * 无副作用：不修改任何配置/状态，对停用/默认模型均可测试
   * @returns 模型回复摘要 { reply }
   */
  async testModel(id: number) {
    const model = await this.getById(id);
    if (!model) throw new Error('AI 模型不存在');
    // 字段完整性校验，缺哪个提示哪个
    if (!model.apiUrl) throw new Error('配置不完整：API 地址未填写');
    if (!model.apiKey) throw new Error('配置不完整：API Key 未填写');
    if (!model.model) throw new Error('配置不完整：模型名未填写');

    const requestBody = {
      model: model.model,
      messages: [{ role: 'user', content: '请回复：连接正常' }],
      max_tokens: 20,
      temperature: 0,
    };
    const log = startLlmCall({
      scene: 'MODEL_TEST',
      model: model.model,
      apiUrl: model.apiUrl,
      request: requestBody,
    });
    try {
      const response = await axios.post(
        model.apiUrl,
        requestBody,
        {
          headers: {
            'Authorization': `Bearer ${model.apiKey}`,
            'Content-Type': 'application/json',
          },
          // 测试最多等 15s，避免配置超时过大时页面长时间无响应
          timeout: Math.min(model.timeout || 10000, 15000),
        }
      );
      const reply = response.data?.choices?.[0]?.message?.content;
      if (!reply) throw new Error('响应格式异常：未返回有效内容');
      log.success({ httpStatus: response.status, response: response.data });
      logger.info(`AI 模型测试成功: id=${id}, modelName=${model.modelName}`);
      return { reply: reply.slice(0, 100) };
    } catch (error: any) {
      log.failure(error);
      logger.warn(`AI 模型测试失败: id=${id}, modelName=${model.modelName}, error=${error.message}`);
      // 按错误类型归类，输出可排查的友好信息
      if (error.response) {
        const status = error.response.status;
        if (status === 401 || status === 403) {
          throw new Error('鉴权失败，请检查 API Key 是否正确');
        }
        if (status === 404) {
          throw new Error('接口地址不存在，请检查 API 地址');
        }
        const detail = error.response.data?.error?.message || error.response.data?.message || '请求失败';
        throw new Error(`HTTP ${status}：${detail}`);
      }
      if (error.code === 'ECONNABORTED') {
        throw new Error('请求超时，请检查 API 地址或网络');
      }
      if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED' || error.code === 'ERR_INVALID_URL') {
        throw new Error('无法连接 API 地址，请检查地址是否可访问');
      }
      throw new Error(`无法连接 API 地址：${error.message}`);
    }
  }

  /**
   * API Key 脱敏：保留前 6 位，其余以 * 掩码（空 Key 原样返回）
   */
  private maskApiKey(key: string): string {
    if (!key) return '';
    if (key.length <= 6) return '******';
    return `${key.slice(0, 6)}${'*'.repeat(Math.min(key.length - 6, 8))}`;
  }
}

export const aiModelService = new AiModelService();
