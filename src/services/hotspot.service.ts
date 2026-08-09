import { eq, and, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiModes, aiModels } from '../db/schema.js';
import { aiModeService } from './aiMode.service.js';
import { aiModelService } from './aiModel.service.js';
import {
  HOTSPOT_AI_MODE_CONFIG_KEY,
  HOTSPOT_AI_MODEL_CONFIG_KEY,
  sysConfigService,
} from './sysConfig.service.js';

/** 配置为空时按名称回退的热点模式名 */
const LEGACY_HOTSPOT_MODE_NAME = '热点风向查询';

export type HotspotPeriod = 'today' | 'week' | 'month';

export interface HotspotAiQueryDto {
  period?: HotspotPeriod;
  question?: string;
}

/**
 * 热点风向 AI 查询服务
 * 读取常用配置中的模式 / 模型，调用 aiModeService.run
 */
export class HotspotService {
  /** 解析热点风向 AI 模式 */
  async resolveHotspotAiMode(options?: { requireEnabled?: boolean }) {
    const requireEnabled = options?.requireEnabled !== false;
    const db = getDb();

    const cfg = await sysConfigService.getByKey(HOTSPOT_AI_MODE_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && cfg.configValue) {
      const modeId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modeId) && modeId > 0) {
        const [mode] = await db
          .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
          .from(aiModes)
          .where(and(eq(aiModes.id, modeId), isNull(aiModes.deletedAt)))
          .limit(1);
        if (mode) {
          if (requireEnabled && !mode.enabled) {
            throw new Error(`热点风向AI模式「${mode.modeName}」已停用，请在常用设置中切换为启用中的模式`);
          }
          return mode;
        }
      }
    }

    const [legacy] = await db
      .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
      .from(aiModes)
      .where(and(eq(aiModes.modeName, LEGACY_HOTSPOT_MODE_NAME), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!legacy) {
      throw new Error('未配置热点风向AI模式，请在常用设置中选择，或先创建「热点风向查询」模式');
    }
    if (requireEnabled && !legacy.enabled) {
      throw new Error(`热点风向AI模式「${legacy.modeName}」已停用，请在常用设置中切换为启用中的模式`);
    }
    return legacy;
  }

  /** 解析热点风向大模型：配置优先，否则全局默认启用模型 */
  async resolveHotspotAiModel() {
    const db = getDb();
    const cfg = await sysConfigService.getByKey(HOTSPOT_AI_MODEL_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && String(cfg.configValue || '').trim()) {
      const modelId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modelId) && modelId > 0) {
        const [model] = await db
          .select()
          .from(aiModels)
          .where(and(eq(aiModels.id, modelId), isNull(aiModels.deletedAt)))
          .limit(1);
        if (!model) {
          throw new Error('热点风向AI模型不存在或已删除，请在常用设置中重新选择');
        }
        if (!model.enabled) {
          throw new Error(`热点风向AI模型「${model.modelName}」已停用，请在常用设置中切换`);
        }
        return model;
      }
    }

    const fallback = await aiModelService.getDefaultEnabled();
    if (!fallback) {
      throw new Error('未配置可用的AI大模型，请先在 AI 设置中添加并启用默认模型');
    }
    return fallback;
  }

  /** 构造用户提问 */
  buildUserInput(dto: HotspotAiQueryDto): string {
    const period = dto.period || 'today';
    const periodLabel = period === 'week' ? '本周' : period === 'month' ? '本月' : '今天';
    if (dto.question && String(dto.question).trim()) {
      return `周期：${periodLabel}（${period}）\n用户问题：${String(dto.question).trim()}`;
    }
    return [
      `请按「${periodLabel}」周期完成热点风向查询：`,
      '1. 给出涨幅前10个板块（名称+涨跌幅），说明排名口径；',
      '2. 对涨幅前4个板块，各推荐约5只股票与约3只相关ETF（代码、名称、涨跌幅）；',
      '3. 中文回复，并在末尾尽量附上约定结构的 JSON。',
    ].join('\n');
  }

  /** 执行热点风向 AI 查询 */
  async query(dto: HotspotAiQueryDto) {
    const mode = await this.resolveHotspotAiMode({ requireEnabled: true });
    const model = await this.resolveHotspotAiModel();
    const input = this.buildUserInput(dto);
    const result = await aiModeService.run(mode.id, {
      modelId: model.id,
      input,
    });
    return {
      period: dto.period || 'today',
      usedAiMode: { id: mode.id, modeName: mode.modeName },
      usedAiModel: { id: model.id, modelName: model.modelName },
      result,
    };
  }
}

export const hotspotService = new HotspotService();
