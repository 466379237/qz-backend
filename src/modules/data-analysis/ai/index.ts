/**
 * 数据分析模块 — AI 能力聚合（大模型 / AI 模式 / AI 技能）
 *
 * 将大模型管理、AI 模式管理、AI 技能管理统一暴露为 dataAnalysis.ai.*，
 * 业务方通过门面访问，不直接依赖底层 service。
 */

import { aiModelService } from '../providers/aiModel.provider.js';
import { aiModeService } from '../providers/aiMode.provider.js';
import { aiSkillsService } from '../providers/aiSkills.provider.js';

export const ai = {
  /** 大模型管理（多模型 CRUD、默认互斥、Key 脱敏） */
  model: aiModelService,
  /** AI 模式管理（ai_modes 配置、ai_mode_runs 运行、多 Agent） */
  mode: aiModeService,
  /** AI 技能管理（技能版本） */
  skill: aiSkillsService,
};