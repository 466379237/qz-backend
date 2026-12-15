import { eq, and, isNull } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { sysConfigs, aiModes, aiModels } from '../db/schema.js';
import type { SaveSysConfigDto } from '../types/index.js';

/** 复盘管理选用的 智能体配置键（值为 ai_modes.id） */
export const REVIEW_AI_MODE_CONFIG_KEY = 'review_ai_mode_id';

/** 热点风向选用的 智能体配置键（值为 ai_modes.id） */
export const HOTSPOT_AI_MODE_CONFIG_KEY = 'hotspot_ai_mode_id';

/** 热点风向选用的大模型配置键（值为 ai_models.id；空=全局默认） */
export const HOTSPOT_AI_MODEL_CONFIG_KEY = 'hotspot_ai_model_id';

/** 周分析选用的 智能体配置键（值为 ai_modes.id） */
export const WEEKLY_ANALYSIS_AI_MODE_CONFIG_KEY = 'weekly_analysis_ai_mode_id';

/** 周分析选用的大模型配置键（值为 ai_models.id；空=全局默认） */
export const WEEKLY_ANALYSIS_AI_MODEL_CONFIG_KEY = 'weekly_analysis_ai_model_id';

/** 股票测评选用的 智能体配置键（值为 ai_modes.id） */
export const STOCK_EVAL_AI_MODE_CONFIG_KEY = 'stock_eval_ai_mode_id';

/** 股票测评选用的大模型配置键（值为 ai_models.id；空=全局默认） */
export const STOCK_EVAL_AI_MODEL_CONFIG_KEY = 'stock_eval_ai_model_id';

/** 股票 智能体（复盘 / 测评共用，值为 ai_modes.id） */
export const STOCK_AI_MODE_CONFIG_KEY = 'stock_ai_mode_id';

/** ETF 复盘 智能体（值为 ai_modes.id；空则回退股票智能体） */
export const ETF_AI_MODE_CONFIG_KEY = 'etf_ai_mode_id';

/** 可转债复盘 智能体（值为 ai_modes.id；空则回退股票智能体） */
export const CB_AI_MODE_CONFIG_KEY = 'cb_ai_mode_id';

/** 关注股购入检查 智能体（值为 ai_modes.id） */
export const WATCHLIST_PURCHASE_AI_MODE_CONFIG_KEY = 'watchlist_purchase_ai_mode_id';

/** 关注股购入检查 AI 模型（值为 ai_models.id；空=全局默认） */
export const WATCHLIST_PURCHASE_AI_MODEL_CONFIG_KEY = 'watchlist_purchase_ai_model_id';

/** 渠道商持仓检查 智能体（值为 ai_modes.id；空则回退股票智能体） */
export const CHANNEL_HOLDING_AI_MODE_CONFIG_KEY = 'channel_holding_ai_mode_id';

/** 渠道商持仓检查 AI 模型（值为 ai_models.id；空=全局默认） */
export const CHANNEL_HOLDING_AI_MODEL_CONFIG_KEY = 'channel_holding_ai_model_id';

/** 关注事件 智能体（值为 ai_modes.id） */
export const EVENT_AI_MODE_CONFIG_KEY = 'event_ai_mode_id';

/** 关注事件 AI 模型（值为 ai_models.id；空=全局默认） */
export const EVENT_AI_MODEL_CONFIG_KEY = 'event_ai_model_id';

/** 聊天窗口 智能体（值为 ai_modes.id；空则回退股票智能体） */
export const CHAT_AI_MODE_CONFIG_KEY = 'chat_ai_mode_id';

/** 聊天窗口 AI 模型（值为 ai_models.id；空则跟随智能体或全局默认） */
export const CHAT_AI_MODEL_CONFIG_KEY = 'chat_ai_model_id';

/** 单请求四角色总开关（默认关闭；仅 multi_agent 且 agent_config.executionMode 非 parallel_roles 时生效） */
export const AI_MODE_SINGLE_PASS_ENABLED_CONFIG_KEY = 'ai_mode_single_pass_enabled';

/** 单请求四角色灰度用户白名单（逗号分隔用户 id；* = 全量） */
export const AI_MODE_SINGLE_PASS_USER_IDS_CONFIG_KEY = 'ai_mode_single_pass_user_ids';

