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
}

// --- 信号模块 ---

/** 信号记录 */
export interface Signal {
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

/** 周计划 */
export interface WeeklyPlan {
  id: number;
  userId: number;
  stockCode: string;
  stockName: string;
  action: 'BUY' | 'SELL' | 'WATCH';
  targetPrice: number | null;
  weekYear: number;
  weekNumber: number;
  weekStartDate: string;
  weekEndDate: string;
  note: string | null;
  status: 'PENDING' | 'EXECUTED' | 'CANCELLED' | 'SKIPPED' | 'REVIEWED';
  source: string;
  executedTradeId: number | null;
  executedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 创建周计划请求 */
export interface CreateWeeklyPlanDto {
  stockCode: string;
  stockName: string;
  action: 'BUY' | 'SELL' | 'WATCH';
  targetPrice?: number;
  weekYear: number;
  weekNumber: number;
  note?: string;
}

/** 更新周计划请求 */
export interface UpdateWeeklyPlanDto {
  stockCode?: string;
  stockName?: string;
  action?: 'BUY' | 'SELL' | 'WATCH';
  targetPrice?: number;
  note?: string;
}

/** 更新周计划状态请求 */
export interface UpdatePlanStatusDto {
  status: 'PENDING' | 'EXECUTED' | 'CANCELLED';
  executedTradeId?: number;
}

// --- 关注列表模块 (v1.1) ---

/** 关注列表 */
export interface WatchlistItem {
  id: number;
  userId: number;
  stockCode: string;
  stockName: string;
  source: 'SIGNAL' | 'MANUAL';
  sourceChannel: string | null;
  sourceSignalId: number | null;
  note: string | null;
  status: 'WATCHING' | 'HOLDING' | 'PAST_HOLDING';
  promotedTradeId: number | null;
  promotedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 创建关注列表请求 */
export interface CreateWatchlistDto {
  stockCode: string;
  stockName: string;
  source?: 'SIGNAL' | 'MANUAL';
  sourceChannel?: string;
  sourceSignalId?: number;
  note?: string;
}

/** 更新关注列表请求 */
export interface UpdateWatchlistDto {
  stockName?: string;
  note?: string;
  status?: 'WATCHING' | 'HOLDING' | 'PAST_HOLDING';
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
