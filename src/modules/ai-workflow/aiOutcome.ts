/**
 * 单项 AI 结果的结构化标识（M2 第 3 条口径，M3 缺口 B 起由关注股/渠道商两条链路共用）
 *
 * 为什么单独抽出来：
 *   两条链路（watchlist_purchase_v1 / channel_holding_v1）的失败类别、错误码集合、
 *   SUCCESS/FAILED 形状完全一致，若各写一遍迟早会漂移；这里作为唯一构造入口，
 *   handler 与 service 都从这里取，不依赖任何 provider，避免循环引用。
 *
 * 类别语义（前端可稳定消费的枚举）：
 *   DATA_FETCH         前置取数失败（行情/股东/融资融券/战法快照）
 *   LLM_CALL           AI 调用失败（模型不可达 / 超时 / 返回失败 / 结果还原失败）
 *   QUOTA_BLOCKED      被配额拦截（含开跑前预检不足，0 消耗）
 *   INVALID_DEFINITION 定义/参数错误（handler 未注册、提示词缺失、输出契约不合法等）
 */
export type AiFailureCategory =
  | 'DATA_FETCH'
  | 'LLM_CALL'
  | 'QUOTA_BLOCKED'
  | 'INVALID_DEFINITION';

/** 单项 AI 结果：成功项也显式标记，避免用「有没有 aiReason」推断成败 */
export type AiOutcome =
  | { status: 'SUCCESS' }
  | {
      status: 'FAILED';
      category: AiFailureCategory;
      errorCode: string | null;
      message: string;
    };

/** 与 engine.ts 内 QUOTA_BLOCKED_ERROR_CODES 同口径（该常量未导出，这里按 errorCode 字面量判定） */
export const QUOTA_ERROR_CODES = new Set<string>([
  'MAX_STEPS_EXCEEDED',
  'MAX_LLM_CALLS_EXCEEDED',
  'MAX_COST_YUAN_EXCEEDED',
  'QUOTA_PREFLIGHT_EXCEEDED',
  // 日级闸门同为 0 消耗预检，归 QUOTA_BLOCKED 而不是 LLM_CALL
  'QUOTA_DAILY_EXCEEDED',
]);

/**
 * 把批内失败归到稳定类别：
 *   - 配额类错误码 → QUOTA_BLOCKED（与引擎回落判定同一集合）；
 *   - llm 子节点失败（chLlm / wLlm 等含 llm 的 nodeKey）→ LLM_CALL；
 *   - prompt/rule 子节点失败 → INVALID_DEFINITION（缺 prompt、handler 抛错等定义/参数问题）。
 */
export function classifyFailureCategory(nodeKey: string, errorCode: string | null): AiFailureCategory {
  if (errorCode && QUOTA_ERROR_CODES.has(errorCode)) return 'QUOTA_BLOCKED';
  if (/llm/i.test(nodeKey)) return 'LLM_CALL';
  return 'INVALID_DEFINITION';
}

/** 构造成功标识 */
export function buildSuccessOutcome(): AiOutcome {
  return { status: 'SUCCESS' };
}

/** 构造失败标识（category 必填；errorCode/message 兜底为 null / 通用文案） */
export function buildFailureOutcome(input: {
  category: AiFailureCategory;
  errorCode?: string | number | null;
  message?: string | null;
}): AiOutcome {
  return {
    status: 'FAILED',
    category: input.category,
    errorCode: input.errorCode != null ? String(input.errorCode) : null,
    message: input.message || 'AI 分析失败',
  };
}