/** 单请求四角色的单次输出上限（tokens；空/0 时按模式 maxTokens×2 或汇总兜底） */
export const AI_MODE_SINGLE_PASS_MAX_TOKENS_CONFIG_KEY = 'ai_mode_single_pass_max_tokens';

/**
 * 系统配置服务
 * 管理系统运行参数（如同步频率、通知开关等）
 */
export class SysConfigService {
  /** 查询配置列表，支持按 group 筛选，过滤已软删除的记录 */
  async getList(group?: string) {
    const db = getDb();
    const conditions = and(
      isNull(sysConfigs.deletedAt),
      group ? eq(sysConfigs.configGroup, group) : undefined,
    );
    return db.select().from(sysConfigs).where(conditions).orderBy(sysConfigs.configGroup, sysConfigs.configKey);
  }

  /** 按 key 查询单个配置 */
  async getByKey(configKey: string) {
    const db = getDb();
    const result = await db.select().from(sysConfigs).where(eq(sysConfigs.configKey, configKey)).limit(1);
    return result[0] || null;
  }

  /**
   * 校验复盘 / 热点 / 股票测评 / 共用股票 智能体：必须是启用中且未删除的 ai_modes.id
   */
  private async assertAiModeConfigValue(configKey: string | undefined, configValue: string | undefined) {
    if (
      configKey !== REVIEW_AI_MODE_CONFIG_KEY
      && configKey !== HOTSPOT_AI_MODE_CONFIG_KEY
      && configKey !== WEEKLY_ANALYSIS_AI_MODE_CONFIG_KEY
      && configKey !== STOCK_EVAL_AI_MODE_CONFIG_KEY
      && configKey !== STOCK_AI_MODE_CONFIG_KEY
      && configKey !== WATCHLIST_PURCHASE_AI_MODE_CONFIG_KEY
      && configKey !== CHANNEL_HOLDING_AI_MODE_CONFIG_KEY
      && configKey !== EVENT_AI_MODE_CONFIG_KEY
      && configKey !== CHAT_AI_MODE_CONFIG_KEY
    ) return;
    if (configValue === undefined) return;
    // 聊天智能体允许留空（留空表示回退到股票智能体），因此空值不参与校验
    if (configKey === CHAT_AI_MODE_CONFIG_KEY && !String(configValue ?? '').trim()) return;
    const modeId = parseInt(String(configValue), 10);
    if (!Number.isFinite(modeId) || modeId <= 0) {
      const label = configKey === HOTSPOT_AI_MODE_CONFIG_KEY
        ? '热点风向'
        : configKey === WEEKLY_ANALYSIS_AI_MODE_CONFIG_KEY
          ? '周分析'
          : configKey === STOCK_AI_MODE_CONFIG_KEY
            ? '股票AI（复盘/测评共用）'
            : configKey === STOCK_EVAL_AI_MODE_CONFIG_KEY
              ? '股票测评'
              : configKey === WATCHLIST_PURCHASE_AI_MODE_CONFIG_KEY
                ? '关注股购入检查'
                : configKey === CHANNEL_HOLDING_AI_MODE_CONFIG_KEY
                  ? '渠道商持仓检查'
                  : configKey === EVENT_AI_MODE_CONFIG_KEY
                    ? '关注事件'
                    : configKey === CHAT_AI_MODE_CONFIG_KEY
                      ? '聊天'
                      : '复盘';
      throw new Error(`请选择有效的${label}智能体`);
    }
    const db = getDb();
    const [mode] = await db
      .select({ id: aiModes.id, enabled: aiModes.enabled })
      .from(aiModes)
      .where(and(eq(aiModes.id, modeId), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!mode) {
      throw new Error('所选智能体不存在或已删除');
    }
    if (!mode.enabled) {
      throw new Error('只能选择启用状态的智能体');
    }
  }

  /**
   * 校验热点 / 股票测评 AI 模型：可空（用全局默认）；非空须为启用中的 ai_models.id
   */
  private async assertOptionalAiModelValue(configKey: string | undefined, configValue: string | undefined) {
    if (
      configKey !== HOTSPOT_AI_MODEL_CONFIG_KEY
      && configKey !== WEEKLY_ANALYSIS_AI_MODEL_CONFIG_KEY
      && configKey !== STOCK_EVAL_AI_MODEL_CONFIG_KEY
      && configKey !== WATCHLIST_PURCHASE_AI_MODEL_CONFIG_KEY
      && configKey !== CHANNEL_HOLDING_AI_MODEL_CONFIG_KEY
      && configKey !== EVENT_AI_MODEL_CONFIG_KEY
      && configKey !== CHAT_AI_MODEL_CONFIG_KEY
    ) return;
    if (configValue === undefined) return;
    const raw = String(configValue).trim();
    if (!raw) return;
    const modelId = parseInt(raw, 10);
    const label = configKey === STOCK_EVAL_AI_MODEL_CONFIG_KEY
      ? '股票测评'
      : configKey === WEEKLY_ANALYSIS_AI_MODEL_CONFIG_KEY
        ? '周分析'
        : configKey === WATCHLIST_PURCHASE_AI_MODEL_CONFIG_KEY
          ? '关注股购入检查'
          : configKey === CHANNEL_HOLDING_AI_MODEL_CONFIG_KEY
            ? '渠道商持仓检查'
            : configKey === EVENT_AI_MODEL_CONFIG_KEY
              ? '关注事件'
              : '热点风向';
    if (!Number.isFinite(modelId) || modelId <= 0) {
      throw new Error(`请选择有效的${label}AI模型，或留空使用全局默认`);
    }
    const db = getDb();
    const [model] = await db
      .select({ id: aiModels.id, enabled: aiModels.enabled })
      .from(aiModels)
      .where(and(eq(aiModels.id, modelId), isNull(aiModels.deletedAt)))
      .limit(1);
    if (!model) {
      throw new Error('所选AI模型不存在或已删除');
    }
    if (!model.enabled) {
      throw new Error('只能选择启用状态的AI模型');
    }
  }

  private async assertSpecialConfigValues(configKey: string | undefined, configValue: string | undefined) {
    await this.assertAiModeConfigValue(configKey, configValue);
    await this.assertOptionalAiModelValue(configKey, configValue);
  }

  /** 创建配置 */
  async create(data: SaveSysConfigDto) {
    await this.assertSpecialConfigValues(data.configKey, data.configValue);
    const db = getDb();
    await db.insert(sysConfigs).values({
      uuid: generateUuid(),
      configKey: data.configKey,
      configValue: data.configValue,
      configName: data.configName,
      configGroup: data.configGroup || 'system',
      description: data.description || null,
      enabled: data.enabled !== undefined ? data.enabled : true,
    });
  }

  /** 更新配置 */
  async update(id: number, data: Partial<SaveSysConfigDto>) {
    const db = getDb();
    const existing = await db.select().from(sysConfigs).where(eq(sysConfigs.id, id)).limit(1);
    if (!existing[0]) throw new Error('配置不存在');

    const effectiveKey = data.configKey ?? existing[0].configKey;
    if (data.configValue !== undefined) {
      await this.assertSpecialConfigValues(effectiveKey, data.configValue);
    }

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.configKey !== undefined) updateData.configKey = data.configKey;
    if (data.configValue !== undefined) updateData.configValue = data.configValue;
    if (data.configName !== undefined) updateData.configName = data.configName;
    if (data.configGroup !== undefined) updateData.configGroup = data.configGroup;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    await db.update(sysConfigs).set(updateData).where(eq(sysConfigs.id, id));
  }

  /** 切换启用状态 */
  async toggleEnabled(id: number) {
    const db = getDb();
    const result = await db.select().from(sysConfigs).where(eq(sysConfigs.id, id)).limit(1);
    if (!result[0]) return null;
    const newEnabled = !result[0].enabled;
    await db.update(sysConfigs).set({ enabled: newEnabled, updatedAt: new Date() }).where(eq(sysConfigs.id, id));
    return newEnabled;
  }

  /** 软删除：设置 deleted_at 时间戳 */
  async delete(id: number) {
    const db = getDb();
    await db.update(sysConfigs).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(sysConfigs.id, id));
  }
}

export const sysConfigService = new SysConfigService();
