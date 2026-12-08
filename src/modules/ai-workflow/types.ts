/**
 * AI 工作流引擎契约（拆解 T05 / T11~T16）
 *
 * P0 边界：
 *   1) 只支持单出边顺序执行，不支持并行、分支、子流程；
 *   2) 节点类型闭集 start / llm / rule / tool / validate / end，出现未知类型直接失败（不静默跳过）；
 *   3) 没有任何 retrieve 节点（知识库 P2 才上，口径 A4）。
 */

/**
 * 节点类型闭集
 *
 * P0：start / llm / rule / tool / validate / end（单出边顺序执行）
 * C-B：新增 branch —— 按边 priority 顺序求值、第一条命中即短路，未命中走 default 边
 * C-C：新增 batch —— 数组驱动容器，按 parentBatchKey 归子图，逐项执行后聚合
 * C-F：新增 approval —— 人工确认闸门，执行到此处 run 挂起为 WAITING_APPROVAL
 */
export const WORKFLOW_NODE_TYPES = ['start', 'llm', 'rule', 'tool', 'validate', 'branch', 'batch', 'approval', 'workflow', 'end'] as const;
export type WorkflowNodeType = (typeof WORKFLOW_NODE_TYPES)[number];

/**
 * run 状态机：PENDING → RUNNING → SUCCESS / PARTIAL / FAILED / CANCELLED；重启兜底置 INTERRUPTED。
 * PARTIAL（C-D1）：有节点按 onError=skip/continue/fallback 失败后被降级继续，run 整体不算成功也不算失败。
 * WAITING_APPROVAL（C-F 预留）：人工确认节点挂起，可续跑。
 */
