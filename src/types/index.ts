// ============================================================
// 共享类型定义
// ============================================================

// --- 通用 ---

/** 统一API响应 */
export interface ApiResponse<T = any> {
  code: number;
  data: T;
  message: string;
}

/** 分页响应 */
export interface PaginatedResponse<T = any> {
  code: number;
  data: {
    list: T[];
    total: number;
    page: number;
    pageSize: number;
  };
  message: string;
}

/** 分页请求参数 */
export interface PaginationQuery {
  page?: number;
  pageSize?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

// --- 认证模块 ---

/** 登录请求 */
export interface LoginDto {
  username: string;
  password: string;
}

/** 登录响应 */
export interface LoginResult {
  token: string;
  user: UserProfile;
}

/** 用户信息 */
export interface UserProfile {
  id: number;
  username: string;
  displayName: string;
  role: 'ADMIN' | 'USER';
  lastLoginAt: string | null;
}

// --- 短信模块 ---

/** 短信上报请求 */
export interface SmsReportDto {
  deviceId: string;
  smsList: SmsItem[];
}

/** 单条短信 */
export interface SmsItem {
  address: string;
  body: string;
  date: number;
  type: number;
}

/** 短信上报响应 */
export interface SmsReportResponse {
  total: number;
  inserted: number;
  skipped: number;
  parseQueueLength: number;
}

/** 短信记录 */
export interface SmsRecord {
  id: number;
  deviceId: string;
  senderPhone: string;
  smsContent: string;
  smsTime: string;
  smsType: 'TRADE_CONFIRM' | 'MEMBER_SIGNAL' | 'UNKNOWN';
  contentHash: string;
  uploadStatus: 'PENDING' | 'UPLOADED' | 'FAILED';
  parseStatus: 'PENDING' | 'PARSED' | 'FAILED' | 'MANUAL';
  parseResult?: any;
  uploadedAt?: string;
  createdAt: string;
}

// --- 交易模块 ---

/** 交易记录 */
export interface Trade {
  id: number;
  smsRecordId: number | null;
  stockCode: string;
  stockName: string;
  direction: 'BUY' | 'SELL';
  quantity: number;
  price: number;
  amount: number;
  tradeDate: string;
  source: string;
  relatedSignalId: number | null;
  parseConfidence: number | null;
  parseStatus: 'SUCCESS' | 'FAILED' | 'MANUAL';
  manualCorrected: boolean;
  note?: string;
  createdAt: string;
  updatedAt: string;
}

/** 创建交易请求 */
export interface CreateTradeDto {
  stockCode: string;
  stockName?: string;
  direction: 'BUY' | 'SELL';
  quantity: number;
  price: number;
  tradeDate: string;
  note?: string;
  sourceSmsId?: number;
  /** 关联战法ID（可选，BUY 创建轮次时归因战法用） */
  strategyId?: number;
}

/** 更新交易请求 */
export interface UpdateTradeDto {
  stockCode?: string;
  stockName?: string;
  direction?: 'BUY' | 'SELL';
  quantity?: number;
  price?: number;
  tradeDate?: string;
  note?: string;
  /** 交易理由（买入时必填，卖出时选填） */
  reason?: string;
}

// --- 交易轮次模块 ---

/** 交易轮次 */
export interface TradingRound {
  uuid: string;
  id: number;
  stockCode: string;
  stockName: string;
  /** 股票来源（数据字典：stock_source，开仓时从 stock_pool 同步） */
  stockSource?: string;
  roundNumber: number;
  status: 'ACTIVE' | 'CLOSED';
  openDate: string;
  closeDate?: string;
  totalProfit?: number;
  /** 关联战法ID（strategies.id，轮次级归因战法，可空） */
  strategyId?: number | null;
  createdAt: string;
  updatedAt: string;
}

/** 按来源聚合的盈亏统计项（本轮 + 历史结束轮） */
export interface SourceStatsItem {
  stockSource: string;
  /** 本轮（当前持仓）股票数量 */
  count: number;
  /** 本轮未实现盈亏 */
  currentPnl: number;
  /** 本轮总成本（用于计算盈亏率） */
  currentCost: number;
  /** 历史已结束轮次数 */
  closedRoundCount: number;
  /** 历史已结束轮次累计盈亏 */
  closedPnl: number;
  /** 累计盈亏 = currentPnl + closedPnl */
  totalPnl: number;
  /** 累计盈亏率（基于本轮总成本） */
  totalPnlRatio: number;
}

/** 轮次期间某次复盘中的持股明细（历史记录模块的复盘数据） */
export interface ReviewHoldingInfo {
  /** 复盘时间 */
  reviewTime: string;
  /** 复盘标题 */
  reviewTitle: string;
  /** 持仓数量 */
  quantity: number | null;
  /** 成本价 */
  costPrice: number | null;
  /** 现价 */
  latestPrice: number | null;
  /** 市值 */
  marketValue: number | null;
  /** 盈亏 */
  unrealizedPnl: number | null;
  /** 盈亏率 */
  pnlRatio: number | null;
  /** 个人复盘笔记 */
  personalNote: string | null;
  /** AI复盘分析 */
  aiAnalysis: string | null;
  /** AI建议 */
  aiSuggestion: string | null;
}

/** 轮次详情（含关联交易 + 轮次期间的复盘数据） */
export interface RoundDetail extends TradingRound {
  trades: Trade[];
  /** 轮次时间范围内的复盘持股记录 */
  reviewHoldings: ReviewHoldingInfo[];
}

// --- 止损配置模块 ---

/** 止损配置 */
export interface StopLossConfig {
  stockCode: string;
  isActive: boolean;
  /** 警戒线（百分比） */
  warningLine?: number;
  /** 撤离线（百分比） */
  withdrawalLine?: number;
  /** 持股状态 */
  holdingStatus?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** 创建/更新止损配置请求 */
export interface SaveStopLossDto {
  stockCode: string;
  /** 警戒线（百分比） */
  warningLine?: number;
  /** 撤离线（百分比） */
  withdrawalLine?: number;
  /** 持股状态 */
  holdingStatus?: string;
}

// --- 持仓模块（扩展） ---

/** 持仓详情 */
export interface HoldingDetail extends HoldingView {
  /** 本轮次最高价 */
  highestPrice?: number;
  /** 当前轮次（上传驱动权威轮：轮号 + 开仓时间；不再依赖交易驱动的 trading_rounds） */
  currentRound?: {
    roundNumber: number;
    openDate: string;
    status: string;
  };
  /** 历史轮次 */
  roundHistory?: TradingRound[];
  /** 总轮回次数 */
  roundCount: number;
  /** 历史已结束轮次累计盈亏（清仓历史 unrealizedPnl 之和，不含当前轮浮动盈亏） */
  clearedPnl?: number;
  /** 当前轮次的原因和备注记录 */
  currentRoundRecords: StockRoundRecord[];
  /** 该股最新一条个人复盘（笔记 + AI 分析/建议） */
  latestReviewHolding?: ReviewHoldingInfo;
}

// --- 持仓模块 ---

/** 持仓视图 */
export interface HoldingView {
  stockCode: string;
  stockName: string;
  totalBuyQuantity: number;
  totalSellQuantity: number;
  holdingQuantity: number;
  avgBuyPrice: number;
  avgCostPrice: number;
  totalCost: number;
  latestPrice: number;
  marketValue: number;
  unrealizedPnl: number;
  pnlRatio: number;
  updatedAt: string;
  /** 本轮累计资金持有成本 */
  roundHoldingCost?: number;
  /** 警戒线（扩展字段，来自 stop_loss_configs） */
  warningLine?: number;
  /** 撤离线（百分比） */
  withdrawalLine?: number;
  /** 警戒价格（highestPrice * (100 - warningLine) / 100） */
  warningPrice?: number;
  /** 撤离价格（highestPrice * (100 - withdrawalLine) / 100） */
  withdrawalPrice?: number;
  /** 持股状态（扩展字段，来自 stop_loss_configs） */
  holdingStatus?: string;
  /** 危险等级（计算字段） */
  dangerLevel?: 'safe' | 'warning' | 'danger';
  /** 股票来源（数据字典：stock_source） */
  stockSource?: string;
  /** 股票标签（逗号分隔，数据字典：stock_tags，如 "长期,龙头"） */
  stockTags?: string;
  /** 当前跌落(%) */
  currentDrawdown?: number;
}

// --- 持仓快照模块 ---

/** 持仓快照记录 */
export interface HoldingSnapshot {
  id: number;
  snapshotDate: string;
  stockCode: string;
  stockName: string;
  quantity: number;
  latestPrice: number;
  costPrice: number;
  marketValue: number;
  /** 成本总额（含本轮累计资金持有成本后的股票成本） */
  totalCost: number;
  /** 当天资金持有成本 */
  dailyHoldingCost?: number;
  /** 本轮累计资金持有成本（截至本快照） */
  roundHoldingCost?: number;
  unrealizedPnl: number;
  pnlRatio: number;
  /** AI评估评分 */
  aiScore?: number;
  /** AI评估建议 */
  aiSuggestion?: string;
  /** AI评估理由 */
  aiReason?: string;
  /** 个人评估评分 */
  personalScore?: number;
  /** 个人评估建议 */
  personalSuggestion?: string;
  /** 个人评估理由 */
  personalReason?: string;
  /** 加权平均分 */
  weightedScore?: number;
  /** 评估得出的持股状态 */
  assessedStatus?: string;
  /** 最高盈利 */
  highestProfit?: number;
  /** 当前跌落(%) */
  currentDrawdown?: number;
  /** 最高价 */
  highestPrice?: number;
  /** 警戒线(%) */
  warningLine?: number;
  /** 撤离线(%) */
  withdrawalLine?: number;
  /** 警戒价格 */
  warningPrice?: number;
  /** 撤离价格 */
  withdrawalPrice?: number;
  /** 持股状态 */
  stockStatus?: string;
  /** DK状态（D/K，数据字典：dk_status） */
  dkStatus?: string | null;
  /** BOLL指标（数据字典：boll_status） */
  bollStatus?: string | null;
  /** SKDJ指标（数据字典：skdj_status） */
  skdjStatus?: string | null;
  /** MACD指标（数据字典：macd_status） */
  macdStatus?: string | null;
  /** 量能状态（数据字典：volume_status） */
  volumeStatus?: string | null;
  /** 危险等级 */
  dangerLevel?: string;
  /** 股价趋势: 连涨/连跌/横盘/无 */
  trendType?: string;
  /** 趋势持续天数 */
  trendDays?: number;
  createdAt: string;
}

/** 上传快照请求 */
export interface UploadSnapshotDto {
  content: string;
  snapshotDate?: string;
  title?: string;
  /** 是否覆盖同日期已有快照（true=先清理同日旧批次再上传） */
  overwrite?: boolean;
  /** 用户已确认为「新股/新债」的证券代码：跳过 K 线取价，按上传文本价计入 */
  newListingCodes?: string[];
}

/** 上传快照响应 */
export interface UploadSnapshotResult {
  message: string;
  snapshotDate: string;
  batchId: string;
  count: number;
  title?: string;
  /** 从渠道商自动匹配并回填来源的股票数量，用于前端提示 */
  channelMatchedCount?: number;
}

/** 上传快照同日预检结果（一个日期只能有一个快照） */
export interface SnapshotDateCheckResult {
  /** 该日期是否已存在快照批次 */
  exists: boolean;
  /** 已有批次 ID（exists 为 true 时返回） */
  batchId?: string;
  /** 快照日期 YYYY-MM-DD */
  snapshotDate?: string;
  /** 已有批次记录数 */
  stockCount?: number;
  /** 已有批次标题 */
  title?: string;
  /** 已有批次是否已关联复盘（未软删），覆盖后复盘将被删除 */
  reviewExists?: boolean;
}

/** 上传批次（列表用） */
export interface SnapshotBatchItem {
  batchId: string;
  snapshotDate: string;
  stockCount: number;
  title?: string;
  reviewId?: number | null;
  reviewStatus?: string | null;
}

/** 更新持股状态请求 */
export interface UpdateHoldingStatusDto {
  holdingStatus: string;
}

// --- 评估条件模块 ---

/** 评估条件项 */
export interface AssessmentConditionItem {
  conditionValue: string
  isMet: boolean
}

/** 保存评估条件请求 */
export interface SaveAssessmentConditionsDto {
  conditions: AssessmentConditionItem[]
}

// --- 信号模块 ---

/** 信号记录 */
export interface Signal {
  uuid: string;
  id: number;
  smsRecordId: number;
  sourceName: string;
  sourcePhone: string;
  stockCode: string;
  stockName: string;
  signalType: 'BUY' | 'SELL' | 'STOP_LOSS' | 'TAKE_PROFIT' | 'WATCH';
  suggestedPrice: number | null;
  signalTime: string;
  followed: boolean;
  relatedTradeId: number | null;
  parseConfidence: number;
  parseStatus: 'SUCCESS' | 'FAILED' | 'MANUAL';
  manualCorrected: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 触发信号请求 */
export interface TriggerSignalDto {
  tradeId?: number;
}

// --- 信号来源模块 ---

/** 信号来源 */
export interface SignalSource {
  id: number;
  sourceName: string;
  sourcePhone: string;
  keywordPattern: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 创建信号来源请求 */
export interface CreateSourceDto {
  sourceName: string;
  sourcePhone: string;
  keywordPattern: string;
  enabled: boolean;
}

/** 更新信号来源请求 */
export interface UpdateSourceDto {
  sourceName?: string;
  sourcePhone?: string;
  keywordPattern?: string;
  enabled?: boolean;
}

// --- 周计划模块 (v1.1) ---

/** 周计划状态 */
export type WeeklyPlanStatus = 'PENDING' | 'EXECUTED' | 'CANCELLED' | 'SKIPPED' | 'REVIEWED';

/** 计划模板 */
export interface PlanTemplate {
  id: number;
  uuid: string;
  /** 模板类型标识（如 BUY_STOCK/SELL_STOCK/POSITION_CTRL） */
  type: string;
  /** 模板名称（如 买入股票） */
  name: string;
  /** 默认操作方向 */
  action: 'BUY' | 'SELL' | 'WATCH';
  /** 默认优先级 */
  priority: number;
  /** 默认颜色 */
  color: string;
  /** 默认计划内容模板 */
  content?: string;
  /** 默认备注模板 */
  note?: string;
  /** 排序号 */
  sort: number;
  /** 是否启用 */
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 周计划 */
export interface WeeklyPlan {
  id: number;
  userId: number;
  stockCode: string;
  stockName: string;
  /** 计划标题（可选，默认取股票名） */
  title?: string | null;
  action: 'BUY' | 'SELL' | 'WATCH';
  targetPrice: number | null;
  weekYear: number | null;
  weekNumber: number | null;
  planYear: number | null;
  planMonth: number | null;
  planDate: string | null;
  weekStartDate: string | null;
  weekEndDate: string | null;
  note: string | null;
  priority: number;
  content: string | null;
  color: string;
  status: WeeklyPlanStatus;
  source: string;
  /** 来源定时规则 ID */
  scheduledPlanId?: number | null;
  /** 模板类型标识 */
  planType?: string;
  /** 多天计划组ID（UUID），单日计划为 NULL */
  groupId?: string | null;
  /** 多天计划结束日期（含），单日计划为 NULL */
  planEndDate?: string | null;
  executedTradeId: number | null;
  executedAt: string | null;
  targetReached: boolean | null;
  /** 完成度(0-100)，未达到目标时必填 */
  completionRate: number | null;
  actualPrice: number | null;
  reviewNote: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 创建周计划请求 */
export interface CreateWeeklyPlanDto {
  /** 股票代码（多天计划/无具体股票计划可空） */
  stockCode?: string;
  /** 股票名称（多天计划/无具体股票计划可空） */
  stockName?: string;
  /** 计划标题（可选，默认取股票名） */
  title?: string;
  action: 'BUY' | 'SELL' | 'WATCH';
  targetPrice?: number;
  planYear?: number;
  planMonth?: number;
  planDate?: string;
  /** 多天计划结束日期（含），与 planDate 同时传表示日期范围 */
  planEndDate?: string;
  weekYear?: number;
  weekNumber?: number;
  note?: string;
  priority?: 1 | 2 | 3;
  content?: string;
  color?: string;
  status?: string;
  /** 来源（MANUAL / SCHEDULE / SYSTEM） */
  source?: string;
  /** 来源定时规则 ID */
  scheduledPlanId?: number;
  /** 模板类型标识 */
  planType?: string;
  /** 组ID（编辑组计划时传入，新建多天计划时后端自动生成） */
  groupId?: string;
}

/** 更新周计划请求 */
export interface UpdateWeeklyPlanDto {
  stockCode?: string;
  stockName?: string;
  /** 计划标题 */
  title?: string;
  action?: 'BUY' | 'SELL' | 'WATCH';
  targetPrice?: number;
  planDate?: string;
  /** 多天计划结束日期（含） */
  planEndDate?: string;
  note?: string;
  priority?: 1 | 2 | 3;
  content?: string;
  color?: string;
  status?: string;
  /** 模板类型标识 */
  planType?: string;
  /** 是否同步更新同组所有计划（用于组计划编辑场景） */
  syncGroup?: boolean;
}

/** 批量删除计划请求 */
export interface DeletePlanBatchDto {
  /** 按 groupId 批量删除 */
  groupId?: string;
  /** 按 id 列表批量删除 */
  ids?: number[];
}

/** 批量删除计划响应 */
export interface DeletePlanBatchResult {
  count: number;
  ids: number[];
}

/** 更新周计划状态请求 */
export interface UpdatePlanStatusDto {
  status: WeeklyPlanStatus;
  executedTradeId?: number;
}

/** 复盘请求 */
export interface ReviewPlanDto {
  targetReached: boolean;
  /** 完成度(0-100)，未达到目标时必填 */
  completionRate?: number;
  actualPrice?: number;
  reviewNote?: string;
}

// --- 关注列表模块 (v1.1) ---

/** 关注列表 */
export interface WatchlistItem {
  uuid: string;
  id: number;
  userId: number;
  stockCode: string;
  stockName: string;
  source: 'SIGNAL' | 'MANUAL' | 'REVIEW';
  sourceChannel: string | null;
  sourceSignalId: number | null;
  note: string | null;
  dkStatus: string | null;
  bollStatus: string | null;
  aiSummary: string | null;
  aiRaw: string | null;
  evaluatedAt: string | null;
  status: 'WATCHING' | 'HOLDING' | 'EXITED';
  /** 用户可见主分类：EXITED > HOLDING > STOP_LOSS_BREAK > WATCHING（由 status + watchTag 派生） */
  category?: WatchlistCategory;
  /** 关注标识：STOP_LOSS_BREAK=止损破位（复盘自动打标） */
  watchTag: string | null;
  promotedTradeId: number | null;
  promotedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 创建关注列表请求 */
export interface CreateWatchlistDto {
  stockCode: string;
  stockName: string;
  /** 来源：MANUAL-手动添加 / SIGNAL-信号 / REVIEW-复盘清零转入 / SNAPSHOT-快照上传清零转入 */
  source?: 'SIGNAL' | 'MANUAL' | 'REVIEW' | 'SNAPSHOT';
  sourceChannel?: string;
  sourceSignalId?: number;
  note?: string;
  dkStatus?: string;
  bollStatus?: string;
  aiSummary?: string;
  aiRaw?: string;
  evaluatedAt?: string;
  /** 关注标识：STOP_LOSS_BREAK=止损破位 */
  watchTag?: string;
}

/** 关注股用户可见分类（4 类，来源/标识不再作为并列状态） */
export type WatchlistCategory = 'WATCHING' | 'HOLDING' | 'EXITED' | 'STOP_LOSS_BREAK';

/** 更新关注列表请求 */
export interface UpdateWatchlistDto {
  stockName?: string;
  note?: string;
  status?: 'WATCHING' | 'HOLDING' | 'EXITED';
  dkStatus?: string;
  bollStatus?: string;
  aiSummary?: string;
  aiRaw?: string;
  evaluatedAt?: string;
  /** 累计积分（复盘购入检查自动累计；不再派生关注级别） */
  watchScore?: number;
}

/** 关注转持有请求 */
export interface PromoteDto {
  tradeType: 'BUY' | 'SELL';
  quantity: number;
  price: number;
  tradeTime?: string;
}

/** 频道分组 */
export interface GroupedWatchlist {
  holding: WatchlistItem[];
  pastHolding: WatchlistItem[];
  watching: WatchlistItem[];
}

// --- 首页仪表盘 ---

/** 仪表盘数据 */
export interface DashboardSummary {
  holdingCount: number;
  todayTradeCount: number;
  activeSignalCount: number;
  watchlistCount: number;
  recentTrades: Trade[];
  holdings: HoldingView[];
}

// --- 系统配置模块 ---

/** 系统配置 */
export interface SysConfig {
  id: number;
  configKey: string;
  configValue: string;
  configName: string;
  configGroup: string;
  description: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 创建/更新系统配置请求 */
export interface SaveSysConfigDto {
  configKey: string;
  configValue: string;
  configName: string;
  configGroup?: string;
  description?: string;
  enabled?: boolean;
}

// --- AI 技能模块 ---

/** AI 技能记录（当前版本） */
export interface AiSkill {
  uuid: string;
  id: number;
  skillKey: string;
  skillName: string;
  description: string | null;
  category: string;
  path: string | null;
  /** 技能内容（SKILL.md 全文） */
  content: string | null;
  version: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** AI 技能历史版本记录 */
export interface AiSkillVersion {
  uuid: string;
  id: number;
  skillId: number;
  version: number;
  skillKey: string;
  skillName: string;
  description: string | null;
  category: string;
  path: string | null;
  /** 技能内容快照（SKILL.md 全文） */
  content: string | null;
  changeNote: string | null;
  createdAt: string;
}

/** 创建/更新 AI 技能请求 */
export interface SaveAiSkillDto {
  skillKey?: string;
  skillName?: string;
  description?: string;
  category?: string;
  path?: string;
  /** 技能内容（SKILL.md 全文） */
  content?: string;
  enabled?: boolean;
  /** 变更说明（编辑保存时记录，写入版本快照） */
  changeNote?: string;
}

/** 回滚请求 */
export interface RollbackSkillDto {
  /** 目标版本号，必填 */
  version: number;
}

// --- AI 大模型模块 ---

/** AI 大模型配置记录 */
export interface AiModel {
  uuid: string;
  id: number;
  /** 模型名称（用户自定义） */
  modelName: string;
  /** API 地址 */
  apiUrl: string;
  /** API Key（列表/详情返回时脱敏处理） */
  apiKey: string;
  /** 模型名 */
  model: string;
  /** 请求超时（毫秒） */
  timeout: number;
  /** 备注 */
  remark: string | null;
  /** 是否启用 */
  enabled: boolean;
  /** 是否默认模型 */
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 创建/更新 AI 大模型请求 */
export interface SaveAiModelDto {
  modelName?: string;
  apiUrl?: string;
  /** 编辑时传空字符串表示不修改原 Key */
  apiKey?: string;
  model?: string;
  timeout?: number;
  /** 输入单价（元/百万tokens），null=不计成本 */
  priceInput?: number | null;
  /** 输出单价（元/百万tokens），null=不计成本 */
  priceOutput?: number | null;
  remark?: string;
  enabled?: boolean;
}

// --- RAG 个人知识库 ---

/** RAG 配置保存请求（apiKey 留空表示不修改） */
export interface SaveRagConfigDto {
  baseUrl?: string;
  embeddingModel?: string;
  apiKey?: string;
  timeout?: number;
}

// --- 智能体模块（大模型 + Skills 调试台） ---

/** 创建/更新 智能体请求 */
export interface SaveAiModeDto {
  modeName?: string;
  description?: string;
  /** 自定义系统提示词（可空，技能内容自动追加在后；multi_agent 时为汇总 Agent 提示词） */
  systemPrompt?: string;
  /** 绑定技能 ID 列表 */
  skillIds?: number[];
  enabled?: boolean;
  /** 运行模式：single | multi_agent */
  runMode?: 'single' | 'multi_agent';
  /** 多 Agent 角色配置 JSON 字符串 */
  agentConfig?: string | null;
  /** 采样温度（可空，默认 0.1） */
  temperature?: number | null;
  /** 输出上限 tokens（可空，默认 6000；汇总步自动 ×2） */
  maxTokens?: number | null;
}

/** 智能体调试运行请求 */
export interface RunAiModeDto {
  /** 实际调用的大模型 id，必填 */
  modelId: number;
  /** 测试输入内容，必填 */
  input: string;
  /** 临时覆盖技能 ID 列表（缺省用模式绑定） */
  skillIds?: number[];
  /** 临时覆盖系统提示词（缺省用模式配置） */
  systemPrompt?: string;
  /** 为 true 时跳过热点的权威快照注入（用于个股分析，避免兄弟股 analysis 污染） */
  skipSnapshotEnrich?: boolean;
  /** 临时覆盖采样温度（缺省用模式配置）；工作流 llm 节点从节点 config 注入 */
  temperature?: number;
  /** 临时覆盖输出长度上限（缺省用模式配置） */
  maxTokens?: number;
  /** 临时覆盖本次 LLM 调用超时（毫秒）；工作流 llm 节点用节点 timeoutMs 注入，未传时仍用 ai_models.timeout */
  timeoutMs?: number;
  /**
   * 调用方用户 id（工作流 llm 节点透传 ctx.userId）。
   * 仅用于「单请求四角色」灰度白名单判定；不传=不命中白名单，行为与改造前一致。
   */
  userId?: number;
}

/** 智能体调试运行结果 */
export interface AiModeRunResult {
  /** 本次运行真实发生的 LLM 调用次数（含网络重试 / JSON 修复 / 占位纠偏重做） */
  llmCallCount?: number;
  /** 落库后的运行记录 */
  run: Record<string, any>;
  /** 拼装后的完整请求（URL/模型/messages 全文） */
  requestLog: string;
  /** LLM 原始返回文本 */
  responseLog: string;
  /** 解析出的 JSON 对象（失败时为 null） */
  parseResult: Record<string, any> | null;
  /** 解析状态：success|failed|none */
  parseStatus: string;
  /** 调用/解析失败时的可读错误（如汇总截断） */
  errorMessage?: string | null;
}

// --- 数据字典模块 ---

/** 数据字典 */
export interface DataDict {
  uuid: string;
  id: number;
  dictName: string | null;
  dictKey: string | null;
  dictLabel: string;
  dictValue: string;
  sort: number;
  enabled: boolean;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 创建/更新数据字典请求（新增字典值用） */
export interface SaveDataDictDto {
  dictName?: string;
  dictKey?: string;
  dictLabel: string;
  dictValue: string;
  sort?: number;
  enabled?: boolean;
  description?: string;
}

/** 创建字典类目请求（dictRowType 由后端写死为 CATALOG） */
export interface CreateDictTypeDto {
  dictName: string;
  dictKey: string;
}

// --- 日历事件模块 ---

/** 日历事件 */
export interface CalendarEvent {
  id: number;
  date: string;
  priority: 1 | 2 | 3;
  title: string;
  content: string;
  status: string;
  color: string;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 创建日历事件请求 */
export interface CreateCalendarEventDto {
  date: string;
  priority: 1 | 2 | 3;
  title: string;
  content: string;
  status?: string;
  color?: string;
  note?: string;
}

/** 更新日历事件请求 */
export interface UpdateCalendarEventDto {
  priority?: 1 | 2 | 3;
  title?: string;
  content?: string;
  status?: string;
  color?: string;
  note?: string;
}

// --- 股池模块 ---

/** 股价趋势类型 */
export type TrendType = '连涨' | '连跌' | '横盘' | '无';

/** 股池记录 */
export interface StockPoolItem {
  id: number;
  stockCode: string;
  stockName: string;
  /** 证券类型（STOCK/ETF/CB，数据字典：security_type） */
  securityType?: string;
  quantity?: number;
  costPrice?: number;
  latestPrice?: number;
  marketValue?: number;
  unrealizedPnl?: number;
  pnlRatio?: number;
  highestProfit?: number;
  /** 历史最大亏损（最负盈亏，用于亏损模式创新低提醒） */
  lowestProfit?: number;
  currentDrawdown?: number;
  highestPrice?: number;
  warningLine?: number;
  withdrawalLine?: number;
  /** 警戒价格（highestPrice * (100 - warningLine) / 100） */
  warningPrice?: number;
  /** 撤离价格（highestPrice * (100 - withdrawalLine) / 100） */
  withdrawalPrice?: number;
  stockStatus?: string;
  /** 市场状态：上升/下跌/震荡/超买/超卖（个人复盘弹窗确认，AI 推断辅助，空=未设置） */
  marketStatus?: string | null;
  /** 已处理的 AI 市场状态建议（个人复盘弹窗确认/跳过均记录，同一建议不重复提醒；空=未处理过） */
  marketStatusAck?: string | null;
  /** 股票类型（数据字典：stock_type，NORMAL普通股票/MAIN主力股票） */
  stockType?: string;
  /** DK状态（D/K，数据字典：dk_status） */
  dkStatus?: string;
  /** BOLL指标（下轨蓄势/持续突破/下跌企稳/中轨附近/上轨整理/上涨迟滞/上轨回落/下轨下探/持续下跌，数据字典：boll_status） */
  bollStatus?: string;
  /** SKDJ指标（金叉/趋势向上/死叉/趋势向下/上涨迟滞/下跌企稳，数据字典：skdj_status） */
  skdjStatus?: string;
  /** MACD指标（零轴上金叉/零轴下金叉/红柱放大/趋势向上/下跌企稳/绿柱缩短/上涨迟滞/零轴上死叉/零轴下死叉/趋势向下，数据字典：macd_status） */
  macdStatus?: string;
  /** 量能状态（数据字典：volume_status） */
  volumeStatus?: string | null;
  dangerLevel?: string;
  industry?: string;
  note?: string | null;
  /** 股票来源（数据字典：stock_source） */
  stockSource?: string;
  /** 渠道商调入价格区间（如 "10.50-12.80"） */
  channelBuyRange?: string;
  /** 渠道商建议止损区间（如 "9.50-10.00"） */
  channelStopLossRange?: string;
  /** 渠道商建议仓位（如 "30%"） */
  channelPosition?: string;
  /** 网格交易策略值（数据字典：grid_trading） */
  gridTrading?: string;
  /** 网格交易-基准价 */
  gridBasePrice?: number;
  /** 网格交易-卖出数量 */
  gridSellQty?: number;
  /** 网格交易-买入数量 */
  gridBuyQty?: number;
  /** 网格交易-冻结数量 */
  gridFrozenQty?: number;
  /** 网格交易-价格下限（网格下边界价） */
  gridPriceLowerLimit?: number;
  /** 网格交易推荐档位（系统自动计算，如 "3.2/3"） */
  gridTier?: string;
  /** 交易策略值（数据字典：trading_strategy） */
  tradingStrategy?: string;
  /** 股票锁定数量（与金额锁定二选一） */
  stockLock?: number;
  /** 金额锁定（与股票锁定二选一） */
  amountLock?: number;
  /** 止盈止损（数据字典：stop_profit_loss，ON=开启/OFF=关闭） */
  stopProfitLoss?: string;
  /** 止盈止损-基准价 */
  stopLossBasePrice?: number;
  /** 止盈止损-止盈价 */
  takeProfitPrice?: number;
  /** 止盈止损-是否回落卖出（数据字典：yes_no，YES/NO） */
  isPullbackSell?: string;
  /** 止盈止损-回落卖出百分比(%) */
  pullbackSellPercent?: number;
  /** 止盈止损-止损价 */
  stopLossPrice?: number;
  /** 止盈止损-委托数量 */
  orderQuantity?: number;
  /** 止盈止损-止损价来源（WARNING/WITHDRAWAL/MA8/CUSTOM） */
  stopLossSource?: string;
  /** 回落卖出-顶点价 */
  pullbackSellPeak?: number;
  /** 回落卖出-累计回落百分比 */
  pullbackSellCumulative?: number;
  /** 反弹买入-低点价 */
  bounceBuyLow?: number;
  /** 反弹买入-累计反弹百分比 */
  bounceBuyCumulative?: number;
  /** 本轮累计资金持有成本 */
  roundHoldingCost?: number;
  /** 欠缺备注（上传后自动生成） */
  remark?: string | null;
  /** 股价趋势: 连涨/连跌/横盘/无 */
  trendType?: string;
  /** 趋势持续天数 */
  trendDays?: number;
  createdAt: string;
  updatedAt: string;
}

/** 创建/更新股池请求 */
export interface SaveStockPoolDto {
  stockCode: string;
  stockName: string;
  /** 证券类型（STOCK/ETF/CB，数据字典：security_type） */
  securityType?: string;
  warningLine?: number;
  withdrawalLine?: number;
  stockStatus?: string;
  /** 市场状态：上升/下跌/震荡/超买/超卖（个人复盘弹窗确认后更新） */
  marketStatus?: string;
  /** 已处理的 AI 市场状态建议（确认/跳过均记录，同一建议不重复提醒） */
  marketStatusAck?: string;
  /** 股票类型（数据字典：stock_type，NORMAL普通股票/MAIN主力股票） */
  stockType?: string;
  /** DK状态（D/K，数据字典：dk_status） */
  dkStatus?: string;
  /** BOLL指标（下轨蓄势/持续突破/下跌企稳/中轨附近/上轨整理/上涨迟滞/上轨回落/下轨下探/持续下跌，数据字典：boll_status） */
  bollStatus?: string;
  /** SKDJ指标（金叉/趋势向上/死叉/趋势向下/上涨迟滞/下跌企稳，数据字典：skdj_status） */
  skdjStatus?: string;
  /** MACD指标（零轴上金叉/零轴下金叉/红柱放大/趋势向上/下跌企稳/绿柱缩短/上涨迟滞/零轴上死叉/零轴下死叉/趋势向下，数据字典：macd_status） */
  macdStatus?: string;
  /** 量能状态（数据字典：volume_status） */
  volumeStatus?: string;
  /** 板块（多选，英文逗号分隔板块名；来源：东财个股所属板块/用户手填） */
  industry?: string;
  note?: string;
  /** 股票来源（数据字典：stock_source） */
  stockSource?: string;
  /** 渠道商调入价格区间（如 "10.50-12.80"） */
  channelBuyRange?: string;
  /** 渠道商建议止损区间（如 "9.50-10.00"） */
  channelStopLossRange?: string;
  /** 渠道商建议仓位（如 "30%"） */
  channelPosition?: string;
  /** 网格交易策略值（数据字典：grid_trading） */
  gridTrading?: string;
  /** 网格交易-基准价 */
  gridBasePrice?: number;
  /** 网格交易-卖出数量 */
  gridSellQty?: number;
  /** 网格交易-买入数量 */
  gridBuyQty?: number;
  /** 网格交易-冻结数量 */
  gridFrozenQty?: number;
  /** 网格交易-价格下限（网格下边界价） */
  gridPriceLowerLimit?: number;
  /** 网格交易推荐档位 */
  gridTier?: string;
  /** 网格交易-冻结点列表（JSON 字符串数组，每项含 price/sellQty/buyQty/tier/createdAt） */
  gridFreezePoints?: string;
  /** 交易策略值（数据字典：trading_strategy） */
  tradingStrategy?: string;
  /** 股票锁定数量（与金额锁定二选一） */
  stockLock?: number;
  /** 金额锁定（与股票锁定二选一） */
  amountLock?: number;
  /** 止盈止损（数据字典：stop_profit_loss，ON=开启/OFF=关闭） */
  stopProfitLoss?: string;
  /** 止盈止损-基准价 */
  stopLossBasePrice?: number;
  /** 止盈止损-止盈价 */
  takeProfitPrice?: number;
  /** 止盈止损-是否回落卖出（数据字典：yes_no，YES/NO） */
  isPullbackSell?: string;
  /** 止盈止损-回落卖出百分比(%) */
  pullbackSellPercent?: number;
  /** 止盈止损-止损价 */
  stopLossPrice?: number;
  /** 止盈止损-委托数量 */
  orderQuantity?: number;
  /** 止盈止损-止损价来源（WARNING/WITHDRAWAL/MA8/CUSTOM） */
  stopLossSource?: string;
  /** 回落卖出-顶点价 */
  pullbackSellPeak?: number;
  /** 回落卖出-累计回落百分比 */
  pullbackSellCumulative?: number;
  /** 反弹买入-低点价 */
  bounceBuyLow?: number;
  /** 反弹买入-累计反弹百分比 */
  bounceBuyCumulative?: number;
  /** 欠缺备注（上传后自动生成） */
  remark?: string;
}

/** 手动调整最高盈利请求 */
export interface AdjustHighestProfitDto {
  /** 新的最高盈利值（元），支持两位小数
   *  允许输入任意数字（包括负数、低于当前盈亏的值），用于错过警戒线后重置、或新一轮买入场景
   */
  newHighestProfit: number;
}

// --- 股池轮次记录模块 ---

/** 股池轮次记录 */
export interface StockRoundRecord {
  uuid: string;
  id: number
  stockCode: string
  stockName: string
  roundNumber: number
  reason?: string | null
  note?: string | null
  createdAt: string
  updatedAt: string
}

/** 创建/更新轮次记录请求 */
export interface SaveStockRoundRecordDto {
  roundNumber: number
  reason?: string
  note?: string
}

// --- 复盘管理模块 ---

/** 复盘状态 */
export type ReviewStatus = 'PENDING' | 'PERSONAL_REVIEWED' | 'COMPLETED' | 'FAILED'

/** 复盘持股明细 */
export interface ReviewHolding {
  id?: number
  reviewId?: number
  stockCode: string
  stockName: string
  quantity?: number
  costPrice?: number
  latestPrice?: number
  marketValue?: number
  unrealizedPnl?: number
  pnlRatio?: number
  aiAnalysis?: string
  aiSuggestion?: string
  personalNote?: string
  /** 个人复盘状态：NULL-未编辑, DRAFT-草稿, COMPLETED-已完成 */
  personalReviewStatus?: string | null
  /** 股价趋势: 连涨/连跌/横盘/无（创建复盘时从快照复制） */
  trendType?: string
  /** 趋势持续天数 */
  trendDays?: number
  /** 使用档位（完成个人复盘时从 stock_pool 实时数据固化） */
  gridTier?: string
  /** 警戒价格（完成个人复盘时从 stock_pool 实时数据固化） */
  warningPrice?: number
  /** 撤离价格（完成个人复盘时从 stock_pool 实时数据固化） */
  withdrawalPrice?: number
  /** DK状态（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：dk_status） */
  dkStatus?: string | null
  /** BOLL指标（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：boll_status） */
  bollStatus?: string | null
  /** SKDJ指标（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：skdj_status） */
  skdjStatus?: string | null
  /** MACD指标（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：macd_status） */
  macdStatus?: string | null
  /** 量能状态（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：volume_status） */
  volumeStatus?: string | null
  createdAt?: string
  updatedAt?: string
}

/** 复盘记录 */
export interface ReviewRecord {
  id: number
  reviewTime: string
  title: string
  content?: string
  holdingData?: any
  aiReviewResult?: any
  status: ReviewStatus
  note?: string
  /** 今天总体感受 */
  overallFeeling?: string
  /** 今日持仓百分比 */
  positionPercent?: number
  createdAt: string
  updatedAt: string
  holdings?: ReviewHolding[]
}

/** 创建复盘请求 */
export interface CreateReviewDto {
  title: string
  reviewTime?: string
  content?: string
  note?: string
  /** 今天总体感受 */
  overallFeeling?: string
  /** 今日持仓百分比 */
  positionPercent?: number
  /** 关联的快照批次ID（取代 holdingData，数据从 holding_snapshots 读取） */
  batchId?: string
  /** 用户已确认为「新股/新债」的证券代码：跳过 K 线取价，使用快照价 */
  newListingCodes?: string[]
}

/** 更新复盘请求 */
export interface UpdateReviewDto {
  title?: string
  reviewTime?: string
  content?: string
  note?: string
  /** 今天总体感受 */
  overallFeeling?: string
  /** 今日持仓百分比 */
  positionPercent?: number
  status?: ReviewStatus
}

/** 批量保存个人复盘笔记请求 */
export interface SavePersonalReviewsDto {
  personalReviews: {
    holdingId: number
    personalNote: string
  }[]
}

/** 上传持股数据请求 */
export interface UploadHoldingDataDto {
  content: string
  title?: string
  reviewTime?: string
}

/** 定时计划周期类型 */
export type ScheduledRecurType = 'WEEKLY' | 'MONTHLY' | 'DELIVERY' | 'WORKDAY';

/** 定时计划任务类型 */
export type ScheduledTaskType = 'PLAN' | 'HOTSPOT_REFRESH' | 'AI_ANALYSIS' | 'WEEKLY_ANALYSIS' | 'MONTHLY_ANALYSIS';

/** 定时计划当日执行状态（仅控制自动调度，手动执行不影响） */
export type ScheduledRunStatus = 'PENDING' | 'DONE';

/** 定时计划规则 */
export interface ScheduledPlan {
  id: number;
  uuid: string;
  userId: number;
  name: string;
  enabled: boolean;
  taskType: ScheduledTaskType;
  recurType: ScheduledRecurType;
  recurValue: string;
  /** 交割日类型：INDEX_FUTURES / ETF_OPTIONS / A50，空=用户自建全量交割日提醒 */
  deliveryType: string | null;
  /** AI 盯盘分析规则内置提示词模板 */
  aiTemplate?: string | null;
  runTime: string | null;
  /** 是否提前一个工作日提醒（仅 MONTHLY 生效） */
  remindWorkdayBefore: boolean;
  action: 'BUY' | 'SELL' | 'WATCH';
  stockCode: string;
  stockName: string;
  content: string | null;
  priority: number;
  color: string;
  note: string | null;
  lastRunDate: string | null;
  runStatus: ScheduledRunStatus;
  statusDate: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 创建定时计划 */
export interface CreateScheduledPlanDto {
  name: string;
  enabled?: boolean;
  taskType?: ScheduledTaskType;
  recurType: ScheduledRecurType;
  recurValue?: string;
  /** 交割日类型：INDEX_FUTURES / ETF_OPTIONS / A50（内置交割日规则专用，空=用户自建全量交割日提醒） */
  deliveryType?: string;
  /** AI 盯盘分析规则内置提示词模板 */
  aiTemplate?: string;
  runTime?: string | null;
  /** 是否提前一个工作日提醒（仅 MONTHLY 生效） */
  remindWorkdayBefore?: boolean;
  action?: 'BUY' | 'SELL' | 'WATCH';
  stockCode?: string;
  stockName?: string;
  content?: string;
  priority?: 1 | 2 | 3;
  color?: string;
  note?: string;
}

/** 更新定时计划 */
export interface UpdateScheduledPlanDto {
  name?: string;
  enabled?: boolean;
  taskType?: ScheduledTaskType;
  recurType?: ScheduledRecurType;
  recurValue?: string;
  /** 交割日类型：INDEX_FUTURES / ETF_OPTIONS / A50（内置交割日规则专用） */
  deliveryType?: string;
  /** AI 盯盘分析规则内置提示词模板 */
  aiTemplate?: string;
  runTime?: string | null;
  /** 是否提前一个工作日提醒（仅 MONTHLY 生效） */
  remindWorkdayBefore?: boolean;
  action?: 'BUY' | 'SELL' | 'WATCH';
  stockCode?: string;
  stockName?: string;
  content?: string;
  priority?: 1 | 2 | 3;
  color?: string;
  note?: string;
}

/** 定时计划 AI 盯盘运行结果 */
export interface ScheduledAiRun {
  id: number;
  uuid: string;
  userId: number;
  ruleId: number;
  planDate: string;
  runTime: string | null;
  name: string;
  direction: string | null;
  template: string | null;
  input: string | null;
  /** LLM 原始返回文本 */
  result: string | null;
  /** 解析后的结构化 JSON（AI 返回信封） */
  parseResult: Record<string, any> | null;
  status: string;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

// --- 概念板块库模块 ---

/** 概念板块列表/详情项 */
export interface ConceptBoardItem {
  id: number;
  uuid: string;
  name: string;
  remark?: string | null;
  /** 成分股数量 */
  stockCount: number;
  createdAt: string | Date;
  updatedAt: string | Date;
}

/** 概念板块成分股 */
export interface ConceptBoardStockItem {
  id: number;
  uuid: string;
  conceptId: number;
  stockCode: string;
  stockName: string;
  note?: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

/** 创建概念板块 */
export interface CreateConceptBoardDto {
  name: string;
  /** 东财板块码，如 BK1408 */
  boardCode?: string | null;
  remark?: string;
}

/** 更新概念板块 */
export interface UpdateConceptBoardDto {
  name?: string;
  boardCode?: string | null;
  remark?: string;
}

/** 添加/更新单条成分股 */
export interface SaveConceptBoardStockDto {
  stockCode: string;
  stockName: string;
  note?: string;
}

/** 整表替换成分股 */
export interface ReplaceConceptBoardStocksDto {
  stocks: SaveConceptBoardStockDto[];
}

// --- 投资板块 ---

/** 投资板块选择项（联查概念名称/板块码） */
export interface MonthlySectorSelectionItem {
  id: number;
  uuid: string;
  conceptId: number;
  conceptName: string;
  boardCode?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 保存投资板块（替换式：conceptIds 为完整选择，1~5 个） */
export interface SaveMonthlySectorSelectionDto {
  conceptIds: number[];
}

/** 概念板块热度项（有效期窗口内积分，可为负；未命中为 null） */
export interface SectorHeatItem {
  conceptId: number;
  name: string;
  boardCode: string | null;
  heat: number | null;
}

// --- 渠道商管理 ---

/** 渠道商列表/详情项 */
export interface ChannelItem {
  id: number;
  uuid: string;
  name: string;
  enabled: boolean;
  remark?: string | null;
  /** 股票数量 */
  stockCount: number;
  /** 当前持仓盈亏（未实现） */
  currentPnl: number;
  /** 已实现盈亏（已结束交易轮次） */
  realizedPnl: number;
  /** 累计盈亏 = currentPnl + realizedPnl */
  totalPnl: number;
  /** 当前持仓只数 */
  holdingCount: number;
  createdAt: string | Date;
  updatedAt: string | Date;
}

/** 渠道商股票 */
export interface ChannelStockItem {
  id: number;
  uuid: string;
  channelId: number;
  stockCode: string;
  stockName: string;
  buyRange?: string | null;
  stopLossRange?: string | null;
  position?: string | null;
  note?: string | null;
  /** 纳入关注时间；null=未纳入 */
  syncedAt?: string | Date | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

/** 创建渠道商 */
export interface CreateChannelDto {
  name: string;
  enabled?: boolean;
  remark?: string;
}

/** 更新渠道商 */
export interface UpdateChannelDto {
  name?: string;
  enabled?: boolean;
  remark?: string | null;
}

/** 添加/更新单条渠道商股票 */
export interface SaveChannelStockDto {
  stockCode: string;
  stockName: string;
  buyRange?: string;
  stopLossRange?: string;
  position?: string;
  note?: string;
}

/** 批量纳入关注股票 */
export interface PromoteBatchDto {
  ids: number[];
}

// --- 投资关注事件 ---

export type InvestmentEventLevel = 'HIGH' | 'MEDIUM' | 'LOW';
export type InvestmentEventStatus = 'FOLLOWING' | 'URGENT' | 'IGNORED' | 'DEFERRED';
export type InvestmentEventAiEvalStatus = 'PENDING' | 'AI_RUNNING' | 'AI_DONE' | 'AI_PARTIAL' | 'AI_ERROR';
export type InvestmentEventFactStatus =
  | 'VERIFIED'
  | 'PARTIALLY_VERIFIED'
  | 'REFUTED'
  | 'DISPUTED'
  | 'UNVERIFIABLE'
  | 'NOT_CHECKED';
export type InvestmentEventImpactDirection = 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL' | 'MIXED' | 'UNKNOWN';
export type InvestmentEventImpactStrength = 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';
export type InvestmentEventAnalysisTriggerType = 'AI' | 'MANUAL_CORRECTION';

export interface InvestmentEventEvidenceItem {
  evidenceId: string;
  sourceLevel: 'A' | 'B' | 'C';
  publisher: string;
  title: string;
  url: string;
  publishedAt: string | null;
  excerpt: string;
  stance: 'SUPPORT' | 'REFUTE' | 'CONTEXT';
}

export interface InvestmentEventHistoricalCase {
  historyId?: string;
  title: string;
  eventDate: string | null;
  publishedAt: string | null;
  summary: string;
  similarity: number | null;
  difference?: string;
  sourceUrl: string | null;
}

export interface InvestmentEventImpactSector {
  rawName?: string;
  sectorCode: string | null;
  sectorName: string;
  direction: InvestmentEventImpactDirection;
  strength: InvestmentEventImpactStrength;
  relevance: 'DIRECT' | 'INDIRECT';
  matchSource?: 'EXACT_CODE' | 'EXACT_NAME' | 'ALIAS' | 'AI' | 'MANUAL';
  reason?: string;
  confidence?: number | null;
}

export interface InvestmentEventImpactStock {
  code: string;
  name: string;
  direction: InvestmentEventImpactDirection;
  reason?: string;
  confidence?: number | null;
}

export interface InvestmentEventAnalysisResultV2 {
  schemaVersion: 'investment-event-analysis/v2';
  summary: string;
  verification: {
    status: InvestmentEventFactStatus;
    confidence: number | null;
    conclusion: string;
    evidence: InvestmentEventEvidenceItem[];
    errorCode?: string | null;
  };
  historicalCases: {
    status: 'FOUND' | 'NONE_FOUND' | 'INSUFFICIENT_DATA';
    conclusion: string;
    items: InvestmentEventHistoricalCase[];
  };
  impact: {
    direction: InvestmentEventImpactDirection;
    strength: InvestmentEventImpactStrength;
    startDate: string | null;
    endDate: string | null;
    longTerm: boolean;
    periodBasis: string;
    transmission: string;
    sectors: InvestmentEventImpactSector[];
    stocks: InvestmentEventImpactStock[];
    risks: string[];
  };
  generatedAt: string;
  informationCutoffAt: string;
  disclaimer: string;
  meta?: Record<string, any>;
}

export interface InvestmentEventAnalysisVersion {
  id: number;
  eventId: number;
  revisionId: number;
  versionNo: number;
  triggerType: InvestmentEventAnalysisTriggerType;
  parentVersionId?: number | null;
  workflowRunId?: number | null;
  aiModeId?: number | null;
  aiModelId?: number | null;
  schemaVersion: string;
  factStatus: InvestmentEventFactStatus;
  impactDirection: InvestmentEventImpactDirection;
  impactStrength: InvestmentEventImpactStrength;
  impactStartDate?: string | null;
  impactEndDate?: string | null;
  longTerm: boolean;
  informationCutoffAt?: string | null;
  generatedAt: string;
  status: 'SUCCESS' | 'PARTIAL';
  errorCode?: string | null;
  result?: InvestmentEventAnalysisResultV2 | null;
}

export interface InvestmentEventSectorSummary {
  sectorCode: string | null;
  sectorName: string;
  direction: InvestmentEventImpactDirection;
  strength: InvestmentEventImpactStrength;
  matchSource?: string;
}

/** 事件-股票关联来源：MANUAL 手动 / AI 自动 */
export type InvestmentEventStockSource = 'MANUAL' | 'AI';

/** 关注事件关联股票条目 */
export interface InvestmentEventStock {
  id: number;
  eventId: number;
  stockCode: string;
  stockName?: string;
  /** 影响方向：利好/利空/中性 */
  impact?: string;
  /** 关联理由 */
  reason?: string | null;
  /** 来源：MANUAL手动 / AI自动 */
  source: InvestmentEventStockSource;
}

/** 创建/更新事件时提交的关联股票 */
export interface InvestmentEventStockInput {
  stockCode: string;
  stockName?: string;
}

/** 按股票代码查询关联事件（个人复盘展示用）：事件字段 + 关联方向/来源 */
export interface InvestmentEventByStockItem extends InvestmentEventItem {
  /** 该股在此事件中的影响方向：利好/利空/中性 */
  impact?: string;
  /** 关联来源：MANUAL手动 / AI自动 */
  linkSource?: InvestmentEventStockSource;
}

export interface InvestmentEventItem {
  id: number;
  uuid: string;
  title: string;
  content?: string | null;
  occurredAt: string;
  followedAt: string;
  /** 关注到期时间（NULL=不限期） */
  followExpireAt?: string | null;
  level: InvestmentEventLevel;
  status: InvestmentEventStatus;
  aiEvalStatus: InvestmentEventAiEvalStatus;
  aiSuggest?: string | null;
  aiRaw?: string | null;
  evaluatedAt?: string | null;
  note?: string | null;
  currentRevisionId?: number | null;
  currentAnalysisVersionId?: number | null;
  factStatus?: InvestmentEventFactStatus;
  impactDirection?: InvestmentEventImpactDirection;
  impactStrength?: InvestmentEventImpactStrength;
  impactStartDate?: string | null;
  impactEndDate?: string | null;
  longTerm?: boolean;
  /** 原文修订已变更而当前分析版本尚未匹配 */
  analysisStale?: boolean;
  /** 当前版本波及板块摘要 */
  sectors?: InvestmentEventSectorSummary[];
  /** 详情接口返回的当前分析版本（含解析结果） */
  currentAnalysis?: InvestmentEventAnalysisVersion | null;
  createdAt: string;
  updatedAt: string;
  /** 关联股票列表（手动 + AI 自动） */
  stocks?: InvestmentEventStock[];
}

export interface CreateInvestmentEventDto {
  title: string;
  content?: string;
  occurredAt: string;
  level?: InvestmentEventLevel;
  status?: InvestmentEventStatus;
  note?: string;
  /** 关注到期时间（null=不限期，选填） */
  followExpireAt?: string | null;
  /** 手动关联股票（选填） */
  stockCodes?: InvestmentEventStockInput[];
}

export interface UpdateInvestmentEventDto {
  title?: string;
  content?: string;
  occurredAt?: string;
  level?: InvestmentEventLevel;
  status?: InvestmentEventStatus;
  note?: string;
  /** 关注到期时间（undefined=不改，null=改为不限期） */
  followExpireAt?: string | null;
  /** 手动关联股票（传空数组表示清空手动关联） */
  stockCodes?: InvestmentEventStockInput[];
}

export interface InvestmentEventListQuery {
  page?: number;
  pageSize?: number;
  keyword?: string;
  status?: InvestmentEventStatus;
  level?: InvestmentEventLevel;
  aiEvalStatus?: InvestmentEventAiEvalStatus;
  factStatus?: InvestmentEventFactStatus;
  impactDirection?: InvestmentEventImpactDirection;
  sector?: string;
  effectiveDate?: string;
}

export interface ImpactAssessmentDto {
  impactStartDate?: string | null;
  impactEndDate?: string | null;
  longTerm?: boolean;
  direction?: InvestmentEventImpactDirection;
  strength?: InvestmentEventImpactStrength;
  sectors?: Array<{
    rawName?: string;
    sectorCode?: string | null;
    sectorName: string;
    direction?: InvestmentEventImpactDirection;
    strength?: InvestmentEventImpactStrength;
    relevance?: 'DIRECT' | 'INDIRECT';
    reason?: string;
  }>;
}

export type ReviewEventView = 'AS_OF' | 'LATEST';
export interface ReviewEventScopeSector {
  sectorCode: string | null;
  sectorName: string;
  sources: Array<{ source: string; retrospective: boolean; tradeDate?: string | null }>;
}
export interface ReviewEventStockScope {
  stockCode: string;
  stockName: string;
  sectorCodes: string[];
  sectorNames: string[];
}
export interface ReviewEventItem {
  eventId: number;
  title: string;
  summary: string;
  factStatus: InvestmentEventFactStatus;
  impactDirection: InvestmentEventImpactDirection;
  impactStrength: InvestmentEventImpactStrength;
  impactStartDate: string | null;
  impactEndDate: string | null;
  longTerm: boolean;
  analysisVersionId: number | null;
  revisionId: number | null;
  generatedAt: string | null;
  informationCutoffAt: string | null;
  sectors: InvestmentEventSectorSummary[];
  directStockCodes: string[];
  matchedSectors: Array<{ sectorCode: string | null; sectorName: string; matchSource: string }>;
  reasonCode: string;
  reasonLabel: string;
  ruleOnly?: boolean;
  degraded?: boolean;
}
export interface ReviewEventContext {
  view: ReviewEventView;
  reviewDate: string;
  cutoffAt: string;
  scopeHash: string;
  scope: {
    sectors: ReviewEventScopeSector[];
    stockScopes: ReviewEventStockScope[];
  };
  included: ReviewEventItem[];
  pending: ReviewEventItem[];
  excluded: ReviewEventItem[];
  byStock: Array<{ stockCode: string; stockName: string; eventIds: number[] }>;
  screening: {
    status: 'NOT_RUN' | 'DONE' | 'NO_CANDIDATES' | 'DEGRADED';
    runId: number | null;
    degraded: boolean;
    warning?: string | null;
    truncated: boolean;
    candidateTotal: number;
    modelId?: number | null;
    modeId?: number | null;
  };
  needsScreen?: boolean;
  generatedAt: string;
}

export interface BatchCreateInvestmentEventsDto {
  items: CreateInvestmentEventDto[];
}

export interface BatchCreateInvestmentEventsResult {
  successCount: number;
  failCount: number;
  errors: Array<{ index: number; title?: string; message: string }>;
  items: InvestmentEventItem[];
}

// ---------- 备忘录 ----------
/** 备忘规则类型：季节性潜伏 / 事件驱动 / 政策驱动 / 资金面 / 风险提醒 / 其他 */
export type MemoRuleType = 'SEASONAL' | 'EVENT' | 'POLICY' | 'CAPITAL' | 'RISK' | 'OTHER';
/** 备忘动作：买入 / 关注 / 卖出 */
export type MemoAction = 'BUY' | 'WATCH' | 'SELL';
/** 备忘影响方向：利好 / 利空 / 中性 */
export type MemoImpactDirection = 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL';

/** 备忘影响标的：股票或板块 */
export interface MemoTargetDto {
  targetType: 'STOCK' | 'SECTOR';
  /** 股票 6 位代码或板块名称 */
  targetCode: string;
  /** 股票名称或板块名称 */
  targetName?: string;
}

export interface Memo {
  id: number;
  uuid: string;
  stockCode?: string;
  stockName?: string;
  ruleType?: MemoRuleType;
  /** 适用月份：1-12，逗号分隔（如 '3,9'） */
  months?: string;
  action?: MemoAction;
  /** 关联板块名称（兼容旧数据） */
  sectorName?: string;
  /** 事件/影响生效开始日（YYYY-MM-DD） */
  eventStartDate?: string | null;
  /** 事件/影响生效结束日（YYYY-MM-DD，空=长期有效） */
  eventEndDate?: string | null;
  /** 影响方向 */
  impactDirection?: MemoImpactDirection | '';
  /** 影响说明 */
  impactNote?: string;
  /** 影响标的（股票/板块可多选） */
  targets: MemoTargetDto[];
  title?: string;
  content?: string | null;
  priority?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMemoDto {
  title?: string;
  content?: string;
  priority?: number;
  stockCode?: string;
  stockName?: string;
  ruleType?: string;
  months?: string;
  action?: string;
  sectorName?: string;
  eventStartDate?: string | null;
  eventEndDate?: string | null;
  impactDirection?: string;
  impactNote?: string;
  targets?: MemoTargetDto[];
}

export interface UpdateMemoDto {
  title?: string;
  content?: string;
  priority?: number;
  stockCode?: string;
  stockName?: string;
  ruleType?: string;
  months?: string;
  action?: string;
  sectorName?: string;
  eventStartDate?: string | null;
  eventEndDate?: string | null;
  impactDirection?: string;
  impactNote?: string;
  targets?: MemoTargetDto[];
}

export interface MemoListQuery {
  page?: number;
  pageSize?: number;
  /** 优先级：1=高 2=中 3=低；缺省返回全部 */
  priority?: 1 | 2 | 3;
  /** 规则类型筛选 */
  ruleType?: MemoRuleType;
  /** 适用月份筛选（1-12） */
  month?: number;
  /** 动作筛选 */
  action?: MemoAction;
  keyword?: string;
}
