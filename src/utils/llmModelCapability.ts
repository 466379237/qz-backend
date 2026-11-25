import {
  DEEPSEEK_CHAT_MAX_OUTPUT_TOKENS,
  DEEPSEEK_REASONER_MAX_OUTPUT_TOKENS,
} from '../constants/llmParams.js';

/**
 * 大模型能力适配（纯函数，方便脱库验证）
 *
 * 为什么需要：项目默认走 DeepSeek（OpenAI 兼容协议），但它有两处与通用
 * 兼容层不一致的事实，只在「按模型识别」时才安全：
 *   1) deepseek-chat 单次输出上限 8192，超出会被接口直接 400（多 Agent 汇总默认 16384 会踩）；
 *   2) deepseek-reasoner 不支持 response_format(json_object) 与 temperature。
 * 未知模型一律按「不夹紧 + 全支持」处理，保持改造前行为不变。
 */

export interface LlmModelCapability {
  /** 单次输出上限；null = 未知模型，不夹紧 */
  maxOutputTokens: number | null;
  /** 是否支持 response_format=json_object */
  supportsJsonMode: boolean;
  /** 是否支持自定义 temperature */
  supportsTemperature: boolean;
}

const UNKNOWN_CAPABILITY: LlmModelCapability = {
  maxOutputTokens: null,
  supportsJsonMode: true,
  supportsTemperature: true,
};

export function resolveLlmModelCapability(modelName?: string | null): LlmModelCapability {
  const name = String(modelName ?? '').trim().toLowerCase();
  if (!name) return { ...UNKNOWN_CAPABILITY };
  // reasoner / R1 系列：思考模型，不支持 json_object 与 temperature
  if (name.includes('reasoner') || /deepseek[-_]?r1/.test(name)) {
    return {
      maxOutputTokens: DEEPSEEK_REASONER_MAX_OUTPUT_TOKENS,
      supportsJsonMode: false,
      supportsTemperature: false,
    };
  }
  if (name.includes('deepseek')) {
    return {
      maxOutputTokens: DEEPSEEK_CHAT_MAX_OUTPUT_TOKENS,
      supportsJsonMode: true,
      supportsTemperature: true,
    };
  }
  return { ...UNKNOWN_CAPABILITY };
}

/** 按模型能力夹紧输出上限：cap 为 null（未知模型）时原样返回 */
export function clampMaxOutputTokens(requested: number, cap: number | null): number {
  const value = Math.floor(Number(requested));
  const safe = Number.isFinite(value) && value > 0 ? value : 1;
  if (cap === null || !Number.isFinite(cap) || cap <= 0) return safe;
  return Math.min(safe, Math.floor(cap));
}