export const RUN_STATUSES = [
  'PENDING', 'RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'WAITING_APPROVAL',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** step 状态：正常路径只有 SUCCESS / FAILED；RUNNING 保留给未来「先落 running 再补终态」的写法 */
export const STEP_STATUSES = ['RUNNING', 'SUCCESS', 'FAILED', 'SKIPPED', 'WAITING'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/** 引擎内部错误语义（对外的 code 沿用项目错误码，不新造码） */
export const ENGINE_ERRORS = {
  INVALID_INPUT: { code: 1001, errorCode: 'INVALID_INPUT' },
  NOT_FOUND: { code: 1005, errorCode: 'WORKFLOW_NOT_FOUND' },
  INVALID_DEFINITION: { code: 2001, errorCode: 'INVALID_DEFINITION' },
  UNKNOWN_NODE_TYPE: { code: 2001, errorCode: 'UNKNOWN_NODE_TYPE' },
  MISSING_HANDLER: { code: 2001, errorCode: 'HANDLER_NOT_REGISTERED' },
  MAX_STEPS: { code: 2001, errorCode: 'MAX_STEPS_EXCEEDED' },
  MAX_LLM_CALLS: { code: 2001, errorCode: 'MAX_LLM_CALLS_EXCEEDED' },
  /**
   * 开跑前配额预检不足：一次 LLM 都还没发就拒绝启动。
   * 与 MAX_LLM_CALLS_EXCEEDED 的区别是「0 消耗」——审计时能一眼区分
   * 「钱不够所以没启动」和「跑到一半才超限」。
   */
  QUOTA_PREFLIGHT_EXCEEDED: { code: 2001, errorCode: 'QUOTA_PREFLIGHT_EXCEEDED' },
  /**
   * 自然日累计配额触顶：当日已消耗（调用数/成本）+ 本次预计超过 sys_configs 阈值。
   * 同样在第一次调用前拒绝，0 消耗；与单 run 预检区分开，便于审计「是当天的总账超了」。
   */
  QUOTA_DAILY_EXCEEDED: { code: 2001, errorCode: 'QUOTA_DAILY_EXCEEDED' },
  NODE_TIMEOUT: { code: 2001, errorCode: 'NODE_TIMEOUT' },
  NODE_FAILED: { code: 2001, errorCode: 'NODE_FAILED' },
  /**
   * 供应商调用失败（HTTP 401/402/403/404、网络不可达、超时等）。
   * 与 LLM_OUTPUT_INVALID 分开：前者是「请求没成功」，后者是「模型答了但无法解析」。
   * 典型场景：DeepSeek 返回 402 Insufficient Balance，不应被展示成「输出无法解析」。
   */
  LLM_PROVIDER_ERROR: { code: 2001, errorCode: 'LLM_PROVIDER_ERROR' },
  /**
   * 模型调用成功但输出不可用（无法解析为 JSON / 内容为空）。
   * 与 NODE_FAILED 分开命名，便于区分「网络/鉴权失败」与「模型答了但用不了」；
   * 数值仍沿用 2001，不新增对外错误码。
   */
  LLM_OUTPUT_INVALID: { code: 2001, errorCode: 'LLM_OUTPUT_INVALID' },
  /** 输出契约校验不通过（字段级报错写进 message） */
  OUTPUT_CONTRACT_INVALID: { code: 2001, errorCode: 'OUTPUT_CONTRACT_INVALID' },
  /**
   * 数据守卫判定权威数据仍不齐（重取已用尽且 onIncomplete=fail）。
   * 与 OUTPUT_CONTRACT_INVALID 分开命名，便于区分「模型输出不合规」与「服务端取数不全」。
   */
  DATA_INCOMPLETE: { code: 2001, errorCode: 'DATA_INCOMPLETE' },
  /** 纠偏重做后仍存在占位内容：已净化置空但不放行 */
  PLACEHOLDER_REMAINS: { code: 2001, errorCode: 'PLACEHOLDER_REMAINS' },
  CANCELLED: { code: 2001, errorCode: 'RUN_CANCELLED' },
  /** 发布时没有待发布草稿（不静默复用旧版本） */
  NO_DRAFT_TO_PUBLISH: { code: 2001, errorCode: 'NO_DRAFT_TO_PUBLISH' },
  /** 已发布/归档版本不可再改（草稿保存路径显式拒绝） */
  VERSION_IMMUTABLE: { code: 2001, errorCode: 'VERSION_IMMUTABLE' },
  /** 回滚目标不是曾发布过的版本（草稿不能回滚） */
  VERSION_NOT_ROLLBACKABLE: { code: 2001, errorCode: 'VERSION_NOT_ROLLBACKABLE' },
  /** 读取未声明的 run 变量 / input 路径（字段级：node / var / source） */
  VAR_MISSING: { code: 2001, errorCode: 'VAR_MISSING' },
  /** 同一 run 内变量被第二个节点重复写入（写一次不可变） */
  VAR_REDEFINED: { code: 2001, errorCode: 'VAR_REDEFINED' },
  /** 分支条件缺少 source 或 source 指向的变量/路径不存在（字段级：node / edge / var） */
  BRANCH_INPUT_MISSING: { code: 2001, errorCode: 'BRANCH_INPUT_MISSING' },
  /** 超过流程级 maxCostYuan：硬停，但允许 resume */
  MAX_COST_YUAN_EXCEEDED: { code: 2001, errorCode: 'MAX_COST_YUAN_EXCEEDED' },
  /** 幂等键已有 run 正在建立（并发窗口） */
  IDEMPOTENCY_IN_PROGRESS: { code: 2001, errorCode: 'IDEMPOTENCY_IN_PROGRESS' },
  /** 批量容器 sourceVar 未配置 / 读不到 / 不是数组（C-C1/C-C2） */
  BATCH_SOURCE_INVALID: { code: 2001, errorCode: 'BATCH_SOURCE_INVALID' },
  /** 批量项数超过 maxItems（防止一次扇出把库和预算打穿） */
  BATCH_MAX_ITEMS_EXCEEDED: { code: 2001, errorCode: 'BATCH_MAX_ITEMS_EXCEEDED' },
  /** onItemError=fail 时单项失败终止整批 */
  BATCH_ITEM_FAILED: { code: 2001, errorCode: 'BATCH_ITEM_FAILED' },
  // —— 子工作流调用（workflow 节点） ——
  /** 调用链出现重复 workflowKey */
  SUBWORKFLOW_CYCLE: { code: 2001, errorCode: 'SUBWORKFLOW_CYCLE' },
  /** 子工作流挂起在人工确认，父 run 一期不支持跨层等待 */
  SUBWORKFLOW_SUSPENDED: { code: 2001, errorCode: 'SUBWORKFLOW_SUSPENDED' },
  /** 子工作流调用深度超过上限 */
  SUBWORKFLOW_DEPTH_EXCEEDED: { code: 2001, errorCode: 'SUBWORKFLOW_DEPTH_EXCEEDED' },
  // —— C-F 人工确认（approval） ——
  /** 待办不存在（已清理 / 非本流程） */
  APPROVAL_NOT_FOUND: { code: 1005, errorCode: 'APPROVAL_NOT_FOUND' },
  /** 无权确认：不在确认人范围，或确认人 == 发起人（禁止自批） */
  APPROVAL_FORBIDDEN: { code: 1004, errorCode: 'APPROVAL_FORBIDDEN' },
  /** 待办已被批准/拒绝/过期（并发或重复提交只生效一次） */
  APPROVAL_ALREADY_DECIDED: { code: 2001, errorCode: 'APPROVAL_ALREADY_DECIDED' },
  /** 待办已超时，不能再手动批准 */
  APPROVAL_EXPIRED: { code: 2001, errorCode: 'APPROVAL_EXPIRED' },
  /** 确认人被明确拒绝：run 以 FAILED 结束 */
  APPROVAL_REJECTED: { code: 2001, errorCode: 'APPROVAL_REJECTED' },
  /** 超时且策略为 reject：run 以 FAILED 结束 */
  APPROVAL_TIMEOUT: { code: 2001, errorCode: 'APPROVAL_TIMEOUT' },
  // —— C-F 提示词资产（prompt） ——
  /** llm 节点引用的 promptAssetKey 不存在（已删除也算） */
  PROMPT_ASSET_NOT_FOUND: { code: 1005, errorCode: 'PROMPT_ASSET_NOT_FOUND' },
  /** 资产已停用：不允许新的执行引用（历史 run 的版本记录仍可查） */
  PROMPT_ASSET_DISABLED: { code: 2001, errorCode: 'PROMPT_ASSET_DISABLED' },
  /** 指定/当前版本不存在 */
  PROMPT_VERSION_NOT_FOUND: { code: 1005, errorCode: 'PROMPT_VERSION_NOT_FOUND' },
  /** 模板占位变量取不到值（拒绝静默拼空串） */
  PROMPT_VAR_MISSING: { code: 2001, errorCode: 'PROMPT_VAR_MISSING' },
  INTERNAL: { code: 5000, errorCode: 'INTERNAL_ERROR' },
} as const;

/** 带项目错误码的引擎异常：engine 用它写 run.error_code / step.error_message */
export class WorkflowError extends Error {
  code: number;
  errorCode: string;

  constructor(code: number, errorCode: string, message: string) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code;
    this.errorCode = errorCode;
  }

  static from(spec: { code: number; errorCode: string }, message: string): WorkflowError {
    return new WorkflowError(spec.code, spec.errorCode, message);
  }
}

/**
 * 节点失败策略（C-A 只落契约，引擎尚不消费，保持既有行为）：
 *   inherit  = 继承全局 ai_workflow_fallback_policy（默认，等价于今天的行为）
 *   fail     = 本节点失败即整条 run 失败
 *   skip     = 跳过本节点、下游继续（不产出变量）
 *   continue = 产出空占位、下游继续
 *   fallback = 用 fallbackOutput 的静态默认值继续
 */
export type NodeOnErrorPolicy = 'inherit' | 'fail' | 'skip' | 'continue' | 'fallback';

/**
 * 流程级配额（C-A 只落契约，引擎默认仍读全局 sys_configs）。
 * 全部为 null 表示「继承全局」，因此老定义行为零变化。
 */
export interface WorkflowLimits {
  maxLlmCalls?: number | null;
  maxSteps?: number | null;
  maxCostYuan?: number | null;
  maxConcurrency?: number | null;
  batchMaxItems?: number | null;
}

/** 工作流节点定义（对应 ai_workflow_nodes 的摊平行） */
export interface WorkflowNodeDef {
  nodeKey: string;
  nodeType: WorkflowNodeType | string;
  nodeName?: string;
  /** llm / rule / tool / validate 必填；start / end 为空 */
  handlerKey?: string | null;
  /** 声明顺序，仅用于展示与排错 */
  seq?: number;
  /** 节点参数，只允许白名单标量键 */
  config?: Record<string, any> | null;
  /** 为空取全局 ai_workflow_node_timeout_ms */
  timeoutMs?: number | null;
  /** 为空取全局 ai_workflow_node_max_retry */
  maxRetry?: number | null;
  /** 单出边冗余 */
  nextNodeKey?: string | null;

  // —— v2 契约字段（纯加法：缺省即老行为，引擎本次不消费） ——
  /** 本节点写入 run 级变量的名字；空表示不写变量 */
  outputs?: string[];
  /** 变量读取映射：本节点内别名 -> vars.xxx / input.xxx 路径 */
  inputs?: Record<string, string>;
  /** 失败策略，默认 inherit（继承全局） */
  onError?: NodeOnErrorPolicy;
  /** 节点最大尝试次数；null 表示继承全局 node_max_retry */
  maxAttempts?: number | null;
  /** onError=fallback 时的静态兜底输出 */
  fallbackOutput?: any;
  /** 是否有业务写副作用（影子执行时用于拦截；默认 false） */
  writeEffect?: boolean;
  /** 归属的批量容器 nodeKey；null 表示不在容器内 */
  parentBatchKey?: string | null;
  // —— 失败回退（引擎运行时行为，不改变图的 DAG 约束） ——
  /** 失败回退目标：命中可回退错误时从该上游节点重新执行；null 表示不回退 */
  rewindTo?: string | null;
  /** 最大回退次数（不含首次执行）；null 等价 1，允许范围 1~3 */
  maxRewindAttempts?: number | null;
}

export interface WorkflowEdgeDef {
  from: string;
  to: string;

  // —— v2 契约字段（纯加法：缺省即老行为） ——
  /** 边的稳定标识，默认 `${from}->${to}` */
  edgeKey?: string;
  /** 分支边展示标签，默认空串 */
  label?: string;
  /** 同一源节点的出边优先级，升序判断；默认按声明顺序 */
  priority?: number;
  /** 分支条件 handler 标识；非分支边为 null */
  conditionKey?: string | null;
  /**
   * 分支条件的白名单参数（C-B1）：只允许 handler 声明的键，禁止表达式。
   * 变量型条件统一用 { source: 'vars.xxx' | 'input.xxx', value?, values? }。
   */
  conditionArgs?: Record<string, any> | null;
  /** 是否默认兜底边（分支节点必须恰有 1 条） */
  isDefault?: boolean;
}

/** ai_workflow_versions.definition 的形态 */
export interface WorkflowDefinition {
  nodes: WorkflowNodeDef[];
  edges: WorkflowEdgeDef[];
  /** v2 契约版本号；老定义为空，规范化后补 2 */
  schemaVersion?: number;
  /** 流程级配额；缺省全部 null = 继承全局 */
  limits?: WorkflowLimits;
}

/** 节点执行结果：output 进 output_json 并作为下游 prevOutput；metrics 汇总到 run 计数器 */
export interface NodeMetrics {
  llmCalls?: number;
  toolCalls?: number;
  promptTokens?: number;
  completionTokens?: number;
  costYuan?: number;
}

/**
 * 节点「业务阻断」信号：handler 判定结果不合规但需要保留处理后的 output 供排查时使用。
 * 引擎会写一条 FAILED trace（output_json 保留处理后的结果），并直接终止 run（不再重试）。
 */
export interface NodeBlockSignal {
  code?: number;
  errorCode: string;
  message: string;
}

export interface NodeExecutionResult {
  output?: any;
  metrics?: NodeMetrics;
  /** 命中该字段即视为阻断：trace=FAILED、run 立即失败、不进入下游节点 */
  block?: NodeBlockSignal;
  /** C-C：容器内有项按 onItemError 降级继续（run 整体记 PARTIAL） */
  partial?: boolean;
  /** C-C：PARTIAL 的项级说明（哪一项、哪个节点、什么错误） */
  notes?: string[];
  /** C-C：容器内影子写守卫拦截次数（子节点 trace 已各自记录） */
  shadowBlockedCount?: number;
  /**
   * 跨层等待：子工作流挂起在人工确认时，本节点把子 run 交给引擎，
   * 由引擎把父 run 也挂成 WAITING_APPROVAL（而不是直接判失败）。
   */
  suspend?: {
    childRunId: number;
    approvalId: number | null;
  };
}

/** 传给各节点 handler 的运行上下文 */
export interface NodeContext {
  runId: number;
  workflowId: number;
  versionId: number;
  workflowKey: string;
  userId: number;
  bizKey?: string | null;
  /** 本次执行的初始入参（resume 时沿用原 run 的入参） */
  input: Record<string, any>;
  /** 上游节点输出 */
  prevOutput: any;
  /** 历史已成功节点输出（resume 用） */
  outputs: Record<string, any>;
  /** 第几次尝试，从 1 起 */
  attemptNo: number;
  /** 取消信号：节点实现可用它提前退出（拿不到信号的实现由引擎侧 race 兜住） */
  signal: AbortSignal;
  /**
   * 本节点的出边（只有 branch 会用到；其他类型为单出边，由引擎直接取第一条）。
   * 引擎传入的是规范化后的边（priority 已补默认值），branch 内部再按 priority 排序求值。
   */
  outgoingEdges?: WorkflowEdgeDef[];

  // —— C-B3/C-D 运行期上下文（引擎注入；handler 只读） ——
  /** run 级变量快照（写一次不可变；resume 时从 ai_workflow_run_vars 恢复） */
  vars?: Record<string, any>;
  /** 本节点 inputs 白名单映射解析后的别名 -> 值（VAR_MISSING 在进入 handler 前抛出） */
  resolvedInputs?: Record<string, any>;
  /**
   * 聊天写接口确认单的最终回填载荷（无工作流 run 的直接执行路径注入）。
   * 写 handler 优先读它，读不到才回落到旧的 approval/vars 路径，兼容既有工作流链路。
   */
  confirmPayload?: Record<string, any>;
  /** 迭代作用域（C-C 批量容器写入；单节点执行为空对象） */
  iteration?: { item?: any; index?: number; key?: string };
  /** 影子执行：为 true 时所有 writeEffect 节点只 propose、不真正写库 */
  shadowMode?: boolean;
  /** 本节点这次是否被影子写守卫拦截 */
  writeGuarded?: boolean;
  /** 写守卫来源：shadow_mode / write_switch_off（可能同时命中），用于提案溯源 */
  writeBlockReasons?: string[];
  /**
   * C-F：本次节点引用了哪一版提示词资产（llm handler 写入，引擎落 step trace）。
   * 失败路径同样保留，保证「这次 run 用了哪版提示词」可回答。
   */
  promptUsage?: PromptAssetUsage | null;
  /**
   * 失败回退纠偏信息：当前执行处于某次回退后的重跑轮次。
   * 仅 llm handler 消费（把字段级失败原因追加到用户输入），其他 handler 忽略。
   */
  rewindFeedback?: NodeRewindFeedback | null;
}

/** 触发失败回退时传给重跑节点的纠偏上下文 */
export interface NodeRewindFeedback {
  /** 触发回退的节点（如 contract） */
  sourceNodeKey: string;
  /** 触发回退的错误码（如 OUTPUT_CONTRACT_INVALID） */
  errorCode: string;
  /** 字段级失败信息，直接作为纠偏提示 */
  message: string;
  /** 第几次回退，从 1 起 */
  attempt: number;
  /** 回退目标节点 */
  rewindTo: string;
}

/** 一次提示词资产引用的事实记录（落 ai_workflow_step_runs.prompt_asset_*） */
export interface PromptAssetUsage {
  assetKey: string;
  assetId: number;
  versionId: number;
  versionNo: number;
  /** input = 渲染结果作为用户输入；system_prompt = 作为系统提示词 */
  target: 'input' | 'system_prompt';
  /** 本次实际注入的变量名（审计用） */
  variableNames: string[];
}

/** 节点在执行前给出的「将要写什么」描述（影子模式只落 would_write_json，不执行） */
export interface NodeProposal {
  nodeKey: string;
  nodeType: string;
  handlerKey?: string | null;
  params?: Record<string, any>;
  target?: string | null;
  summary?: string;
  /**
   * 写节点影子提案（M2）：必须是完整可审计内容，不能是空壳。
   * 目标表来自写注册表常量，不受定义/config 影响。
   */
  write?: {
    targetTable: string;
    operation: string;
    keyFields: readonly string[];
    proposedRows: Array<Record<string, any>>;
    affectedRows: number;
    wouldCreate: number;
    wouldUpdate: number;
  };
}

/** 节点 handler 契约：可额外挂 propose()，供影子执行描述写操作（不产生副作用） */
export interface NodeHandler {
  (node: WorkflowNodeDef, ctx: NodeContext): Promise<NodeExecutionResult>;
  propose?: (node: WorkflowNodeDef, ctx: NodeContext) => NodeProposal | Promise<NodeProposal>;
}

/** 引擎可调参数（来自 sys_configs，全部有默认值；脏值按默认值处理并告警） */
export interface EngineConfig {
  nodeTimeoutMs: number;
  nodeMaxRetry: number;
  maxSteps: number;
  maxLlmCalls: number;
  /** 全局成本上限（元）；未配置为 null = 不限。流程 limits.maxCostYuan 可覆盖 */
  maxCostYuan: number | null;
  fallbackPolicy: 'legacy_on_error' | 'fail_fast';
  /**
   * 写开关原始值：ai_workflow_<workflowKey>_write_enabled。
   * 缺省视为关：未显式配置的链路一律只产提案，不落业务表。
   */
  writeSwitches?: Record<string, string>;
}

/** 一次执行的对外结果 */
export interface WorkflowRunOutcome {
  runId: number;
  runNo: string;
  workflowId: number;
  versionId: number;
  status: RunStatus;
  totalSteps: number;
  llmCalls: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  costYuan: number;
  durationMs: number;
  errorCode: number | null;
  /** 细分错误码（与 errorCode 数值并存，不改变数值口径） */
  errorCodeName?: string | null;
  errorMessage: string | null;
  /** 终态 output（end 节点的 prevOutput 或最后成功节点输出） */
  output: any;
  /**
   * 批量容器因致命错误中止时，仍可回填的完整结果数组（按输入下标）。
   * 仅失败 run 可能出现；调用方据此保留已完成项，避免整批标失败。
   */
  batchOutput?: any;
  /** 是否「需要回落旧路径」：fallback_policy=legacy_on_error 且执行失败时为 true（真正回落由 B5 rollout 完成） */
  fallbackRequired: boolean;
  /**
   * 回落被阻断的原因（仅配额类）：
   *   quota_exceeded   = 跑到一半撞上 MAX_STEPS / MAX_LLM_CALLS / MAX_COST_YUAN
   *   quota_preflight  = 开跑前预检就不够，0 次调用
   * 非空时调用方必须「不回落、直接报错」，否则会再花一整轮 legacy，等于双倍付费。
   */
  fallbackBlocked?: 'quota_exceeded' | 'quota_preflight' | null;
  cycleDetected: boolean;
  /** C-D1：是否有节点按 onError 降级继续（run.status=PARTIAL） */
  partial?: boolean;
  /** C-D5：影子执行中被写守卫拦截的节点数（正常执行恒为 0） */
  shadowBlocked?: number;
  /** C-D3：命中了既有幂等键，本次未新建 run（runId 为既有 run） */
  idempotentReplay?: boolean;
  /** C-C4：已发起的 LLM 调用尝试数（配额拦截后不再自增，可证明「超限真实调用 0」） */
  llmAttempts?: number;
}
