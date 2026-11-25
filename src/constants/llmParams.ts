/**
 * 大模型调用调参常量
 *
 * 为什么集中在此：一次 LLM 调用的输出上限、超时与重试策略会同时被
 * 单次调用（runSingle）、多 Agent 汇总、直连 JSON 三条路径复用，
 * 散落在 provider 内会出现口径漂移（例如只改了单次调用、汇总仍按 16384 发请求）。
 *
 * 注意：这里是「代码默认值」，模型级参数（ai_models.timeout）与模式级参数
 * （ai_modes.max_tokens / temperature）仍优先生效，常量只做兜底与上限收敛。
 */

/** 单次 LLM 输出上限（tokens），与改造前默认值一致 */
export const LLM_DEFAULT_MAX_OUTPUT_TOKENS = 6000;

/** 多 Agent 汇总步的基础输出上限；未配模式 maxTokens 时使用，再按模型能力夹紧 */
export const LLM_SYNTH_MAX_TOKENS_FALLBACK = 16384;

/** 模型未配置 timeout 时的兜底超时（毫秒） */
export const LLM_DEFAULT_TIMEOUT_MS = 60000;

/**
 * 单次 LLM 调用超时硬上限（毫秒）。
 * 原为 120000：DeepSeek 长提示词（复盘/批量）与思考型模型容易被掐断，放宽到 180000；
 * 节点级 timeoutMs 仍可收紧，但不能突破此上限。
 */
export const LLM_CALL_TIMEOUT_CAP_MS = 180000;

/** 网络层重试次数（不含首次调用），原为 2 */
export const LLM_HTTP_MAX_RETRIES = 3;

/** 重试退避基数（毫秒），实际等待 = 基数 × 2^attempt + 抖动 */
export const LLM_RETRY_BASE_DELAY_MS = 1000;

/** 重试退避上限（毫秒），原为 10000 */
export const LLM_RETRY_MAX_DELAY_MS = 15000;

/** deepseek-chat 单次输出上限（tokens）；超过会被接口直接 400 拒绝 */
export const DEEPSEEK_CHAT_MAX_OUTPUT_TOKENS = 8192;

/** deepseek-reasoner 单次输出上限（tokens） */
export const DEEPSEEK_REASONER_MAX_OUTPUT_TOKENS = 65536;
