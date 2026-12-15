import { mysqlTable, bigint, varchar, text, mediumtext, longtext, decimal, int, boolean, mysqlEnum, date, json, index, unique } from 'drizzle-orm/mysql-core';
import { beijingDateTime as datetime } from './beijing-datetime.js';

/**
 * 所有 Date 模式 DATETIME 统一使用北京时间字面值与 +08 解析。
 * DATE 日历日仍使用 Drizzle 原生 date，不做时区平移。
 */
const localDateTime = datetime;

// ============================================================
// Drizzle ORM Schema 定义 — 8张表
// ============================================================

/**
 * 短信原始记录表 sms_records
 */
export const smsRecords = mysqlTable('sms_records', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  deviceId: varchar('device_id', { length: 64 }).notNull(),
  senderPhone: varchar('sender_phone', { length: 20 }).notNull(),
  smsContent: text('sms_content').notNull(),
  smsTime: datetime('sms_time').notNull(),
  smsType: mysqlEnum('sms_type', ['TRADE_CONFIRM', 'MEMBER_SIGNAL', 'UNKNOWN']).default('UNKNOWN').notNull(),
  contentHash: varchar('content_hash', { length: 64 }).notNull(),
  uploadStatus: mysqlEnum('upload_status', ['PENDING', 'UPLOADED', 'FAILED']).default('PENDING').notNull(),
  parseStatus: mysqlEnum('parse_status', ['PENDING', 'PARSED', 'FAILED', 'MANUAL']).default('PENDING').notNull(),
  uploadedAt: datetime('uploaded_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 股池表 stock_pool
 * 存储股票当前状态，作为所有股票数据查询的唯一数据源
 * 上传快照时自动更新动态字段，用户手动编辑元数据字段
 */
export const stockPool = mysqlTable('stock_pool', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 证券代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 证券名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 证券类型（STOCK/ETF/CB，数据字典：security_type） */
  securityType: varchar('security_type', { length: 16 }).default('STOCK').notNull(),
  /** 持仓数量 */
  quantity: int('quantity').default(0),
  /** 成本价（含本轮累计资金持有成本摊入后） */
  costPrice: decimal('cost_price', { precision: 10, scale: 3 }),
  /** 最新价 */
  latestPrice: decimal('latest_price', { precision: 10, scale: 3 }),
  /** 市值 */
  marketValue: decimal('market_value', { precision: 14, scale: 2 }),
  /** 盈亏金额 */
  unrealizedPnl: decimal('unrealized_pnl', { precision: 14, scale: 2 }),
  /** 盈亏率(%) */
  pnlRatio: decimal('pnl_ratio', { precision: 8, scale: 2 }),
  /** 最高盈利 */
  highestProfit: decimal('highest_profit', { precision: 14, scale: 2 }),
  /** 历史最大亏损（最负盈亏，用于亏损模式创新低提醒） */
  lowestProfit: decimal('lowest_profit', { precision: 14, scale: 2 }),
  /** 当前跌落(%) */
  currentDrawdown: decimal('current_drawdown', { precision: 8, scale: 2 }),
  /** 最高价（用于计算最高盈利和当前跌落） */
  highestPrice: decimal('highest_price', { precision: 10, scale: 3 }),
  /** 警戒线(%) */
  warningLine: decimal('warning_line', { precision: 5, scale: 2 }),
  /** 撤离线(%) */
  withdrawalLine: decimal('withdrawal_line', { precision: 5, scale: 2 }),
  /** 警戒价格（highestPrice * (100 - warningLine) / 100） */
  warningPrice: decimal('warning_price', { precision: 10, scale: 3 }),
  /** 撤离价格（highestPrice * (100 - withdrawalLine) / 100） */
  withdrawalPrice: decimal('withdrawal_price', { precision: 10, scale: 3 }),
  /** 持股状态：持有/试探/稳定/紧急/撤离 */
  stockStatus: varchar('stock_status', { length: 16 }).default('持有'),
  /** 市场状态：上升/下跌/震荡/超买/超卖（个人复盘弹窗确认，AI 推断辅助，空=未设置） */
  marketStatus: varchar('market_status', { length: 16 }),
  /** 已处理的 AI 市场状态建议（个人复盘弹窗确认/跳过时记录，同一建议不重复提醒；空=未处理过） */
  marketStatusAck: varchar('market_status_ack', { length: 16 }),
  /** 股票类型（数据字典：stock_type，NORMAL普通股票/MAIN主力股票） */
  stockType: varchar('stock_type', { length: 16 }).default('NORMAL'),
  /** DK状态（D/K，用户在策略配置中手动设置，数据字典：dk_status） */
  dkStatus: varchar('dk_status', { length: 16 }),
  /** BOLL指标（下轨蓄势/持续突破/下跌企稳/中轨附近/上轨整理/上涨迟滞/上轨回落/下轨下探/持续下跌，用户在股票指标中手动设置，数据字典：boll_status） */
  bollStatus: varchar('boll_status', { length: 16 }),
  /** SKDJ指标（金叉/趋势向上/死叉/趋势向下/上涨迟滞/下跌企稳，用户在股票指标中手动设置，数据字典：skdj_status） */
  skdjStatus: varchar('skdj_status', { length: 16 }),
  /** MACD指标（零轴上金叉/零轴下金叉/红柱放大/趋势向上/下跌企稳/绿柱缩短/上涨迟滞/零轴上死叉/零轴下死叉/趋势向下，用户在股票指标中手动设置，数据字典：macd_status） */
  macdStatus: varchar('macd_status', { length: 16 }),
  /** 量能状态（放量上涨/放量下跌/缩量上涨/缩量下跌/平量/天量/地量/放量滞涨，用户在股票指标中手动设置，数据字典：volume_status） */
  volumeStatus: varchar('volume_status', { length: 16 }),
  /** 是否盈利（highestProfit >= profit_buffer_threshold 时为 true） */
  isProfit: boolean('is_profit').default(false).notNull(),
  /** 危险等级：safe/warning/danger */
  dangerLevel: varchar('danger_level', { length: 16 }).default('safe'),
  /** 板块（多选，英文逗号分隔板块名；来源：东财个股所属板块/用户手填） */
  industry: varchar('industry', { length: 512 }),
  /** 备注 */
  note: text('note'),
  /** 股票来源（数据字典：stock_source） */
  stockSource: varchar('stock_source', { length: 32 }),
  /** 渠道商调入价格区间（如 "10.50-12.80"） */
  channelBuyRange: varchar('channel_buy_range', { length: 64 }),
  /** 渠道商建议止损区间（如 "9.50-10.00"） */
  channelStopLossRange: varchar('channel_stop_loss_range', { length: 64 }),
  /** 渠道商建议仓位（如 "30%"） */
  channelPosition: varchar('channel_position', { length: 32 }),
  /** 网格交易策略值（数据字典：grid_trading） */
  gridTrading: varchar('grid_trading', { length: 32 }),
  /** 网格交易-基准价 */
  gridBasePrice: decimal('grid_base_price', { precision: 10, scale: 3 }),
  /** 网格交易-卖出数量 */
  gridSellQty: int('grid_sell_qty'),
  /** 网格交易-买入数量 */
  gridBuyQty: int('grid_buy_qty'),
  /** 网格交易-冻结数量（冻结、不参与自动买卖的股数） */
  gridFrozenQty: int('grid_frozen_qty'),
  /** 网格交易-价格下限（网格下边界价） */
  gridPriceLowerLimit: decimal('grid_price_lower_limit', { precision: 10, scale: 3 }),
  /** 网格交易推荐档位（系统自动计算，如 "3.2/3"） */
  gridTier: varchar('grid_tier', { length: 32 }),
  /** 网格交易-冻结点列表（JSON 字符串数组，每项含 price/sellQty/buyQty/tier/createdAt） */
  gridFreezePoints: text('grid_freeze_points'),
  /** 网格监控-即将买入价（base × (1 − 买档%/100)，每分钟 Job 计算落库） */
  gridNextBuyPrice: decimal('grid_next_buy_price', { precision: 10, scale: 3 }),
  /** 网格监控-即将卖出价（base × (1 + 卖档%/100)，每分钟 Job 计算落库） */
  gridNextSellPrice: decimal('grid_next_sell_price', { precision: 10, scale: 3 }),
  /** 网格监控-最新价（Job 批量取实时行情写入，非静态快照） */
  gridMonitorPrice: decimal('grid_monitor_price', { precision: 10, scale: 3 }),
  /** 网格监控-买入触发标记（|最新价−即将买入价|/即将买入价 ≤ 0.5%） */
  gridMonitorBuyTrigger: boolean('grid_monitor_buy_trigger').default(false),
  /** 网格监控-卖出触发标记（|最新价−即将卖出价|/即将卖出价 ≤ 0.5%） */
  gridMonitorSellTrigger: boolean('grid_monitor_sell_trigger').default(false),
  /** 网格监控-最后检查时间 */
  gridMonitorAt: datetime('grid_monitor_at'),
  /** 股票标签（逗号分隔，数据字典：stock_tags，如 "长期,龙头"） */
  stockTags: varchar('stock_tags', { length: 64 }),
  /** 交易策略值（数据字典：trading_strategy） */
  tradingStrategy: varchar('trading_strategy', { length: 32 }),
  /** 股票锁定数量（与金额锁定二选一） */
  stockLock: int('stock_lock'),
  /** 金额锁定（与股票锁定二选一） */
  amountLock: decimal('amount_lock', { precision: 14, scale: 2 }),
  /** 止盈止损（数据字典：stop_profit_loss，ON=开启/OFF=关闭） */
  stopProfitLoss: varchar('stop_profit_loss', { length: 16 }),
  /** 止盈止损-基准价 */
  stopLossBasePrice: decimal('stop_loss_base_price', { precision: 10, scale: 3 }),
  /** 止盈止损-止盈价 */
  takeProfitPrice: decimal('take_profit_price', { precision: 10, scale: 3 }),
  /** 止盈止损-是否回落卖出（数据字典：yes_no，YES/NO） */
  isPullbackSell: varchar('is_pullback_sell', { length: 8 }),
  /** 止盈止损-回落卖出百分比(%) */
  pullbackSellPercent: decimal('pullback_sell_percent', { precision: 10, scale: 2 }),
  /** 止盈止损-止损价 */
  stopLossPrice: decimal('stop_loss_price', { precision: 10, scale: 3 }),
  /** 止盈止损-委托数量 */
  orderQuantity: int('order_quantity'),
  /** 止盈止损-止损价来源（WARNING=警戒线/WITHDRAWAL=撤离线/MA8=三八战法8日均线/CUSTOM=自定义），供下次复盘回显选中项 */
  stopLossSource: varchar('stop_loss_source', { length: 16 }),
  /** 回落卖出-顶点价 */
  pullbackSellPeak: decimal('pullback_sell_peak', { precision: 10, scale: 3 }),
  /** 回落卖出-累计回落百分比 */
  pullbackSellCumulative: decimal('pullback_sell_cumulative', { precision: 10, scale: 2 }),
  /** 反弹买入-低点价 */
  bounceBuyLow: decimal('bounce_buy_low', { precision: 10, scale: 3 }),
  /** 反弹买入-累计反弹百分比 */
  bounceBuyCumulative: decimal('bounce_buy_cumulative', { precision: 10, scale: 2 }),
  /** 欠缺备注（锁定检查后自动生成） */
  remark: varchar('remark', { length: 255 }),
  /** 持有轮次版本号（每次 quantity 归零时自增 1，用于隔离不同轮次最高盈利） */
  version: int('version').default(0),
  /** 本轮累计资金持有成本（已并入 costPrice） */
  roundHoldingCost: decimal('round_holding_cost', { precision: 14, scale: 2 }).default('0').notNull(),
  /** 股价趋势: 连涨/连跌/横盘/无（每次上传时同步更新） */
  trendType: varchar('trend_type', { length: 16 }),
  /** 趋势持续天数 */
  trendDays: int('trend_days'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 股票最新成功检查登记表 stock_check_latest
 * 按「用户 + 流程 + 股票」记录当天 15:00 后是否已成功检查过，
 * 供复盘/检查类流程跳过重复 LLM 调用并复用当天结果。
 */
export const stockCheckLatest = mysqlTable('stock_check_latest', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 流程标识：WATCHLIST_PURCHASE / CHANNEL_HOLDING / REVIEW_STOCK / SCHEDULED_AI_WATCH */
  scene: varchar('scene', { length: 32 }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 北京时间 15:00 后成功检查所属日期；NULL=当日尚未在收盘后成功 */
  validDate: date('valid_date', { mode: 'string' }),
  /** 最近一次成功检查完成时间（数据库本地时间） */
  lastSuccessAt: datetime('last_success_at'),
  /** 最近一次成功结果快照（JSON 字符串），供跨复盘复用 */
  lastResultJson: mediumtext('last_result_json'),
  /** 最近一次成功 run id */
  lastRunId: bigint('last_run_id', { mode: 'number' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukUserSceneCode: unique('uk_scl_user_scene_code').on(table.userId, table.scene, table.stockCode),
  idxUserSceneValid: index('idx_scl_user_scene_valid').on(table.userId, table.scene, table.validDate),
}));

/**
 * 日历事件表 calendar_events
 * 存储日历面板的自定义事件
 */
export const calendarEvents = mysqlTable('calendar_events', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  date: date('date').notNull(),
  priority: int('priority').notNull(),
  title: varchar('title', { length: 100 }).notNull(),
  content: text('content').notNull(),
  status: varchar('status', { length: 20 }).default('todo').notNull(),
  color: varchar('color', { length: 30 }).default('#409eff').notNull(),
  note: text('note'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 交易记录表 trades
 */
export const trades = mysqlTable('trades', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  smsRecordId: bigint('sms_record_id', { mode: 'number' }),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  tradeType: mysqlEnum('trade_type', ['BUY', 'SELL']).notNull(),
  quantity: int('quantity').notNull(),
  price: decimal('price', { precision: 10, scale: 3 }).notNull(),
  amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
  tradeTime: datetime('trade_time').notNull(),
  source: varchar('source', { length: 16 }).default('eastmoney').notNull(),
  relatedSignalId: bigint('related_signal_id', { mode: 'number' }),
  parseConfidence: decimal('parse_confidence', { precision: 3, scale: 2 }),
  parseStatus: mysqlEnum('parse_status', ['SUCCESS', 'FAILED', 'MANUAL']).default('SUCCESS').notNull(),
  manualCorrected: boolean('manual_corrected').default(false).notNull(),
  note: text('note'),
  /** 交易理由（买入时必填，卖出时选填） */
  reason: text('reason'),
  /** 关联的交易轮次ID */
  roundId: bigint('round_id', { mode: 'number' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 交易轮次表 trading_rounds
 * 记录每只股票的交易轮次，持仓清零时结束当前轮次，再次买入时开启新轮次
 */
export const tradingRounds = mysqlTable('trading_rounds', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 股票代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 股票名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 股票来源（数据字典：stock_source，开仓时从 stock_pool 同步） */
  stockSource: varchar('stock_source', { length: 32 }),
  /** 轮次序号（同一股票递增） */
  roundNumber: int('round_number').notNull(),
  /** 轮次状态：ACTIVE-进行中，CLOSED-已结束 */
  status: mysqlEnum('status', ['ACTIVE', 'CLOSED']).default('ACTIVE').notNull(),
  /** 开仓时间（首次买入时间） */
  openDate: datetime('open_date').notNull(),
  /** 平仓时间（持仓清零时间） */
  closeDate: datetime('close_date'),
  /** 本轮次总盈亏 */
  totalProfit: decimal('total_profit', { precision: 12, scale: 2 }),
  /** 关联战法ID（strategies.id，轮次级归因战法，可空兼容历史轮次） */
  strategyId: bigint('strategy_id', { mode: 'number' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 战法管理表 strategies
 * 战法元数据（userId 隔离），AI 战法维度唯一事实来源：
 * 启用战法决定 AI 提示词维度清单、权威回写 strategyAnalysis 数组与前端 AI 面板战法维度行
 */
export const strategies = mysqlTable('strategies', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 维度键：内置 pullbackLine/ma3ma8；自建 strategy_<自定义>（STRATEGY_PREFIX 前缀） */
  strategyKey: varchar('strategy_key', { length: 32 }).notNull(),
  /** 战法名称（即 AI 面板维度显示名） */
  strategyName: varchar('strategy_name', { length: 64 }).notNull(),
  /** 战法描述 */
  description: varchar('description', { length: 255 }),
  /** 关键指标名，JSON 字符串数组（如 ["3日平均价","8日平均价"]） */
  indicators: varchar('indicators', { length: 255 }),
  /** 输入字段契约，JSON 数组 [{name,label,type,desc}]（type: number|string|bool） */
  inputFields: text('input_fields'),
  /** 输出字段契约，JSON 数组 [{name,label,type,desc}] */
  outputFields: text('output_fields'),
  /** 契约备注大文本 */
  contractNote: text('contract_note'),
  /** 是否启用：停用 = AI 维度整体下线 */
  enabled: boolean('enabled').default(true).notNull(),
  /** 排序 */
  sort: int('sort').default(0),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 止损配置表 stop_loss_configs
 * 存储每只持仓股票的止损线配置（固定价格/比例/追踪止损）
 * 扩展：警戒线、撤离线、持股状态
 */
export const stopLossConfigs = mysqlTable('stop_loss_configs', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 股票代码（同一用户下每只股票一个配置） */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 固定止损价格 */
  stopLossPrice: decimal('stop_loss_price', { precision: 10, scale: 3 }),
  /** 止损比例（百分比，如-5表示-5%） */
  stopLossRatio: decimal('stop_loss_ratio', { precision: 5, scale: 2 }),
  /** 追踪止损比例（从最高点回落百分比） */
  trailingStopRatio: decimal('trailing_stop_ratio', { precision: 5, scale: 2 }),
  /** 是否启用 */
  isActive: boolean('is_active').default(true).notNull(),
  /** 警戒线（百分比），盈利上涨后跌破此比例预警 */
  warningLine: decimal('warning_line', { precision: 5, scale: 2 }).default('4.00'),
  /** 撤离线（百分比），跌破此比例建议撤离 */
  withdrawalLine: decimal('withdrawal_line', { precision: 5, scale: 2 }).default('8.00'),
  /** 持股状态：持有/试探/稳定/紧急/撤离 */
  holdingStatus: varchar('holding_status', { length: 16 }).default('持有'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 股池轮次记录表 stock_round_records
 * 每条记录是一条独立的轮次原因/备注条目，同一股票同一轮次可有多条
 */
export const stockRoundRecords = mysqlTable('stock_round_records', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 股票代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 股票名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 轮次号（对应 stock_pool.version） */
  roundNumber: int('round_number').notNull(),
  /** 发起原因 */
  reason: text('reason'),
  /** 备注信息 */
  note: text('note'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 被清零持仓历史表 cleared_holdings_history
 * 记录快照清零时被覆盖的持仓状态快照，用于统计历史盈亏
 */
export const clearedHoldingsHistory = mysqlTable('cleared_holdings_history', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 股票代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 股票名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 清零前股票来源（数据字典：stock_source，快照无法恢复时为空） */
  stockSource: varchar('stock_source', { length: 32 }),
  /** 清零前持仓数量 */
  quantity: int('quantity').default(0),
  /** 清零前成本价 */
  costPrice: decimal('cost_price', { precision: 10, scale: 3 }),
  /** 清零前最新价 */
  latestPrice: decimal('latest_price', { precision: 10, scale: 3 }),
  /** 清零前市值 */
  marketValue: decimal('market_value', { precision: 14, scale: 2 }),
  /** 清零前成本总额 */
  totalCost: decimal('total_cost', { precision: 14, scale: 2 }),
  /** 清零前未实现盈亏 */
  unrealizedPnl: decimal('unrealized_pnl', { precision: 14, scale: 2 }),
  /** 清零前盈亏率(%) */
  pnlRatio: decimal('pnl_ratio', { precision: 8, scale: 2 }),
  /** 本轮最高盈利 */
  highestProfit: decimal('highest_profit', { precision: 14, scale: 2 }),
  /** 当前跌落(%) */
  currentDrawdown: decimal('current_drawdown', { precision: 8, scale: 2 }),
  /** 清零前轮次号（stock_pool.version，历史回填无法恢复时为空） */
  roundNumber: int('round_number'),
  /** 清零时间（快照上传/批次删除时间） */
  closeDate: datetime('close_date').notNull(),
  /** 触发清零的批次ID */
  batchId: varchar('batch_id', { length: 20 }),
  /** 清零原因：UPLOAD_NOT_INCLUDED-上传未包含 / BATCH_DELETED-批次删除 */
  reason: varchar('reason', { length: 32 }).notNull(),
  /** 清零时自动清空的条件交易类型（JSON 字符串数组，如 ["止盈止损","网格交易"]），用于当日提醒 */
  clearedConditionTypes: json('cleared_condition_types'),
  /** 清零前条件交易字段原值备份（JSON 对象），误清时用于 SQL 脚本恢复 */
  conditionBackup: json('condition_backup'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 会员信号表 signals
 */
export const signals = mysqlTable('signals', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  smsRecordId: bigint('sms_record_id', { mode: 'number' }).notNull(),
  sourceName: varchar('source_name', { length: 64 }).notNull(),
  sourcePhone: varchar('source_phone', { length: 20 }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  signalType: mysqlEnum('signal_type', ['BUY', 'SELL', 'STOP_LOSS', 'TAKE_PROFIT', 'WATCH']).notNull(),
  suggestedPrice: decimal('suggested_price', { precision: 10, scale: 3 }),
  signalTime: datetime('signal_time').notNull(),
  followed: boolean('followed').default(false).notNull(),
  relatedTradeId: bigint('related_trade_id', { mode: 'number' }),
  parseConfidence: decimal('parse_confidence', { precision: 3, scale: 2 }).notNull(),
  parseStatus: mysqlEnum('parse_status', ['SUCCESS', 'FAILED', 'MANUAL']).default('SUCCESS').notNull(),
  manualCorrected: boolean('manual_corrected').default(false).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 信号来源配置表 signal_sources
 */
export const signalSources = mysqlTable('signal_sources', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  sourceName: varchar('source_name', { length: 64 }).notNull(),
  sourcePhone: varchar('source_phone', { length: 20 }).notNull(),
  keywordPattern: varchar('keyword_pattern', { length: 256 }).notNull(),
  enabled: boolean('enabled').default(true).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 用户表 users (v1.1)
 */
export const users = mysqlTable('users', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  username: varchar('username', { length: 64 }).notNull().unique(),
  passwordHash: varchar('password_hash', { length: 256 }).notNull(),
  displayName: varchar('display_name', { length: 64 }).notNull(),
  role: mysqlEnum('role', ['SUPER_ADMIN', 'ADMIN']).default('ADMIN').notNull(),
  lastLoginAt: datetime('last_login_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 周计划表 weekly_plans (v1.1)
 */
export const weeklyPlans = mysqlTable('weekly_plans', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 计划标题（可选，默认取股票名） */
  title: varchar('title', { length: 128 }),
  action: mysqlEnum('action', ['BUY', 'SELL', 'WATCH']).notNull(),
  targetPrice: decimal('target_price', { precision: 10, scale: 3 }),
  weekYear: int('week_year'),
  weekNumber: int('week_number'),
  planYear: int('plan_year'),
  planMonth: int('plan_month'),
  planDate: date('plan_date'),
  weekStartDate: date('week_start_date'),
  weekEndDate: date('week_end_date'),
  note: text('note'),
  priority: int('priority').default(2).notNull(),
  content: text('content'),
  color: varchar('color', { length: 10 }).default('#409eff').notNull(),
  status: mysqlEnum('status', ['PENDING', 'EXECUTED', 'CANCELLED', 'SKIPPED', 'REVIEWED']).default('PENDING').notNull(),
  source: varchar('source', { length: 32 }).default('MANUAL').notNull(),
  /** 来源定时规则 ID（scheduled_plans.id） */
  scheduledPlanId: bigint('scheduled_plan_id', { mode: 'number' }),
  /** 模板类型标识（关联 plan_templates.type） */
  planType: varchar('plan_type', { length: 32 }),
  /** 多天计划组ID（UUID），单日计划为NULL */
  groupId: varchar('group_id', { length: 36 }),
  /** 多天计划结束日期（含），单日计划为NULL */
  planEndDate: date('plan_end_date'),
  executedTradeId: bigint('executed_trade_id', { mode: 'number' }),
  executedAt: datetime('executed_at'),
  targetReached: boolean('target_reached'),
  // 完成度(0-100)，未达到目标时必填
  completionRate: int('completion_rate'),
  actualPrice: decimal('actual_price', { precision: 10, scale: 3 }),
  reviewNote: text('review_note'),
  reviewedAt: datetime('reviewed_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 关注列表表 watchlist (v1.1)
 */
export const watchlist = mysqlTable('watchlist', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  source: mysqlEnum('source', ['SIGNAL', 'MANUAL', 'REVIEW', 'SNAPSHOT']).default('MANUAL').notNull(),
  sourceChannel: varchar('source_channel', { length: 64 }),
  sourceSignalId: bigint('source_signal_id', { mode: 'number' }),
  note: text('note'),
  /** DK 状态（D/K） */
  dkStatus: varchar('dk_status', { length: 8 }),
  /** BOLL 指标（上区/下区/持续突破/持续下跌） */
  bollStatus: varchar('boll_status', { length: 16 }),
  /** AI 结论摘要 */
  aiSummary: text('ai_summary'),
  /** AI 原始回复 */
  aiRaw: mediumtext('ai_raw'),
  /** 测评时间 */
  evaluatedAt: datetime('evaluated_at'),
  /** 关注状态：WATCHING关注中 / HOLDING持有 / EXITED积分自动退出（手动删除仍走 deleted_at） */
  status: mysqlEnum('status', ['WATCHING', 'HOLDING', 'EXITED']).default('WATCHING').notNull(),
  /** 关注股累计积分（默认0，随每日复盘「关注股购入检查」人工决策增减：建议购入+1/观望0/不购入-1；<=-5 置 EXITED） */
  watchScore: int('watch_score').notNull().default(0),
  /** 关注标识：STOP_LOSS_BREAK=止损破位（复盘创建时检测到跌破止损价自动打标） */
  watchTag: varchar('watch_tag', { length: 32 }),
  promotedTradeId: bigint('promoted_trade_id', { mode: 'number' }),
  promotedAt: datetime('promoted_at'),
  /** ---------- 趋势筛选参数快照（交易日收盘后刷新，供关注股购入检查预筛） ---------- */
  /** 参数所属交易日（行情 dataDate / 日K tradeDate） */
  paramsTradeDate: date('params_trade_date', { mode: 'string' }),
  /** 收盘价/最近成交价 */
  lastPrice: decimal('last_price', { precision: 10, scale: 3 }),
  /** 当日涨跌幅(%) */
  lastChangePct: decimal('last_change_pct', { precision: 8, scale: 2 }),
  /** 当日换手率(%) */
  lastTurnoverRate: decimal('last_turnover_rate', { precision: 8, scale: 2 }),
  /** 近 20 个交易日均换手率(%) */
  turnoverMa20: decimal('turnover_ma20', { precision: 8, scale: 2 }),
  /** 所属板块（逗号分隔） */
  lastSectorNames: varchar('last_sector_names', { length: 512 }),
  /** 命中的热门板块（逗号分隔） */
  lastHotSectors: varchar('last_hot_sectors', { length: 255 }),
  /** 命中热门板块的最高热度分 */
  lastHotSectorScore: decimal('last_hot_sector_score', { precision: 8, scale: 2 }),
  /** 是否趋势命中（true=进入 AI 候选） */
  trendFlag: boolean('trend_flag').default(false).notNull(),
  /** 趋势命中原因（分号分隔） */
  trendReasons: varchar('trend_reasons', { length: 255 }),
  /** 参数刷新时间（按天幂等依据） */
  paramsRefreshedAt: datetime('params_refreshed_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 股票实时价格表 stock_prices
 * 存储从外部API同步的实时股价
 */
export const stockPrices = mysqlTable('stock_prices', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  stockCode: varchar('stock_code', { length: 10 }).notNull().unique(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  currentPrice: decimal('current_price', { precision: 10, scale: 3 }).notNull(),
  /** 本轮次最高价（同步股价时自动更新） */
  highestPrice: decimal('highest_price', { precision: 10, scale: 3 }),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 持仓快照表 holding_snapshots
 * 每天上传的持仓数据历史记录，用于趋势展示
 */
export const holdingSnapshots = mysqlTable('holding_snapshots', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 上传批次ID(yyyyMMddHHmmss) */
  batchId: varchar('batch_id', { length: 20 }).notNull(),
  /** 快照时间（上传时间，精确到秒） */
  snapshotDate: datetime('snapshot_date').notNull(),
  /** 证券代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 证券名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 持仓数量 */
  quantity: int('quantity').notNull(),
  /** 最新价格 */
  latestPrice: decimal('latest_price', { precision: 10, scale: 3 }).notNull(),
  /** 成本价（含本轮累计资金持有成本摊入后） */
  costPrice: decimal('cost_price', { precision: 10, scale: 3 }).notNull(),
  /** 市值 */
  marketValue: decimal('market_value', { precision: 14, scale: 2 }).notNull(),
  /** 成本总额（含本轮累计资金持有成本后的股票成本） */
  totalCost: decimal('total_cost', { precision: 14, scale: 2 }).notNull(),
  /** 当天资金持有成本 */
  dailyHoldingCost: decimal('daily_holding_cost', { precision: 14, scale: 2 }).default('0').notNull(),
  /** 本轮累计资金持有成本（截至本快照） */
  roundHoldingCost: decimal('round_holding_cost', { precision: 14, scale: 2 }).default('0').notNull(),
  /** 盈亏金额 */
  unrealizedPnl: decimal('unrealized_pnl', { precision: 14, scale: 2 }).notNull(),
  /** 盈亏率（百分比） */
  pnlRatio: decimal('pnl_ratio', { precision: 8, scale: 2 }).notNull(),
  /** AI评估评分(1-10) */
  aiScore: decimal('ai_score', { precision: 3, scale: 1 }),
  /** AI评估建议 */
  aiSuggestion: varchar('ai_suggestion', { length: 32 }),
  /** AI评估理由 */
  aiReason: text('ai_reason'),
  /** 个人评估评分(1-10) */
  personalScore: decimal('personal_score', { precision: 3, scale: 1 }),
  /** 个人评估建议 */
  personalSuggestion: varchar('personal_suggestion', { length: 32 }),
  /** 个人评估理由 */
  personalReason: text('personal_reason'),
  /** 加权平均分 */
  weightedScore: decimal('weighted_score', { precision: 3, scale: 1 }),
  /** 评估得出的持股状态 */
  assessedStatus: varchar('assessed_status', { length: 16 }),
  /** 最高盈利 */
  highestProfit: decimal('highest_profit', { precision: 14, scale: 2 }),
  /** 当前跌落(%) */
  currentDrawdown: decimal('current_drawdown', { precision: 8, scale: 2 }),
  /** 最高价 */
  highestPrice: decimal('highest_price', { precision: 10, scale: 3 }),
  /** 警戒线(%) */
  warningLine: decimal('warning_line', { precision: 5, scale: 2 }),
  /** 撤离线(%) */
  withdrawalLine: decimal('withdrawal_line', { precision: 5, scale: 2 }),
  /** 警戒价格（highestPrice * (100 - warningLine) / 100） */
  warningPrice: decimal('warning_price', { precision: 10, scale: 3 }),
  /** 撤离价格（highestPrice * (100 - withdrawalLine) / 100） */
  withdrawalPrice: decimal('withdrawal_price', { precision: 10, scale: 3 }),
  /** 持股状态 */
  stockStatus: varchar('stock_status', { length: 16 }),
  /** DK状态（上传快照时从 stock_pool 快照，数据字典：dk_status） */
  dkStatus: varchar('dk_status', { length: 16 }),
  /** BOLL指标（上传快照时从 stock_pool 快照，数据字典：boll_status） */
  bollStatus: varchar('boll_status', { length: 16 }),
  /** SKDJ指标（上传快照时从 stock_pool 快照，数据字典：skdj_status） */
  skdjStatus: varchar('skdj_status', { length: 16 }),
  /** MACD指标（上传快照时从 stock_pool 快照，数据字典：macd_status） */
  macdStatus: varchar('macd_status', { length: 16 }),
  /** 量能状态（上传快照时从 stock_pool 快照，数据字典：volume_status） */
  volumeStatus: varchar('volume_status', { length: 16 }),
  /** 危险等级 */
  dangerLevel: varchar('danger_level', { length: 16 }),
  /** 批次标题（可选，上传时填写） */
  title: varchar('title', { length: 128 }).default(''),
  /** 股价趋势: 连涨/连跌/横盘/无（每次上传时记录当时的趋势） */
  trendType: varchar('trend_type', { length: 16 }),
  /** 趋势持续天数 */
  trendDays: int('trend_days'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
});

/**
 * 股票评估条件表 stock_assessment_conditions
 * 存储每只股票的手动评估条件及是否符合的判断结果
 */
export const stockAssessmentConditions = mysqlTable('stock_assessment_conditions', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 股票代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 条件值（对应 data_dict.dictValue） */
  conditionValue: varchar('condition_value', { length: 64 }).notNull(),
  /** 是否符合：1=符合, 0=不符合 */
  isMet: boolean('is_met').default(true).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 系统配置表 sys_configs
 * 存储系统运行参数（如同步频率、通知开关等）
 */
export const sysConfigs = mysqlTable('sys_configs', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 配置键（如 sync_interval），唯一 */
  configKey: varchar('config_key', { length: 64 }).notNull().unique(),
  /** 配置值 */
  configValue: varchar('config_value', { length: 256 }).notNull(),
  /** 配置名称（中文） */
  configName: varchar('config_name', { length: 64 }).notNull(),
  /** 配置分组（如 system、notification） */
  configGroup: varchar('config_group', { length: 32 }).default('system').notNull(),
  /** 说明 */
  description: varchar('description', { length: 128 }),
  /** 是否启用 */
  enabled: boolean('enabled').default(true).notNull(),
  /** 软删除时间 */
  deletedAt: datetime('deleted_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 数据字典表 data_dicts
 * 管理枚举值（如行业分类、交易方向、信号类型等），支持增删启停
 */
export const dataDicts = mysqlTable('data_dicts', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 行类型: CATALOG=字典类目, ITEM=字典值 */
  dictRowType: mysqlEnum('dict_row_type', ['CATALOG', 'ITEM']).default('ITEM').notNull(),
  /** 字典类型（已弃用，统一使用 dictKey） */
  dictType: varchar('dict_type', { length: 32 }),
  /** 字典展示名称（如行业分类） */
  dictName: varchar('dict_name', { length: 64 }),
  /** 字典引用 key（其他下拉框配置时引用） */
  dictKey: varchar('dict_key', { length: 64 }).notNull(),
  /** 字典标签（显示值） */
  dictLabel: varchar('dict_label', { length: 64 }).notNull(),
  /** 字典值（存储值） */
  dictValue: varchar('dict_value', { length: 64 }).notNull(),
  /** 排序号 */
  sort: int('sort').default(0).notNull(),
  /** 是否启用 */
  enabled: boolean('enabled').default(true).notNull(),
  /** 说明 */
  description: varchar('description', { length: 128 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 计划模板表 plan_templates
 * 存储预定义的周计划模板，用于快速创建计划
 */
export const planTemplates = mysqlTable('plan_templates', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 模板类型标识（如 BUY_STOCK/SELL_STOCK/POSITION_CTRL） */
  type: varchar('type', { length: 32 }).notNull().unique(),
  /** 模板名称（如 买入股票） */
  name: varchar('name', { length: 64 }).notNull(),
  /** 默认操作方向 */
  action: mysqlEnum('action', ['BUY', 'SELL', 'WATCH']).notNull(),
  /** 默认优先级 1=高 2=中 3=低 */
  priority: int('priority').default(2).notNull(),
  /** 默认颜色 */
  color: varchar('color', { length: 10 }).default('#409eff').notNull(),
  /** 默认计划内容模板 */
  content: text('content'),
  /** 默认备注模板 */
  note: text('note'),
  /** 排序号 */
  sort: int('sort').default(0).notNull(),
  /** 是否启用 */
  enabled: boolean('enabled').default(true).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 定时计划规则表 scheduled_plans
 * 周期性规则到期后写入 weekly_plans（意图待办）
 */
export const scheduledPlans = mysqlTable('scheduled_plans', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  name: varchar('name', { length: 64 }).notNull(),
  enabled: boolean('enabled').default(true).notNull(),
  /** PLAN=写周计划；HOTSPOT_REFRESH=刷新热点风向 */
  taskType: varchar('task_type', { length: 32 }).default('PLAN').notNull(),
  /** WEEKLY / MONTHLY / DELIVERY / WORKDAY */
  recurType: varchar('recur_type', { length: 16 }).notNull(),
  /** 每月日期: "14,17,28,29"；DELIVERY: ""；HOTSPOT: today/week/month/all */
  recurValue: varchar('recur_value', { length: 64 }).default('').notNull(),
  /** 交割日类型：INDEX_FUTURES / ETF_OPTIONS / A50，空=用户自建全量交割日提醒 */
  deliveryType: varchar('delivery_type', { length: 32 }),
  /** AI 盯盘分析规则内置提示词模板 */
  aiTemplate: text('ai_template'),
  /** 执行时刻 HH:mm，可空（空=到期日任意时刻） */
  runTime: varchar('run_time', { length: 5 }),
  /** 是否提前一个工作日提醒（仅 MONTHLY 生效） */
  remindWorkdayBefore: boolean('remind_workday_before').default(false).notNull(),
  action: mysqlEnum('action', ['BUY', 'SELL', 'WATCH']).default('WATCH').notNull(),
  stockCode: varchar('stock_code', { length: 10 }).default('').notNull(),
  stockName: varchar('stock_name', { length: 32 }).default('').notNull(),
  content: text('content'),
  priority: int('priority').default(2).notNull(),
  color: varchar('color', { length: 10 }).default('#409eff').notNull(),
  note: text('note'),
  lastRunDate: date('last_run_date'),
  /** PENDING=未执行 DONE=已执行（仅控制当日定时触发） */
  runStatus: varchar('run_status', { length: 16 }).default('PENDING').notNull(),
  /** 状态所属自然日；跨日懒重置 */
  statusDate: date('status_date'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 定时计划 AI 盯盘结果表 scheduled_ai_runs
 * 每次 AI_ANALYSIS 规则运行后的结果，供热点页「今天」页签结构化展示
 */
export const scheduledAiRuns = mysqlTable('scheduled_ai_runs', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  ruleId: bigint('rule_id', { mode: 'number' }).notNull(),
  planDate: date('plan_date').notNull(),
  runTime: varchar('run_time', { length: 5 }),
  name: varchar('name', { length: 64 }).notNull(),
  /** 分析方向（LLM 可能输出长文本，列已加宽到 255） */
  direction: varchar('direction', { length: 255 }),
  template: text('template'),
  input: text('input'),
  result: text('result'),
  parseResult: json('parse_result'),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  errorMessage: text('error_message'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 周分析汇总结果表 weekly_analysis_runs
 * 每交易日 10:00 定时生成（WEEKLY_ANALYSIS 规则）+ 手动生成落库，供首页「周分析」卡片读取最近一份
 */
export const weeklyAnalysisRuns = mysqlTable('weekly_analysis_runs', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 执行日 YYYY-MM-DD（每用户每天一份，判重用） */
  planDate: date('plan_date').notNull(),
  /** 规则配置时刻 HH:mm，手动为 NULL */
  runTime: varchar('run_time', { length: 5 }),
  /** SCHEDULE=定时 / MANUAL=手动 */
  source: varchar('source', { length: 16 }).default('SCHEDULE').notNull(),
  /** 复盘周期：week=周复盘 / month=月复盘（统一工作流 period_review_v1，同日同周期一份） */
  period: varchar('period', { length: 8 }).default('week').notNull(),
  /** 关联 scheduled_plans.id，手动为 NULL */
  ruleId: bigint('rule_id', { mode: 'number' }),
  /** 权威数据时间（来自 refreshForAiQuery） */
  dataFetchedAt: varchar('data_fetched_at', { length: 32 }),
  /** live / stale_snapshot */
  dataSource: varchar('data_source', { length: 16 }),
  modeId: bigint('mode_id', { mode: 'number' }),
  modeName: varchar('mode_name', { length: 64 }),
  modelId: bigint('model_id', { mode: 'number' }),
  modelName: varchar('model_name', { length: 64 }),
  /** parseResult（周分析固定 JSON 报告） */
  report: json('report'),
  /** responseLog 原文，JSON 解析失败时降级展示 */
  rawResult: text('raw_result'),
  /** DONE / ERROR */
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  errorMessage: text('error_message'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 周复盘记录表 weekly_reviews
 * 「复盘管理」拆分为日复盘/周复盘后，周复盘每用户每周一条，记录下周投资方向与备注
 */
export const weeklyReviews = mysqlTable('weekly_reviews', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 周起始日（周一）YYYY-MM-DD；mode=string 与 service 层归一化字符串口径一致 */
  weekStartDate: date('week_start_date', { mode: 'string' }).notNull(),
  /** 周结束日（周日）YYYY-MM-DD；mode=string 同上 */
  weekEndDate: date('week_end_date', { mode: 'string' }).notNull(),
  /** 下周投资方向 */
  investmentDirection: text('investment_direction'),
  /** 总体备注 */
  notes: text('notes'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 周复盘个股决策表 weekly_review_stocks
 * 每只股票的持有决策（继续持有/减仓/卖出）+ 理由，附带周内行情快照（周初价/周末价/周涨跌幅/周末浮盈）
 */
export const weeklyReviewStocks = mysqlTable('weekly_review_stocks', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 关联 weekly_reviews.id */
  weeklyReviewId: bigint('weekly_review_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** HOLD继续持有 / REDUCE减仓 / SELL卖出 */
  decision: varchar('decision', { length: 16 }).notNull(),
  reason: text('reason'),
  /** 周初价（周内首条快照 latest_price） */
  weekStartPrice: decimal('week_start_price', { precision: 10, scale: 3 }),
  /** 周末价（周内末条快照 latest_price） */
  weekEndPrice: decimal('week_end_price', { precision: 10, scale: 3 }),
  /** 周涨跌幅% */
  weekChangePct: decimal('week_change_pct', { precision: 8, scale: 2 }),
  /** 周末浮盈（末日快照 unrealized_pnl） */
  weekPnl: decimal('week_pnl', { precision: 14, scale: 2 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 复盘记录表 review_records
 * 存储每次股票复盘的记录，包含上传的持股数据和AI复盘内容
 */
export const reviewRecords = mysqlTable('review_records', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 关联的快照批次ID */
  batchId: varchar('batch_id', { length: 20 }),
  /** 复盘时间 */
  reviewTime: datetime('review_time').notNull(),
  /** 复盘标题 */
  title: varchar('title', { length: 128 }).notNull(),
  /** 复盘内容/总结 */
  content: text('content'),
  /** 上传的持股原始数据（JSON格式） */
  holdingData: json('holding_data'),
  /** AI逐行复盘结果（JSON格式） */
  aiReviewResult: json('ai_review_result'),
  /** 复盘事件范围配置（手动补充板块等，JSON） */
  eventScopeJson: json('event_scope_json'),
  /** 关注股购入检查结果（AI建议 + 人工确认，JSON） */
  watchlistPurchaseCheck: json('watchlist_purchase_check'),
  /** 渠道商持仓检查结果（AI建议 + 人工确认，JSON） */
  channelHoldingCheck: json('channel_holding_check'),
  /** 主动ETF分析结果（个人复盘第5环节，JSON：状态 + 汇总 + 逐ETF持仓/新增删除 + 行业分布） */
  activeEtfCheck: json('active_etf_check'),
  /** 复盘状态：PENDING-待个人复盘, PERSONAL_REVIEWED-个人复盘完成待AI, COMPLETED-AI复盘完成, FAILED-失败 */
  status: mysqlEnum('status', ['PENDING', 'PERSONAL_REVIEWED', 'COMPLETED', 'FAILED']).default('PENDING').notNull(),
  /** 备注 */
  note: text('note'),
  /** 今天总体感受 */
  overallFeeling: varchar('overall_feeling', { length: 255 }),
  /** 今日持仓百分比 */
  positionPercent: decimal('position_percent', { precision: 5, scale: 2 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
}, (table) => ({
  // 列表/详情查询必带 user_id + deleted_at 过滤并按 review_time 排序
  idxUserDeletedTime: index('idx_review_records_user_time').on(table.userId, table.deletedAt, table.reviewTime),
}));

/**
 * 复盘持股明细表 review_holdings
 * 存储每一次复盘中逐只股票的复盘详情
 */
export const reviewHoldings = mysqlTable('review_holdings', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 关联复盘记录ID */
  reviewId: bigint('review_id', { mode: 'number' }).notNull(),
  /** 股票代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 股票名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 持仓数量 */
  quantity: int('quantity'),
  /** 成本价 */
  costPrice: decimal('cost_price', { precision: 10, scale: 3 }),
  /** 现价 */
  latestPrice: decimal('latest_price', { precision: 10, scale: 3 }),
  /** 市值 */
  marketValue: decimal('market_value', { precision: 14, scale: 2 }),
  /** 盈亏 */
  unrealizedPnl: decimal('unrealized_pnl', { precision: 14, scale: 2 }),
  /** 盈亏率 */
  pnlRatio: decimal('pnl_ratio', { precision: 8, scale: 2 }),
  /** AI复盘分析 */
  aiAnalysis: text('ai_analysis'),
  /** AI建议 */
  aiSuggestion: text('ai_suggestion'),
  /** 个人复盘笔记 */
  personalNote: text('personal_note'),
  /** 个人复盘状态：NULL-未编辑, DRAFT-草稿, COMPLETED-已完成 */
  personalReviewStatus: varchar('personal_review_status', { length: 16 }),
  /** 股价趋势: 连涨/连跌/横盘/无（创建复盘时从快照复制，固化上传时的趋势） */
  trendType: varchar('trend_type', { length: 16 }),
  /** 趋势持续天数 */
  trendDays: int('trend_days'),
  /** 使用档位（完成个人复盘时从 stock_pool 实时数据固化） */
  gridTier: varchar('grid_tier', { length: 16 }),
  /** 警戒价格（完成个人复盘时从 stock_pool 实时数据固化） */
  warningPrice: decimal('warning_price', { precision: 10, scale: 3 }),
  /** 撤离价格（完成个人复盘时从 stock_pool 实时数据固化） */
  withdrawalPrice: decimal('withdrawal_price', { precision: 10, scale: 3 }),
  /** DK状态（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：dk_status） */
  dkStatus: varchar('dk_status', { length: 16 }),
  /** BOLL指标（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：boll_status） */
  bollStatus: varchar('boll_status', { length: 16 }),
  /** SKDJ指标（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：skdj_status） */
  skdjStatus: varchar('skdj_status', { length: 16 }),
  /** MACD指标（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：macd_status） */
  macdStatus: varchar('macd_status', { length: 16 }),
  /** 量能状态（创建复盘时从快照复制，完成复盘时从 stock_pool 固化，数据字典：volume_status） */
  volumeStatus: varchar('volume_status', { length: 16 }),
  /** 股票来源（创建复盘时从 stock_pool 固化；完成个人复盘再以本次值覆盖，数据字典：stock_source） */
  stockSource: varchar('stock_source', { length: 32 }),
  /** 渠道商调入区间（来源为渠道商时固化，数据字典：channel_buy_range） */
  channelBuyRange: varchar('channel_buy_range', { length: 64 }),
  /** 渠道商止损区间（来源为渠道商时固化，数据字典：channel_stop_loss_range） */
  channelStopLossRange: varchar('channel_stop_loss_range', { length: 64 }),
  /** 渠道商仓位（来源为渠道商时固化，数据字典：channel_position） */
  channelPosition: varchar('channel_position', { length: 16 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  // 详情按 review_id 关联查询；历史复盘按 stock_code 检索
  idxReviewId: index('idx_review_holdings_review').on(table.reviewId),
  idxStockCode: index('idx_review_holdings_stock').on(table.stockCode),
}));

/**
 * 主动ETF持仓快照表 etf_fund_snapshots
 * 按「用户 + ETF + 披露期」保存每期披露持仓，供本次与上一期对比新增/删除；
 * 同一披露期重复采集走 upsert 只更新不新增（唯一键 uk_etf_snapshot_user_code_date）。
 */
export const etfFundSnapshots = mysqlTable('etf_fund_snapshots', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** ETF 代码 */
  etfCode: varchar('etf_code', { length: 10 }).notNull(),
  /** ETF 名称 */
  etfName: varchar('etf_name', { length: 64 }).notNull(),
  /** 东财基金类型 FTYPE */
  fundType: varchar('fund_type', { length: 32 }),
  /** 跟踪指数代码；空=主动ETF */
  indexCode: varchar('index_code', { length: 16 }),
  /** 持仓披露截止日 YYYY-MM-DD */
  reportDate: varchar('report_date', { length: 10 }).notNull(),
  /** 数据源：f10=全部披露 / mobile-top10=前十大 */
  source: varchar('source', { length: 16 }).default('f10').notNull(),
  /** 持仓数量 */
  holdingCount: int('holding_count').default(0).notNull(),
  /** 持仓明细（JSON 数组） */
  holdings: json('holdings'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  // 逐期对比按 user_id + etf_code + report_date 定位
  ukUserEtfReport: unique('uk_etf_snapshot_user_code_date').on(table.userId, table.etfCode, table.reportDate),
  idxUserEtf: index('idx_etf_snapshot_user_code').on(table.userId, table.etfCode, table.reportDate),
}));

/**
 * AI 技能主表 ai_skills
 * 管理 AI 技能清单，仅保存当前版本；历史版本存于 ai_skill_versions
 */
export const aiSkills = mysqlTable('ai_skills', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 技能标识（如 qz-planner），唯一 */
  skillKey: varchar('skill_key', { length: 64 }).notNull().unique(),
  /** 技能名称（中文） */
  skillName: varchar('skill_name', { length: 64 }).notNull(),
  /** 技能描述 */
  description: varchar('description', { length: 255 }),
  /** 技能分类（如 stock_analysis、general） */
  category: varchar('category', { length: 32 }).default('general').notNull(),
  /** 技能文件路径（如 .trae/skills/qz-planner） */
  path: varchar('path', { length: 255 }),
  /** 技能内容（SKILL.md 全文，AI 评估时作为数据来源读取） */
  content: mediumtext('content'),
  /** 当前版本号，初始为 1 */
  version: int('version').default(1).notNull(),
  /** 是否启用 */
  enabled: boolean('enabled').default(true).notNull(),
  /** 软删除时间 */
  deletedAt: datetime('deleted_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * AI 技能版本表 ai_skill_versions
 * 保存每次保存/回滚产生的历史版本快照，永久保留，用于查看历史与回滚
 */
export const aiSkillVersions = mysqlTable('ai_skill_versions', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 关联技能主表 ID */
  skillId: bigint('skill_id', { mode: 'number' }).notNull(),
  /** 版本号（同一技能内自增） */
  version: int('version').notNull(),
  /** 版本快照字段（保存时的内容） */
  skillKey: varchar('skill_key', { length: 64 }).notNull(),
  skillName: varchar('skill_name', { length: 64 }).notNull(),
  description: varchar('description', { length: 255 }),
  category: varchar('category', { length: 32 }).notNull(),
  path: varchar('path', { length: 255 }),
  /** 技能内容快照（SKILL.md 全文） */
  content: mediumtext('content'),
  /** 变更说明（如「回滚自 v2」） */
  changeNote: varchar('change_note', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
});

/**
 * AI 大模型配置表 ai_models
 * 支持配置多个大模型，is_default 标记默认模型（至多一个），LLM 调用运行时读取默认启用模型
 */
export const aiModels = mysqlTable('ai_models', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 模型名称（用户自定义，如 DeepSeek-V3） */
  modelName: varchar('model_name', { length: 64 }).notNull(),
  /** API 地址（兼容 OpenAI 协议，如 https://api.deepseek.com/v1/chat/completions） */
  apiUrl: varchar('api_url', { length: 255 }).notNull(),
  /** API Key */
  apiKey: varchar('api_key', { length: 255 }).notNull(),
  /** 模型名（如 deepseek-chat） */
  model: varchar('model', { length: 64 }).notNull(),
  /** 请求超时（毫秒） */
  timeout: int('timeout').default(10000).notNull(),
  /** 输入单价（元/百万tokens），空=不计成本 */
  priceInput: decimal('price_input', { precision: 10, scale: 4 }),
  /** 输出单价（元/百万tokens），空=不计成本 */
  priceOutput: decimal('price_output', { precision: 10, scale: 4 }),
  /** 备注 */
  remark: varchar('remark', { length: 255 }),
  /** 是否启用 */
  enabled: boolean('enabled').default(true).notNull(),
  /** 是否默认模型（全局至多一个为 true） */
  isDefault: boolean('is_default').default(false).notNull(),
  /** 软删除时间 */
  deletedAt: datetime('deleted_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * RAG 配置 rag_configs
 * 单行配置（id=1）：embedding 端点与模型由「数据库管理」页面维护，API Key 只写不回显
 */
export const ragConfigs = mysqlTable('rag_configs', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** OpenAI 兼容基址（调用时拼 /embeddings） */
  baseUrl: varchar('base_url', { length: 255 }).notNull(),
  /** embedding 模型名（如 text-embedding-v3） */
  embeddingModel: varchar('embedding_model', { length: 64 }).notNull(),
  /** API Key（接口只返回掩码） */
  apiKey: varchar('api_key', { length: 255 }).notNull().default(''),
  /** 请求超时（毫秒） */
  timeout: int('timeout').default(30000).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * RAG 知识文档 rag_documents
 * 个人知识库文档：文本粘贴 / 文件上传入库，按 user_id 隔离；软删除
 */
export const ragDocuments = mysqlTable('rag_documents', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 归属用户（检索按 userId 过滤） */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 标题 */
  title: varchar('title', { length: 128 }).notNull(),
  /** 来源：TEXT=粘贴文本；FILE=上传文件 */
  sourceType: varchar('source_type', { length: 16 }).notNull(),
  /** 上传文件名（文本入库为空） */
  fileName: varchar('file_name', { length: 255 }),
  /** 正文字符数 */
  charCount: int('char_count').default(0).notNull(),
  /** 分块数 */
  chunkCount: int('chunk_count').default(0).notNull(),
  /** 状态：READY=可检索；FAILED=向量化失败 */
  status: varchar('status', { length: 16 }).default('READY').notNull(),
  /** 失败原因（如端点不支持 /embeddings） */
  errorMessage: varchar('error_message', { length: 500 }),
  /** 入库时使用的 embedding 模型，检索时做口径对齐 */
  embeddingModel: varchar('embedding_model', { length: 64 }),
  /** 软删除时间 */
  deletedAt: datetime('deleted_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  idxRagDocUser: index('idx_rag_doc_user').on(table.userId, table.deletedAt),
}));

/**
 * RAG 知识分块 rag_chunks
 * 正文 + 向量（JSON number[]）；检索在应用层算余弦相似度
 */
export const ragChunks = mysqlTable('rag_chunks', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  documentId: bigint('document_id', { mode: 'number' }).notNull(),
  /** 冗余用户 id，便于检索直接过滤 */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 块序号（从 0 开始） */
  chunkIndex: int('chunk_index').notNull(),
  /** 块正文（≤600 字） */
  content: text('content').notNull(),
  /** 正文字符数 */
  charCount: int('char_count').default(0).notNull(),
  /** 向量（number[]） */
  embedding: json('embedding'),
  /** 向量所属模型，检索只比对同模型 */
  embeddingModel: varchar('embedding_model', { length: 64 }).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  idxRagChunkDoc: index('idx_rag_chunk_doc').on(table.documentId),
  idxRagChunkUserModel: index('idx_rag_chunk_user_model').on(table.userId, table.embeddingModel),
}));

/**
 * 智能体表 ai_modes
 * 大模型 + Skills 调试台的调试配置（名称/说明/系统提示词/绑定技能/启停）
 * 技能绑定关系在中间表 ai_mode_skills（117 起）；本表 skill_ids 旧列保留不删，代码不再写入
 */
export const aiModes = mysqlTable('ai_modes', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 模式名称 */
  modeName: varchar('mode_name', { length: 64 }).notNull(),
  /** 说明 */
  description: varchar('description', { length: 255 }),
  /** 自定义系统提示词（可空，技能内容自动追加在后） */
  systemPrompt: mediumtext('system_prompt'),
  /** 绑定技能 ID 列表，逗号分隔（如 1,2,3） */
  skillIds: varchar('skill_ids', { length: 255 }),
  /** 是否启用 */
  enabled: boolean('enabled').default(true).notNull(),
  /** 运行模式：single=单次调用；multi_agent=多角色并行+汇总 */
  runMode: varchar('run_mode', { length: 32 }).default('single').notNull(),
  /** 多 Agent 角色配置 JSON（roles[]） */
  agentConfig: mediumtext('agent_config'),
  /** 采样温度（可空，默认 0.1） */
  temperature: decimal('temperature', { precision: 2, scale: 1 }),
  /** 输出上限 tokens（可空，默认 6000；汇总步自动 ×2） */
  maxTokens: int('max_tokens'),
  /** 软删除时间 */
  deletedAt: datetime('deleted_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 智能体-技能绑定中间表 ai_mode_skills
 * 替代 ai_modes.skill_ids 逗号分隔字符串；sort 保持拼接顺序
 */
export const aiModeSkills = mysqlTable('ai_mode_skills', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 关联 ai_modes.id */
  modeId: bigint('mode_id', { mode: 'number' }).notNull(),
  /** 关联 ai_skills.id */
  skillId: bigint('skill_id', { mode: 'number' }).notNull(),
  /** 拼接顺序（保持原逗号串顺序） */
  sort: int('sort').default(0).notNull(),
});

/**
 * 智能体调试运行记录表 ai_mode_runs
 * 每次调试运行完整落库（请求日志/返回日志/解析结果），支持回看历史
 */
export const aiModeRuns = mysqlTable('ai_mode_runs', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 关联 ai_modes.id */
  modeId: bigint('mode_id', { mode: 'number' }).notNull(),
  /** 实际调用的大模型 id */
  modelId: bigint('model_id', { mode: 'number' }).notNull(),
  /** 模型名称冗余（列表展示用） */
  modelName: varchar('model_name', { length: 64 }).notNull(),
  /** 测试输入内容 */
  inputContent: text('input_content').notNull(),
  /** 拼装后的完整请求（URL/模型/messages 全文） */
  requestLog: mediumtext('request_log'),
  /** LLM 原始返回文本 */
  responseLog: mediumtext('response_log'),
  /** 解析结果 JSON 字符串（可含 agentTraces） */
  parseResult: mediumtext('parse_result'),
  /** 解析状态：none|success|failed */
  parseStatus: varchar('parse_status', { length: 16 }).default('none').notNull(),
  /** 调用状态：success|error */
  status: varchar('status', { length: 16 }).default('success').notNull(),
  /** 调用失败的错误信息 */
  errorMessage: varchar('error_message', { length: 500 }),
  /** 调用耗时（毫秒） */
  durationMs: int('duration_ms'),
  /** 输入 tokens（多Agent为各步合计） */
  promptTokens: int('prompt_tokens'),
  /** 输出 tokens（多Agent为各步合计） */
  completionTokens: int('completion_tokens'),
  /** 估算成本（元），模型未配单价时为 NULL */
  costYuan: decimal('cost_yuan', { precision: 10, scale: 6 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
});

/**
 * 操作记录表 operation_records
 * 券商成交明细导入存档，仅供复盘查看，不驱动股池/开关轮
 */
export const operationRecords = mysqlTable('operation_records', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 导入批次ID(yyyyMMddHHmmss) */
  importBatchId: varchar('import_batch_id', { length: 20 }).notNull(),
  /** 成交日期 */
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  /** 成交时间 HH:mm:ss */
  tradeTime: varchar('trade_time', { length: 8 }).notNull(),
  /** 证券代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 证券名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 委托方向：证券买入 / 证券卖出 */
  direction: varchar('direction', { length: 16 }).notNull(),
  /** 成交数量 */
  quantity: int('quantity').notNull(),
  /** 成交均价 */
  avgPrice: decimal('avg_price', { precision: 10, scale: 3 }).notNull(),
  /** 成交金额 */
  amount: decimal('amount', { precision: 14, scale: 2 }).notNull(),
  /** 佣金 */
  commission: decimal('commission', { precision: 12, scale: 2 }).default('0').notNull(),
  /** 其他费用 */
  otherFee: decimal('other_fee', { precision: 12, scale: 2 }).default('0').notNull(),
  /** 印花税 */
  stampTax: decimal('stamp_tax', { precision: 12, scale: 2 }).default('0').notNull(),
  /** 过户费 */
  transferFee: decimal('transfer_fee', { precision: 12, scale: 2 }).default('0').notNull(),
  /** 资金余额（可负） */
  cashBalance: decimal('cash_balance', { precision: 14, scale: 2 }),
  /** 股份余额 */
  shareBalance: int('share_balance'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 概念板块表 concept_boards
 * 独立概念知识库（非持仓标的），用户隔离 + 软删
 */
export const conceptBoards = mysqlTable('concept_boards', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 概念名称 */
  name: varchar('name', { length: 64 }).notNull(),
  /** 东财板块码（如 BK1408），可空 */
  boardCode: varchar('board_code', { length: 16 }),
  /** 全市场真实成分股数（服务层东财板块成分接口回填，非用户私有归类数） */
  stockCount: int('stock_count'),
  /** 备注 */
  remark: text('remark'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 概念板块成分股表 concept_board_stocks
 * 仅存代码/名称/备注，不强制已在股池中，不做行情权威字段
 */
export const conceptBoardStocks = mysqlTable('concept_board_stocks', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 概念板块ID */
  conceptId: bigint('concept_id', { mode: 'number' }).notNull(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 证券代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 证券名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 备注 */
  note: text('note'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 渠道商表 channels
 * 渠道商主表，用户隔离 + 软删；每个渠道商维护一系列推荐股票
 */
export const channels = mysqlTable('channels', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 渠道商名称（同用户唯一，未删） */
  name: varchar('name', { length: 64 }).notNull(),
  /** 启用状态 */
  enabled: boolean('enabled').default(true).notNull(),
  /** 备注 */
  remark: text('remark'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 渠道商股票表 channel_stocks
 * 渠道商推荐的股票清单，含建议买入/止损/仓位；可纳入关注股票（syncedAt 标记）
 */
export const channelStocks = mysqlTable('channel_stocks', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 渠道商ID */
  channelId: bigint('channel_id', { mode: 'number' }).notNull(),
  /** 所属用户ID（冗余，便于查询隔离） */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 证券代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 证券名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 建议买入区间 */
  buyRange: varchar('buy_range', { length: 64 }),
  /** 建议止损区间 */
  stopLossRange: varchar('stop_loss_range', { length: 64 }),
  /** 建议仓位 */
  position: varchar('position', { length: 32 }),
  /** 推荐备注 */
  note: text('note'),
  /** 纳入关注时间；null=未纳入，非 null=已纳入 */
  syncedAt: datetime('synced_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 投资关注事件表 investment_events
 * 用户对宏观/行业/公司事件的关注与 AI 影响评估
 */
export const investmentEvents = mysqlTable('investment_events', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 事件标题 */
  title: varchar('title', { length: 200 }).notNull(),
  /** 事件详情 */
  content: text('content'),
  /** 事件发生时间 */
  occurredAt: datetime('occurred_at').notNull(),
  /** 关注时间 */
  followedAt: datetime('followed_at').notNull(),
  /** 关注到期时间（NULL=不限期；到期后提示延续，不延续则切换为不关注） */
  followExpireAt: datetime('follow_expire_at'),
  /** 等级：高/中/低 */
  level: mysqlEnum('level', ['HIGH', 'MEDIUM', 'LOW']).default('MEDIUM').notNull(),
  /** 业务状态：关注/紧急/忽略/押后 */
  status: mysqlEnum('status', ['FOLLOWING', 'URGENT', 'IGNORED', 'DEFERRED']).default('FOLLOWING').notNull(),
  /** AI 评估状态 */
  aiEvalStatus: mysqlEnum('ai_eval_status', ['PENDING', 'AI_RUNNING', 'AI_DONE', 'AI_PARTIAL', 'AI_ERROR']).default('PENDING').notNull(),
  /** AI 建议摘要（列表展示） */
  aiSuggest: varchar('ai_suggest', { length: 500 }),
  /** AI 完整结构化结果 */
  aiRaw: mediumtext('ai_raw'),
  /** AI 评估完成时间 */
  evaluatedAt: datetime('evaluated_at'),
  /** 当前事实原文修订ID（investment_event_revisions.id） */
  currentRevisionId: bigint('current_revision_id', { mode: 'number' }),
  /** 当前分析版本ID（investment_event_analysis_versions.id） */
  currentAnalysisVersionId: bigint('current_analysis_version_id', { mode: 'number' }),
  /** 当前核验状态（列表筛选用冗余字段） */
  factStatus: varchar('fact_status', { length: 24 }).notNull().default('NOT_CHECKED'),
  /** 当前整体影响方向（列表筛选用冗余字段） */
  impactDirection: varchar('impact_direction', { length: 16 }).notNull().default('UNKNOWN'),
  /** 当前影响强度（列表筛选用冗余字段） */
  impactStrength: varchar('impact_strength', { length: 16 }).notNull().default('UNKNOWN'),
  /** 影响开始日（YYYY-MM-DD） */
  impactStartDate: date('impact_start_date', { mode: 'string' }),
  /** 影响结束日（YYYY-MM-DD，空=未确定或长期由 longTerm 表达） */
  impactEndDate: date('impact_end_date', { mode: 'string' }),
  /** 是否长期有效（1=长期，0=非长期） */
  longTerm: int('long_term').notNull().default(0),
  /** 用户备注 */
  note: text('note'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 关注事件事实原文修订表 investment_event_revisions
 * 标题/详情/发生时间任何变化都新增一条修订，供 AS_OF 复盘按时间点回放。
 */
export const investmentEventRevisions = mysqlTable('investment_event_revisions', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  eventId: bigint('event_id', { mode: 'number' }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  revisionNo: int('revision_no').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  content: text('content'),
  occurredAt: datetime('occurred_at').notNull(),
  contentHash: varchar('content_hash', { length: 64 }),
  /** 迁移回填标记：1=旧数据迁移生成，0=正常修订 */
  backfilled: int('backfilled').notNull().default(0),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukEventRevision: unique('uk_ier_event_revision').on(table.eventId, table.revisionNo),
  idxEventCreated: index('idx_ier_event_created').on(table.eventId, table.createdAt),
  idxUser: index('idx_ier_user').on(table.userId),
}));

/**
 * 关注事件状态历史表 investment_event_status_history
 * 状态/等级/关注期限/备注/关联股票/删除状态变化时追加一条快照，供 AS_OF 回放当时状态。
 */
export const investmentEventStatusHistory = mysqlTable('investment_event_status_history', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  eventId: bigint('event_id', { mode: 'number' }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  statusVersionNo: int('status_version_no').notNull(),
  factRevisionId: bigint('fact_revision_id', { mode: 'number' }),
  status: varchar('status', { length: 16 }).notNull(),
  level: varchar('level', { length: 16 }).notNull(),
  followExpireAt: datetime('follow_expire_at'),
  note: text('note'),
  /** 当时生效的关联股票快照 JSON */
  stockLinksJson: json('stock_links_json'),
  /** 当时是否已删除（1=是，0=否） */
  isDeleted: int('is_deleted').notNull().default(0),
  /** 变更原因：CREATE/UPDATE/AI_STOCK_SYNC/DELETE/RESTORE/BACKFILL */
  changeReason: varchar('change_reason', { length: 24 }).notNull().default('UPDATE'),
  /** 迁移回填标记 */
  backfilled: int('backfilled').notNull().default(0),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukEventStatusVersion: unique('uk_iesh_event_status_version').on(table.eventId, table.statusVersionNo),
  idxEventCreated: index('idx_iesh_event_created').on(table.eventId, table.createdAt),
  idxUser: index('idx_iesh_user').on(table.userId),
}));

/**
 * 关注事件分析版本表 investment_event_analysis_versions
 * 每次 AI 评估 / 人工修正生成新版本，不覆盖历史结论，供版本追溯与 AS_OF 截断。
 */
export const investmentEventAnalysisVersions = mysqlTable('investment_event_analysis_versions', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  eventId: bigint('event_id', { mode: 'number' }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  revisionId: bigint('revision_id', { mode: 'number' }).notNull(),
  versionNo: int('version_no').notNull(),
  /** 触发类型：AI / MANUAL_CORRECTION */
  triggerType: varchar('trigger_type', { length: 24 }).notNull().default('AI'),
  parentVersionId: bigint('parent_version_id', { mode: 'number' }),
  workflowRunId: bigint('workflow_run_id', { mode: 'number' }),
  aiModeId: bigint('ai_mode_id', { mode: 'number' }),
  aiModelId: bigint('ai_model_id', { mode: 'number' }),
  schemaVersion: varchar('schema_version', { length: 48 }).notNull().default('investment-event-analysis/v2'),
  resultJson: json('result_json'),
  factStatus: varchar('fact_status', { length: 24 }).notNull().default('NOT_CHECKED'),
  impactDirection: varchar('impact_direction', { length: 16 }).notNull().default('UNKNOWN'),
  impactStrength: varchar('impact_strength', { length: 16 }).notNull().default('UNKNOWN'),
  impactStartDate: date('impact_start_date', { mode: 'string' }),
  impactEndDate: date('impact_end_date', { mode: 'string' }),
  longTerm: int('long_term').notNull().default(0),
  /** 分析引用的信息截止时间（证据检索完成时刻） */
  informationCutoffAt: datetime('information_cutoff_at'),
  /** 分析版本生成时间 */
  generatedAt: datetime('generated_at').notNull(),
  /** 版本状态：SUCCESS / PARTIAL */
  status: varchar('status', { length: 16 }).notNull().default('SUCCESS'),
  errorCode: varchar('error_code', { length: 64 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukEventVersion: unique('uk_ieav_event_version').on(table.eventId, table.versionNo),
  idxUserEventGenerated: index('idx_ieav_user_event_generated').on(table.userId, table.eventId, table.generatedAt),
  idxRevision: index('idx_ieav_revision').on(table.revisionId),
}));

/**
 * 关注事件分析板块关系表 investment_event_sector_links
 * 供事件列表筛选、复盘相关性匹配和版本追溯。
 */
export const investmentEventSectorLinks = mysqlTable('investment_event_sector_links', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  eventId: bigint('event_id', { mode: 'number' }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  analysisVersionId: bigint('analysis_version_id', { mode: 'number' }).notNull(),
  rawName: varchar('raw_name', { length: 128 }).notNull().default(''),
  sectorCode: varchar('sector_code', { length: 32 }),
  sectorName: varchar('sector_name', { length: 64 }).notNull().default(''),
  direction: varchar('direction', { length: 16 }).notNull().default('UNKNOWN'),
  strength: varchar('strength', { length: 16 }).notNull().default('UNKNOWN'),
  relevance: varchar('relevance', { length: 16 }).notNull().default('DIRECT'),
  /** 匹配来源：EXACT_CODE/EXACT_NAME/ALIAS/AI/MANUAL */
  matchSource: varchar('match_source', { length: 16 }).notNull().default('AI'),
  reason: text('reason'),
  confidence: decimal('confidence', { precision: 5, scale: 4 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  idxUserSectorCode: index('idx_iesl_user_sector_code').on(table.userId, table.sectorCode),
  idxEventVersion: index('idx_iesl_event_version').on(table.eventId, table.analysisVersionId),
}));

/**
 * 关注事件板块别名表 investment_event_sector_aliases
 * 将 AI 原始板块名映射到标准板块（user_id=0 为公共别名）。
 */
export const investmentEventSectorAliases = mysqlTable('investment_event_sector_aliases', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  aliasName: varchar('alias_name', { length: 128 }).notNull(),
  normalizedAlias: varchar('normalized_alias', { length: 128 }).notNull(),
  sectorCode: varchar('sector_code', { length: 32 }),
  sectorName: varchar('sector_name', { length: 64 }).notNull(),
  /** 来源：SYSTEM / MANUAL */
  source: varchar('source', { length: 16 }).notNull().default('SYSTEM'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukUserAlias: unique('uk_iesa_user_alias').on(table.userId, table.normalizedAlias),
}));

/**
 * 关注事件-股票关联表 investment_event_stocks
 * 事件与股票（含 ETF/可转债）的持久化关联，source 区分 MANUAL 手动 / AI 自动
 * AI 评估完成后自动同步受影响股票为关联；手动关联由用户维护
 */
export const investmentEventStocks = mysqlTable('investment_event_stocks', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 关联 investment_events.id */
  eventId: bigint('event_id', { mode: 'number' }).notNull(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 证券代码（股票/ETF/可转债统一6位） */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 证券名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull().default(''),
  /** 影响方向：利好/利空/中性 */
  impact: varchar('impact', { length: 16 }).default(''),
  /** 关联理由 */
  reason: text('reason'),
  /** 来源：MANUAL手动 / AI自动 */
  source: varchar('source', { length: 16 }).default('MANUAL').notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 备忘录表 memos
 * 记录「可能影响股票交易的事件」，在复盘时注入智能体统一分析。
 * 与 weekly_plans（计划）分离，备忘不参与计划日历。
 * 多标的存放在 memo_targets（股票/板块可多选），旧 stock_code/stock_name/sector_name 保留兼容展示与关键词搜索。
 */
export const memos = mysqlTable('memos', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 关联证券代码（兼容旧数据/首只股票标的镜像） */
  stockCode: varchar('stock_code', { length: 10 }).notNull().default(''),
  /** 关联证券名称（兼容旧数据/首只股票标的镜像） */
  stockName: varchar('stock_name', { length: 32 }).notNull().default(''),
  /** 规则类型：SEASONAL 季节性潜伏 / EVENT 事件驱动 / POLICY 政策驱动 / CAPITAL 资金面 / RISK 风险提醒 / OTHER 其他；空表示普通备忘 */
  ruleType: varchar('rule_type', { length: 32 }).notNull().default(''),
  /** 适用月份：1-12，逗号分隔（如 '3,9'）；空表示不限月份 */
  months: varchar('months', { length: 64 }).notNull().default(''),
  /** 动作：BUY 买入 / WATCH 关注 / SELL 卖出；空表示未指定 */
  action: varchar('action', { length: 16 }).notNull().default(''),
  /** 关联板块名称（兼容旧数据/首个板块标的镜像） */
  sectorName: varchar('sector_name', { length: 64 }).notNull().default(''),
  /** 事件/影响生效开始日（YYYY-MM-DD，可空） */
  eventStartDate: date('event_start_date', { mode: 'string' }),
  /** 事件/影响生效结束日（YYYY-MM-DD，可空=长期有效） */
  eventEndDate: date('event_end_date', { mode: 'string' }),
  /** 影响方向：POSITIVE 利好 / NEGATIVE 利空 / NEUTRAL 中性；空表示未指定 */
  impactDirection: varchar('impact_direction', { length: 16 }).notNull().default(''),
  /** 影响说明（一句话） */
  impactNote: varchar('impact_note', { length: 255 }).notNull().default(''),
  /** 备忘标题（可选） */
  title: varchar('title', { length: 128 }).notNull().default(''),
  /** 备忘内容 */
  content: text('content'),
  /** 优先级：1高 2中 3低 */
  priority: int('priority').default(2).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
}, (table) => ({
  idxUser: index('idx_memos_user').on(table.userId),
}));

/**
 * 备忘录影响标的表 memo_targets
 * 一条备忘可关联多只股票 / 多个板块，用于复盘时判断「本次相关备忘」。
 */
export const memoTargets = mysqlTable('memo_targets', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 关联 memos.id */
  memoId: bigint('memo_id', { mode: 'number' }).notNull(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 标的类型：STOCK 股票 / SECTOR 板块 */
  targetType: varchar('target_type', { length: 16 }).notNull().default('STOCK'),
  /** 股票 6 位代码或板块名称 */
  targetCode: varchar('target_code', { length: 64 }).notNull().default(''),
  /** 标的展示名称（股票名称或板块名称） */
  targetName: varchar('target_name', { length: 64 }).notNull().default(''),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukMemoTarget: unique('uk_memo_target').on(table.memoId, table.targetType, table.targetCode),
  idxUser: index('idx_memo_targets_user').on(table.userId),
  idxMemo: index('idx_memo_targets_memo').on(table.memoId),
}));

/**
 * 投资板块选择表 monthly_sector_selections
 * 用户从概念板块库（concept_boards）中多选 1~5 个作为投资方向（用户级单一选择，不按月隔离）
 * 一个用户可选中多个概念，每条记录对应一个概念（concept_id）
 */
export const monthlySectorSelections = mysqlTable('monthly_sector_selections', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 概念板块ID（concept_boards.id） */
  conceptId: bigint('concept_id', { mode: 'number' }).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukUserConcept: unique('uk_mss_user_concept').on(table.userId, table.conceptId),
  idxUser: index('idx_mss_user').on(table.userId),
}));

/**
 * 38战法 MA3/MA8 相差值历史表 stock_ma_diff_history
 * 存储每个交易日 MA3 相对 MA8 相差百分比（(MA3-MA8)/MA8*100），按 用户+股票+交易日 幂等去重
 */
export const stockMaDiffHistory = mysqlTable('stock_ma_diff_history', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 证券代码 */
  stockCode: varchar('stock_code', { length: 20 }).notNull(),
  /** 证券名称 */
  stockName: varchar('stock_name', { length: 64 }),
  /** 交易日 */
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  /** 3日平均价 */
  ma3: decimal('ma3', { precision: 10, scale: 3 }),
  /** 8日平均价 */
  ma8: decimal('ma8', { precision: 10, scale: 3 }),
  /** 相差百分比（正=多头/3日线在上方，负=空头） */
  diffPct: decimal('diff_pct', { precision: 10, scale: 4 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  ukUserStockDate: unique().on(table.userId, table.stockCode, table.tradeDate),
  idxUserStockDate: index('idx_user_stock_date').on(table.userId, table.stockCode, table.tradeDate),
}));

/**
 * 战法方向明细表 stock_strategy_direction
 * 存储每股×每战法最新一条「看涨/看跌/中性」方向，测评/复盘跑完后幂等 upsert；
 * 供个股详情方向展示与首页「看涨/看跌」两个模块查询复用
 */
export const stockStrategyDirection = mysqlTable('stock_strategy_direction', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 证券代码 */
  stockCode: varchar('stock_code', { length: 20 }).notNull(),
  /** 证券名称 */
  stockName: varchar('stock_name', { length: 64 }),
  /** 战法键（strategies.strategy_key） */
  strategyKey: varchar('strategy_key', { length: 32 }).notNull(),
  /** 战法名称（strategies.strategy_name） */
  strategyName: varchar('strategy_name', { length: 64 }),
  /** 统一信号（权威快照） */
  signal: text('signal'),
  /** 方向：看涨/看跌/中性 */
  direction: varchar('direction', { length: 16 }),
  /** 数据交易日 */
  tradeDate: date('trade_date', { mode: 'string' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  ukUserStockStrategy: unique().on(table.userId, table.stockCode, table.strategyKey),
  idxUserStock: index('idx_user_stock').on(table.userId, table.stockCode),
}));

/**
 * 筹码分布每日快照表 chip_snapshots
 * 打开筹码峰卡片时自动 upsert 当日筹码分布（按 股票+交易日 幂等）+ 东财最新披露期股东户数
 * 数据为公开行情衍生（日K+流通股本+股东户数），全局共享可覆盖，无需 user_id 隔离
 */
export const chipSnapshots = mysqlTable('chip_snapshots', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 证券代码 */
  stockCode: varchar('stock_code', { length: 6 }).notNull(),
  /** 证券名称（冗余方便查看） */
  stockName: varchar('stock_name', { length: 64 }),
  /** 交易日（筹码现价对应K线收盘日） */
  snapshotDate: date('snapshot_date', { mode: 'string' }).notNull(),
  /** 估算窗口（交易日数） */
  windowDays: int('window_days').notNull().default(250),
  /** 流通股本（股） */
  floatShares: bigint('float_shares', { mode: 'number' }),
  /** 现价（前复权） */
  currentPrice: decimal('current_price', { precision: 10, scale: 3 }),
  /** 加权平均成本（元） */
  avgCost: decimal('avg_cost', { precision: 10, scale: 3 }),
  /** 主峰价位（元） */
  peakPrice: decimal('peak_price', { precision: 10, scale: 3 }),
  /** 获利比例 % */
  profitRatio: decimal('profit_ratio', { precision: 6, scale: 2 }),
  /** 90%筹码集中度 % */
  concentration90: decimal('concentration90', { precision: 6, scale: 2 }),
  /** 90%筹码成本下沿 */
  costLow90: decimal('cost_low90', { precision: 10, scale: 3 }),
  /** 90%筹码成本上沿 */
  costHigh90: decimal('cost_high90', { precision: 10, scale: 3 }),
  /** 阶段键 BUILD/PUMP/WASH/BREAK/EXIT/WATCH */
  stage: varchar('stage', { length: 20 }),
  /** 阶段中文标签 */
  stageLabel: varchar('stage_label', { length: 32 }),
  /** 阶段命中依据（≤3条） */
  stageReasons: json('stage_reasons'),
  /** 阶段判读核心指标快照 */
  stageMetrics: json('stage_metrics'),
  /** 完整筹码分布（含bins） */
  distribution: json('distribution').notNull(),
  /** 股东户数（东财最新披露期） */
  holderNum: bigint('holder_num', { mode: 'number' }),
  /** 股东户数较上期增减 */
  holderNumChange: bigint('holder_num_change', { mode: 'number' }),
  /** 股东户数环比 %（负=筹码集中） */
  holderNumRatio: decimal('holder_num_ratio', { precision: 8, scale: 2 }),
  /** 股东户数统计截止日 */
  holderDataDate: date('holder_data_date', { mode: 'string' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  ukStockDate: unique().on(table.stockCode, table.snapshotDate),
  idxSnapshotDate: index('idx_snapshot_date').on(table.snapshotDate),
}));

/**
 * 板块热度积分表 sector_heat_scores
 * 每交易日记录涨幅前10/跌幅前10板块当日涨跌幅（涨正跌负=分值），
 * 热度总分 = 有效期窗口内分值之和（可为负）；同日重复刷新 upsert 覆盖（天然去重）
 */
export const sectorHeatScores = mysqlTable('sector_heat_scores', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 交易日 */
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  /** 板块名称 */
  sectorName: varchar('sector_name', { length: 64 }).notNull(),
  /** 东财板块BK码（如 BK1408），可空 */
  sectorCode: varchar('sector_code', { length: 16 }),
  /** 当日涨跌幅百分比=当日分值（涨正跌负） */
  changePct: decimal('change_pct', { precision: 8, scale: 4 }).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  ukTradeDateSectorName: unique().on(table.tradeDate, table.sectorName),
  idxSectorCode: index('idx_sector_code').on(table.sectorCode),
  idxSectorName: index('idx_sector_name').on(table.sectorName),
}));

/**
 * 板块38战法评分表 sector_ma38_score
 * 个人复盘时对概念板块按38战法（3日/8日均线）批量评分，复盘完成后按 trade_date 幂等 upsert
 * 各评分项单列（金叉/趋势/趋势放大缩小/创新高新低/高低点），可持续加项
 */
export const sectorMa38Score = mysqlTable('sector_ma38_score', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 所属用户ID */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 概念板块ID */
  conceptId: bigint('concept_id', { mode: 'number' }).notNull(),
  /** 板块名称（冗余快照） */
  conceptName: varchar('concept_name', { length: 64 }).notNull(),
  /** 东财板块BK码（可空） */
  conceptCode: varchar('concept_code', { length: 16 }),
  /** 评分对应交易日 */
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  /** 总分 = 各评分项之和 */
  totalScore: decimal('total_score', { precision: 8, scale: 4 }).notNull(),
  /** 金叉/死叉评分 */
  goldenCross: decimal('golden_cross', { precision: 8, scale: 4 }),
  /** 趋势（多头/空头）评分 */
  trend: decimal('trend', { precision: 8, scale: 4 }),
  /** 趋势扩大/缩小评分 */
  trendScope: decimal('trend_scope', { precision: 8, scale: 4 }),
  /** 创新高/新低评分 */
  newHighLow: decimal('new_high_low', { precision: 8, scale: 4 }),
  /** 高点/低点评分 */
  highLow: decimal('high_low', { precision: 8, scale: 4 }),
  /** 数据状态：'ok'=评分计算成功；'no_data'=该复盘日三源均取不到K线（占位，总分0，保证读库覆盖全板块避免每次全量重算） */
  dataStatus: varchar('data_status', { length: 8 }).notNull().default('ok'),
  /** 板块K线数据来源：'mx'=妙想每日收盘价；'eastmoney'=东财板块指数日K；'no_data'=未命中任何来源 */
  dataSource: varchar('data_source', { length: 16 }).notNull().default('no_data'),
  /** 最新收盘价（原始指标，便于追溯） */
  closePrice: decimal('close_price', { precision: 14, scale: 4 }),
  /** 当日 MA3 */
  ma3: decimal('ma3', { precision: 14, scale: 4 }),
  /** 当日 MA8 */
  ma8: decimal('ma8', { precision: 14, scale: 4 }),
  /** 当日 (ma3-ma8)/ma8*100，用于强度排序 */
  diffPct: decimal('diff_pct', { precision: 10, scale: 4 }),
  /** 板块日K序列 JSON（[{date,open,close,high,low,volume,amount}]），点击板块名弹窗渲染K线+MA3/MA8 用 */
  klineJson: json('kline_json'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  ukUserConceptDate: unique().on(table.userId, table.conceptId, table.tradeDate),
  idxUserDate: index('idx_user_date').on(table.userId, table.tradeDate),
}));

/**
 * AI 聊天会话表 chat_conversations
 * 每个用户的多轮问答会话，可绑定一只股票作为默认上下文
 */
export const chatConversations = mysqlTable('chat_conversations', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID（会话隔离） */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 会话标题（首条提问前 20 字自动生成） */
  title: varchar('title', { length: 128 }).notNull().default('新对话'),
  /** 绑定标的代码（可空=不绑定） */
  stockCode: varchar('stock_code', { length: 16 }),
  /** 绑定标的名称 */
  stockName: varchar('stock_name', { length: 64 }),
  /** 消息条数（含用户与助手） */
  messageCount: int('message_count').notNull().default(0),
  /** 最后一条消息时间（列表排序用） */
  lastMessageAt: datetime('last_message_at'),
  /** 软删除时间 */
  deletedAt: datetime('deleted_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  idxChatConvUser: index('idx_chat_conv_user').on(table.userId, table.lastMessageAt),
}));

/**
 * AI 聊天消息表 chat_messages
 * 每条提问/回答一条记录；context_json 保存本次注入给模型的数据摘要，供事后核查
 */
export const chatMessages = mysqlTable('chat_messages', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 关联 chat_conversations.id */
  conversationId: bigint('conversation_id', { mode: 'number' }).notNull(),
  /** 所属用户ID（冗余，便于直接查） */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 客户端请求幂等键（仅用户消息写入，同一用户内唯一） */
  clientRequestId: varchar('client_request_id', { length: 36 }),
  /** 角色：user/assistant/system */
  role: varchar('role', { length: 16 }).notNull(),
  /** 消息正文（Markdown） */
  content: mediumtext('content').notNull(),
  /** 状态：streaming/success/error/aborted */
  status: varchar('status', { length: 16 }).notNull().default('success'),
  /** 本次注入给模型的上下文摘要 JSON */
  contextJson: mediumtext('context_json'),
  /** 聊天编排：路由决策 / 执行摘要 / 待补全状态 JSON */
  orchestrationJson: mediumtext('orchestration_json'),
  /** 本次消息命中的能力类型：chat / workflow / tool */
  routeType: varchar('route_type', { length: 16 }),
  /** 本次消息命中的能力 key（workflowKey 或 toolKey） */
  routeKey: varchar('route_key', { length: 64 }),
  /** 本次使用的智能体ID（ai_modes.id） */
  modeId: bigint('mode_id', { mode: 'number' }),
  /** 智能体名称（冗余） */
  modeName: varchar('mode_name', { length: 64 }),
  /** 本次使用的大模型ID */
  modelId: bigint('model_id', { mode: 'number' }),
  /** 大模型名称（冗余） */
  modelName: varchar('model_name', { length: 64 }),
  promptTokens: int('prompt_tokens'),
  completionTokens: int('completion_tokens'),
  /** 估算成本（元） */
  costYuan: decimal('cost_yuan', { precision: 10, scale: 6 }),
  /** 耗时（毫秒） */
  durationMs: int('duration_ms'),
  /** 失败原因 */
  errorMessage: varchar('error_message', { length: 500 }),
  /** 反馈：1赞/-1踩/0未评价 */
  feedback: int('feedback').notNull().default(0),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  idxChatMsgConv: index('idx_chat_msg_conv').on(table.conversationId, table.id),
  ukChatMsgUserRequest: unique('uk_chat_msg_user_request').on(table.userId, table.clientRequestId),
}));

/**
 * 前端埋点事件表 analytics_events
 *
 * 设计取舍：
 *   - event_id 唯一键做幂等：fetch keepalive + 失败重发 + pagehide 补发会让同一事件发多次
 *   - user_id 从 JWT 解出，不用前端传值；匿名上报（登录页）为 NULL
 *   - props 用 JSON，只放 id / 枚举，不放金额与正文
 *   - 单用户约 300-500 条/天，保留 90 天
 */
export const analyticsEvents = mysqlTable('analytics_events', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 前端生成的唯一事件 ID，幂等去重用 */
  eventId: varchar('event_id', { length: 36 }).notNull().unique(),
  /** 所属用户ID（JWT 解出，匿名上报为 NULL） */
  userId: bigint('user_id', { mode: 'number' }),
  /** 会话ID，30 分钟无操作算新会话 */
  sessionId: varchar('session_id', { length: 36 }).notNull(),
  /** 事件名：模块_动作，如 page_view / review_step_submit */
  event: varchar('event', { length: 48 }).notNull(),
  /** 页面路径 */
  page: varchar('page', { length: 128 }),
  pageTitle: varchar('page_title', { length: 64 }),
  /** 曝光 / 点击的目标标识 */
  target: varchar('target', { length: 64 }),
  /** 停留时长或接口耗时（毫秒） */
  durationMs: int('duration_ms'),
  /** 自定义属性（JSON） */
  props: json('props'),
  ua: varchar('ua', { length: 255 }),
  screen: varchar('screen', { length: 24 }),
  /** prod / dev */
  env: varchar('env', { length: 12 }).notNull().default('prod'),
  /** 前端事件时间 */
  clientTs: datetime('client_ts', { mode: 'date', fsp: 3 }).notNull(),
  /** 服务端接收时间 */
  serverTs: datetime('server_ts', { mode: 'date', fsp: 3 }).notNull().default(new Date()),
}, (table) => ({
  idxUserTs: index('idx_user_ts').on(table.userId, table.clientTs),
  idxEventTs: index('idx_event_ts').on(table.event, table.clientTs),
  idxPageTs: index('idx_page_ts').on(table.page, table.clientTs),
}));

/**
 * 日内做T 主记录表 intraday_t_records
 *
 * 设计取舍：
 *   - 一次「首腿」= 一条记录；反T（先卖后买）与正T（先买后卖）共用一张表，
 *     用 direction + open_side 驱动校验/算价/文案，避免双表后聚合与状态机翻倍；
 *   - 字段方向中立：open_* 表示首腿、close_* 表示第二腿（不叫 buy_x / sell_x，
 *     否则正T 下语义会反转）；
 *   - 只读持仓、不回写：holding_qty_at_open 等只是首腿时刻的审计快照，
 *     永远不更新 stock_pool / holding_snapshots（上传快照是唯一事实源）；
 *   - suitability_* 属 P1 预留列，P0 建空列以避免二次迁移。
 */
export const intradayTRecords = mysqlTable('intraday_t_records', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 所属用户ID（所有查询按此隔离） */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 证券类型：STOCK / ETF / CB，决定印花税与过户费是否适用 */
  securityType: varchar('security_type', { length: 16 }).notNull().default('STOCK'),
  /** 交易日（YYYY-MM-DD） */
  tradeDate: date('trade_date').notNull(),
  /** 方向：SELL_FIRST=反T（先卖后买）/ BUY_FIRST=正T（先买后卖） */
  direction: varchar('direction', { length: 16 }).notNull().default('SELL_FIRST'),
  /** 首腿方向（冗余，SELL/BUY，便于审计与聚合） */
  openSide: varchar('open_side', { length: 8 }).notNull().default('SELL'),
  /** 首腿成交价（反T=卖出价 / 正T=买入价） */
  openPrice: decimal('open_price', { precision: 10, scale: 3 }).notNull(),
  openQty: int('open_qty').notNull(),
  openAmount: decimal('open_amount', { precision: 14, scale: 2 }).notNull(),
  openTime: datetime('open_time').notNull(),
  /** 首腿来源：MANUAL / OPERATION_IMPORT / AI_SUGGEST */
  openSource: varchar('open_source', { length: 16 }).notNull().default('MANUAL'),
  openFeeCommission: decimal('open_fee_commission', { precision: 12, scale: 2 }).notNull().default('0'),
  /** 首腿印花税（仅反T 卖出侧、仅 STOCK） */
  openFeeStamp: decimal('open_fee_stamp', { precision: 12, scale: 2 }).notNull().default('0'),
  openFeeTransfer: decimal('open_fee_transfer', { precision: 12, scale: 2 }).notNull().default('0'),
  openFeeOther: decimal('open_fee_other', { precision: 12, scale: 2 }).notNull().default('0'),
  /** 是否由用户手工覆盖费用（覆盖后不再用费率函数重算首腿费用） */
  feeOverride: boolean('fee_override').notNull().default(false),
  /** 目标口径：RATE=按首腿成交额比例 / AMOUNT=固定金额 */
  targetMode: varchar('target_mode', { length: 16 }).notNull().default('RATE'),
  targetRate: decimal('target_rate', { precision: 6, scale: 4 }),
  targetAmount: decimal('target_amount', { precision: 12, scale: 2 }),
  /** 不亏反向成交价（反T=不亏回买价 / 正T=不亏回卖价） */
  breakevenClosePrice: decimal('breakeven_close_price', { precision: 10, scale: 3 }).notNull(),
  /** 目标收益反向成交价 */
  targetClosePrice: decimal('target_close_price', { precision: 10, scale: 3 }).notNull(),
  /** 建议反向成交区间（P1 才计算，P0 允许为空） */
  suggestCloseLow: decimal('suggest_close_low', { precision: 10, scale: 3 }),
  suggestCloseHigh: decimal('suggest_close_high', { precision: 10, scale: 3 }),
  /** 首腿时刻的持仓快照（审计，只读不写回） */
  holdingQtyAtOpen: int('holding_qty_at_open'),
  frozenQtyAtOpen: int('frozen_qty_at_open'),
  /** 反T：可用卖出底仓；正T：可卖底仓（昨仓口径） */
  availableQtyAtOpen: int('available_qty_at_open'),
  /** 正T 专用：用户填写/记忆的可用资金；反T 可空 */
  availableCashAtOpen: decimal('available_cash_at_open', { precision: 14, scale: 2 }),
  /** 正T 专用：首腿买入后单股仓位占比（估算） */
  positionRatioAfterOpen: decimal('position_ratio_after_open', { precision: 8, scale: 4 }),
  /** 第二腿累计数量（与 intraday_t_fills 同事务维护） */
  closeQty: int('close_qty').notNull().default(0),
  closeAvgPrice: decimal('close_avg_price', { precision: 10, scale: 3 }),
  closeAmount: decimal('close_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  closeFee: decimal('close_fee', { precision: 12, scale: 2 }).notNull().default('0'),
  /** 最后一次第二腿成交时间 */
  closeTime: datetime('close_time'),
  /** 状态：OPEN / PARTIAL / FILLED / ABANDONED / EXPIRED（P0 不自动 EXPIRED） */
  status: varchar('status', { length: 16 }).notNull().default('OPEN'),
  /** 本轮做T 净收益（openCash + closeCash，两方向同公式） */
  realizedProfit: decimal('realized_profit', { precision: 14, scale: 2 }),
  /** 净收益率（占首腿成交额） */
  realizedProfitRate: decimal('realized_profit_rate', { precision: 8, scale: 4 }),
  /**
   * 成本摊薄额（元/股，净收益/首腿前持仓数量）。
   * 精度取 4 位：方案示例为 0.0283 元/股，scale=2 会把 0.0283 存成 0.03 丢失信息。
   */
  costDilution: decimal('cost_dilution', { precision: 14, scale: 4 }),
  /** 结算时收盘价（EXPIRED/ABANDONED 用） */
  closePrice: decimal('close_price', { precision: 10, scale: 3 }),
  /** 适合度快照（P1 字段，P0 空列） */
  suitabilityLevel: varchar('suitability_level', { length: 16 }),
  suitabilityScore: int('suitability_score'),
  /** 幂等键：sha256(userId|code|direction|price(3)|qty|time 分钟)，与 user_id 组成唯一键 */
  idempotencyKey: varchar('idempotency_key', { length: 64 }),
  /** 不适合时用户强制记录（P0 固定 false） */
  forcedByUser: boolean('forced_by_user').notNull().default(false),
  /** 来源渠道：FORM / CHAT / API（P0 固定 FORM） */
  sourceChannel: varchar('source_channel', { length: 16 }).notNull().default('FORM'),
  /** 条件单状态：NONE / PENDING / PLACED / CANCELLED */
  conditionOrderStatus: varchar('condition_order_status', { length: 16 }).notNull().default('NONE'),
  conditionOrderNote: varchar('condition_order_note', { length: 128 }),
  conditionOrderUpdatedAt: datetime('condition_order_updated_at'),
  conditionOrderUpdatedBy: bigint('condition_order_updated_by', { mode: 'number' }),
  /** 触发条件：DIP_BUY / PULLBACK_SELL / RISE_SELL / GRID / TP_SL（来自回复或训练条件单） */
  triggerMode: varchar('trigger_mode', { length: 16 }),
  /** 触发条件-监控价 */
  triggerMonitorPrice: decimal('trigger_monitor_price', { precision: 10, scale: 3 }),
  /** 触发条件-幅度(%) */
  triggerPct: decimal('trigger_pct', { precision: 6, scale: 2 }),
  /** 触发条件-目标价 */
  triggerTargetPrice: decimal('trigger_target_price', { precision: 10, scale: 3 }),
  /** 条件单参数：与股感训练 trigger_params 同名同义（validDays/repeatPolicy/maxFills + 模式专属字段） */
  triggerParams: json('trigger_params'),
  /** 来源训练条件单 id（可空） */
  trainingOrderId: bigint('training_order_id', { mode: 'number' }),
  /**
   * 转为基数的时刻（非空 = 已转）。
   * 为什么独立于 status：ABANDONED 已被「结束做T」占用，新增状态会波及前端状态枚举；
   * 独立列既保留审计，又能让做T数统计与做T折算精确排除已转记录。
   */
  baselineConvertedAt: datetime('baseline_converted_at'),
  /** 执行转基数的用户ID */
  baselineConvertedBy: bigint('baseline_converted_by', { mode: 'number' }),
  note: varchar('note', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: bigint('deleted_by', { mode: 'number' }),
}, (table) => ({
  ukDotUuid: unique('uk_dot_uuid').on(table.uuid),
  ukDotIdempotency: unique('uk_dot_idempotency').on(table.userId, table.idempotencyKey),
  idxDotUserDate: index('idx_dot_user_date').on(table.userId, table.tradeDate, table.stockCode),
  idxDotUserStatus: index('idx_dot_user_status').on(table.userId, table.status, table.tradeDate),
  idxDotUserDirection: index('idx_dot_user_direction').on(table.userId, table.direction, table.tradeDate, table.status),
  idxDotCondition: index('idx_dot_condition').on(table.userId, table.conditionOrderStatus, table.tradeDate),
  idxDotSort: index('idx_dot_sort').on(table.userId, table.tradeDate, table.openTime),
}));

/**
 * 持仓做T对账检查结果表 stock_reconcile_checks
 *
 * 按「用户 + 股票 + 复盘日」保存一次对账结果：
 *   上一交易日快照数量 + 当日正T首腿买入 - 当日反T首腿卖出 = 最新持有数量
 * result_json 保留全部检查项与异常明细，供页面标签与排查。
 * 状态始终以最近一次重算为准（BALANCED / UNBALANCED / SKIPPED）：
 * 做T 记录被删除或追加后必须能回到 UNBALANCED，页面才会重新提示补录；
 * RESOLVED 仅作为历史「人工标记已处理」保留，不再阻止重算覆盖。
 */
export const stockReconcileChecks = mysqlTable('stock_reconcile_checks', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 所属用户 */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull().default(''),
  /** 复盘日 */
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  /**
   * 对账基准日期（2026-11-30 起 = 股票基数建立日；历史行是上一快照日期）
   * 列名沿用 prev_* 是为了零迁移，语义见 holdingReconcile.handler 的 BASELINE 检查项。
   */
  prevSnapshotDate: date('prev_snapshot_date', { mode: 'string' }),
  /** 对账基准数量（现在 = 基数余额 baseline_share_balance；历史行是上一快照数量） */
  prevQty: int('prev_qty').notNull().default(0),
  /** 当日最新持有数量 */
  currentQty: int('current_qty').notNull().default(0),
  /** 当日正T首腿买入合计 */
  tBuyQty: int('t_buy_qty').notNull().default(0),
  /** 当日反T首腿卖出合计 */
  tSellQty: int('t_sell_qty').notNull().default(0),
  /** 当日做T记录笔数 */
  tCount: int('t_count').notNull().default(0),
  /** 期望数量（上一快照 + 买 - 卖） */
  expectedQty: int('expected_qty').notNull().default(0),
  /** 差额（当前 - 期望）：正=未登记买入，负=未登记卖出 */
  residualQty: int('residual_qty').notNull().default(0),
  /** 1=平衡 */
  balanced: boolean('balanced').notNull().default(false),
  /** BALANCED / UNBALANCED / RESOLVED / SKIPPED */
  status: varchar('status', { length: 16 }).notNull().default('PENDING'),
  /** NONE / LOW / MEDIUM / HIGH */
  riskLevel: varchar('risk_level', { length: 8 }).notNull().default('NONE'),
  /** 检查项/异常明细/快照/做T汇总全量 */
  resultJson: json('result_json'),
  /** 处理建议 */
  suggestion: varchar('suggestion', { length: 255 }),
  /** 对账工作流 run id */
  runId: bigint('run_id', { mode: 'number' }),
  /** 最近一次检查时间 */
  checkedAt: datetime('checked_at'),
  /** 标记已处理时间 */
  resolvedAt: datetime('resolved_at'),
  /** 标记已处理的用户 */
  resolvedBy: bigint('resolved_by', { mode: 'number' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukSrcUserStockDate: unique('uk_src_user_stock_date').on(table.userId, table.stockCode, table.tradeDate),
  idxSrcUserDate: index('idx_src_user_date').on(table.userId, table.tradeDate, table.balanced),
}));

/**
 * 做T 成交明细表 intraday_t_fills
 *
 * 为什么需要分笔明细：反T 可分批回买、正T 可分批回卖，主表累计字段无法追溯；
 * 主表累计字段（close_qty/close_avg_price/close_fee）只做列表性能用，
 * 两者必须由同一结算函数在同一事务内写出，禁止分别更新。
 */
export const intradayTFills = mysqlTable('intraday_t_fills', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 关联 intraday_t_records.id */
  tRecordId: bigint('t_record_id', { mode: 'number' }).notNull(),
  /** 冗余代码，便于按股直接查询 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 腿：OPEN=首腿 / CLOSE=第二腿 */
  leg: varchar('leg', { length: 8 }).notNull(),
  /** 买卖方向：反T OPEN=SELL、CLOSE=BUY；正T OPEN=BUY、CLOSE=SELL */
  side: varchar('side', { length: 8 }).notNull(),
  price: decimal('price', { precision: 10, scale: 3 }).notNull(),
  qty: int('qty').notNull(),
  amount: decimal('amount', { precision: 14, scale: 2 }).notNull(),
  feeCommission: decimal('fee_commission', { precision: 12, scale: 2 }).notNull().default('0'),
  feeStamp: decimal('fee_stamp', { precision: 12, scale: 2 }).notNull().default('0'),
  feeTransfer: decimal('fee_transfer', { precision: 12, scale: 2 }).notNull().default('0'),
  feeOther: decimal('fee_other', { precision: 12, scale: 2 }).notNull().default('0'),
  filledAt: datetime('filled_at').notNull(),
  /** 来源：MANUAL / CHAT / OPERATION_IMPORT / AI_SUGGEST */
  source: varchar('source', { length: 16 }).notNull().default('MANUAL'),
  note: varchar('note', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  /** 成交明细允许软删（删除某笔第二腿后重算主表） */
  deletedAt: datetime('deleted_at'),
}, (table) => ({
  idxDotFillRecord: index('idx_dot_fill_record').on(table.tRecordId, table.leg, table.filledAt),
}));

/**
 * 做T 条件单标记操作流水表 intraday_t_condition_logs
 *
 * 主表只保留最新状态供列表筛选；每次单条/批量标记都追加一条流水，
 * 满足「操作时间与操作人可追溯」；批量标记共用同一 batch_id 且整批事务。
 */
export const intradayTConditionLogs = mysqlTable('intraday_t_condition_logs', {
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  recordId: bigint('record_id', { mode: 'number' }).notNull(),
  fromStatus: varchar('from_status', { length: 16 }).notNull(),
  toStatus: varchar('to_status', { length: 16 }).notNull(),
  note: varchar('note', { length: 128 }),
  /** 批量操作批次（单条为空） */
  batchId: varchar('batch_id', { length: 32 }),
  operatedBy: bigint('operated_by', { mode: 'number' }).notNull(),
  operatedAt: datetime('operated_at').notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  idxDotConditionLog: index('idx_dot_condition_log').on(table.recordId, table.operatedAt),
  idxDotConditionUser: index('idx_dot_condition_user').on(table.userId, table.operatedAt),
}));

/**
 * 做T 监听名单 do_t_watch_stocks
 *
 * 用途：把「准备做T」但当日还没有做T记录的股票提前纳入监听池。
 * 约束：唯一键 (user_id, stock_code)；软删后重新添加走「恢复原行」，避免唯一键冲突。
 * 优先级：已有做T记录（P0）> 监听名单（P1）> 自选/板块（P2），P0 阶段只落数据不拉行情。
 * 监听时段（迁移 160）：monitor_duration 档位 + [start_at, end_at) 窗口；
 *   end_at 一律收敛到交易日收盘（do_t_watch_close_time），过期后不再进入 P1 轮询。
 */
export const doTWatchStocks = mysqlTable('do_t_watch_stocks', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  note: varchar('note', { length: 128 }),
  targetPrice: decimal('target_price', { precision: 10, scale: 3 }),
  monitorDuration: mysqlEnum('monitor_duration', ['DAY', 'WEEK', 'MONTH']).notNull().default('DAY'),
  monitorStartAt: datetime('monitor_start_at').notNull(),
  monitorEndAt: datetime('monitor_end_at').notNull(),
  monitorStatus: mysqlEnum('monitor_status', ['ACTIVE', 'EXPIRED']).notNull().default('ACTIVE'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull().$onUpdate(() => new Date()),
  deletedAt: datetime('deleted_at'),
}, (table) => ({
  ukDotWatchUserStock: unique('uk_dot_watch_user_stock').on(table.userId, table.stockCode),
  idxDotWatchUser: index('idx_dot_watch_user').on(table.userId, table.deletedAt, table.updatedAt),
  idxDotWatchActive: index('idx_dot_watch_active').on(table.userId, table.monitorStatus, table.monitorEndAt),
}));

// 做T优先提醒与去重账本（迁移 161）：P1 做T监控任务命中条件后写入，
// 去重键唯一索引 + 冷却/上限/静音落库，多端一致；不把提醒状态塞进主记录表
export const intradayTAlerts = mysqlTable('intraday_t_alerts', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  recordId: bigint('record_id', { mode: 'number' }),
  watchId: bigint('watch_id', { mode: 'number' }),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  direction: varchar('direction', { length: 16 }),
  condition: varchar('condition', { length: 32 }).notNull(),
  level: varchar('level', { length: 16 }).notNull(),
  price: decimal('price', { precision: 10, scale: 3 }),
  targetPrice: decimal('target_price', { precision: 10, scale: 3 }),
  message: varchar('message', { length: 255 }).notNull(),
  dedupeKey: varchar('dedupe_key', { length: 96 }).notNull(),
  alertCount: int('alert_count').default(1).notNull(),
  triggeredAt: datetime('triggered_at').notNull(),
  deliveredAt: datetime('delivered_at'),
  readAt: datetime('read_at'),
  mutedUntil: datetime('muted_until'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukDotAlertUuid: unique('uk_dot_alert_uuid').on(table.uuid),
  ukDotAlertDedupe: unique('uk_dot_alert_dedupe').on(table.userId, table.dedupeKey),
  idxDotAlertUser: index('idx_dot_alert_user').on(table.userId, table.deliveredAt),
  idxDotAlertRecord: index('idx_dot_alert_record').on(table.recordId, table.condition, table.triggeredAt),
  idxDotAlertStock: index('idx_dot_alert_stock').on(table.userId, table.stockCode, table.condition, table.triggeredAt),
  idxDotAlertTriggered: index('idx_dot_alert_triggered').on(table.userId, table.triggeredAt),
}));

// ============================================================
// AI 工作流 P0（B1）—— 6 张表：定义 / 版本 / 节点 / 执行记录 / 节点 trace / 只读工具注册表
// 与 migrations/162~164 的 DDL 一一对应。注意：
//   1) aiWorkflowRuns 主表刻意不放任何 text/mediumtext，避免列表排序触发 ER_OUT_OF_SORTMEMORY；
//   2) 大字段只有 aiWorkflowStepRuns.inputJson / outputJson 两处。
// ============================================================

/**
 * AI 工作流定义（元数据）ai_workflows
 * 只存元数据与「当前生效版本指针」，不放任何大字段
 */
export const aiWorkflows = mysqlTable('ai_workflows', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 稳定业务键，代码只认这个（如 stock_eval_v1） */
  workflowKey: varchar('workflow_key', { length: 64 }).notNull(),
  workflowName: varchar('workflow_name', { length: 128 }).notNull(),
  description: varchar('description', { length: 500 }),
  /** 业务场景归属 */
  bizScene: varchar('biz_scene', { length: 32 }).default('STOCK_EVAL').notNull(),
  /** DRAFT / PUBLISHED / DISABLED */
  status: varchar('status', { length: 16 }).default('DRAFT').notNull(),
  /** 当前生效版本 id，NULL 表示从未发布 */
  currentVersionId: bigint('current_version_id', { mode: 'number' }),
  /** 单流程开关（与 sys_configs 双保险，读取以配置优先） */
  enabled: boolean('enabled').default(false).notNull(),
  createdBy: bigint('created_by', { mode: 'number' }),
  updatedBy: bigint('updated_by', { mode: 'number' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
}, (table) => ({
  ukAiWfWorkflowUuid: unique('uk_ai_wf_workflow_uuid').on(table.uuid),
  ukAiWfWorkflowKey: unique('uk_ai_wf_workflow_key').on(table.workflowKey),
  idxAiWfWorkflowStatus: index('idx_ai_wf_workflow_status').on(table.status),
  idxAiWfWorkflowScene: index('idx_ai_wf_workflow_scene').on(table.bizScene, table.status),
}));

/**
 * AI 工作流版本 ai_workflow_versions
 * 版本快照不可变；definition 是 JSON，列表接口不得 select
 */
export const aiWorkflowVersions = mysqlTable('ai_workflow_versions', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  workflowId: bigint('workflow_id', { mode: 'number' }).notNull(),
  /** 同 workflow 内从 1 递增 */
  versionNo: int('version_no').notNull(),
  /** 版本快照 {nodes:[],edges:[]} */
  definition: json('definition').notNull(),
  /** 规范化 JSON 的 sha256，用于判重 */
  definitionHash: varchar('definition_hash', { length: 64 }).notNull(),
  /** DRAFT / PUBLISHED / ARCHIVED */
  status: varchar('status', { length: 16 }).default('DRAFT').notNull(),
  publishedAt: datetime('published_at'),
  publishedBy: bigint('published_by', { mode: 'number' }),
  remark: varchar('remark', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
}, (table) => ({
  ukAiWfVersionUuid: unique('uk_ai_wf_version_uuid').on(table.uuid),
  ukAiWfVersionNo: unique('uk_ai_wf_version_no').on(table.workflowId, table.versionNo),
  idxAiWfVersionStatus: index('idx_ai_wf_version_status').on(table.workflowId, table.status),
  idxAiWfVersionPublished: index('idx_ai_wf_version_published').on(table.status, table.publishedAt),
}));

/**
 * AI 工作流节点定义 ai_workflow_nodes
 * definition 的摊平视图：发布前校验与按类型统计都走这张表
 */
export const aiWorkflowNodes = mysqlTable('ai_workflow_nodes', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  versionId: bigint('version_id', { mode: 'number' }).notNull(),
  /** 版本内唯一节点键 */
  nodeKey: varchar('node_key', { length: 64 }).notNull(),
  /** start / llm / rule / tool / end（P0 闭集，无 retrieve） */
  nodeType: varchar('node_type', { length: 16 }).notNull(),
  nodeName: varchar('node_name', { length: 128 }).notNull(),
  /** llm/rule/tool 必填；start/end 为空 */
  handlerKey: varchar('handler_key', { length: 64 }),
  /** 声明顺序（仅展示与排错，执行以 edges 为准） */
  seq: int('seq').default(0).notNull(),
  /** 节点参数，只允许白名单标量键 */
  config: json('config'),
  /** 为空取全局 ai_workflow_node_timeout_ms */
  timeoutMs: int('timeout_ms'),
  /** 为空取全局 ai_workflow_node_max_retry */
  maxRetry: int('max_retry'),
  /** 单出边冗余，便于排查 */
  nextNodeKey: varchar('next_node_key', { length: 64 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiWfNodeUuid: unique('uk_ai_wf_node_uuid').on(table.uuid),
  ukAiWfNodeKey: unique('uk_ai_wf_node_key').on(table.versionId, table.nodeKey),
  idxAiWfNodeType: index('idx_ai_wf_node_type').on(table.versionId, table.nodeType),
  idxAiWfNodeSeq: index('idx_ai_wf_node_seq').on(table.versionId, table.seq),
}));

/**
 * AI 工作流执行记录 ai_workflow_runs
 * 主表零大字段：列表查询怎么查都不会把 mediumtext 带进 filesort
 */
export const aiWorkflowRuns = mysqlTable('ai_workflow_runs', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  workflowId: bigint('workflow_id', { mode: 'number' }).notNull(),
  /** 记录跑的是哪个版本，便于复现 */
  versionId: bigint('version_id', { mode: 'number' }).notNull(),
  /** WF{workflowId}-{yyyymmddHHmmss}-{4位随机} */
  runNo: varchar('run_no', { length: 40 }).notNull(),
  /** MANUAL / API / SCHEDULED */
  triggerType: varchar('trigger_type', { length: 16 }).default('MANUAL').notNull(),
  /** 执行场景：NULL=正式执行，TRIAL=编辑器草稿试运行（191） */
  runScene: varchar('run_scene', { length: 16 }),
  triggerUserId: bigint('trigger_user_id', { mode: 'number' }).notNull(),
  /** 业务关联键（股票 keyword/code 等） */
  bizKey: varchar('biz_key', { length: 128 }),
  /** RUNNING / SUCCESS / FAILED / CANCELLED / INTERRUPTED */
  status: varchar('status', { length: 16 }).default('RUNNING').notNull(),
  /** 断点节点，供 resume */
  currentNodeKey: varchar('current_node_key', { length: 64 }),
  totalSteps: int('total_steps').default(0).notNull(),
  llmCalls: int('llm_calls').default(0).notNull(),
  toolCalls: int('tool_calls').default(0).notNull(),
  promptTokens: int('prompt_tokens').default(0).notNull(),
  completionTokens: int('completion_tokens').default(0).notNull(),
  /** 与 ai_mode_runs.cost_yuan 同精度 */
  costYuan: decimal('cost_yuan', { precision: 10, scale: 6 }).default('0').notNull(),
  durationMs: int('duration_ms').default(0).notNull(),
  errorCode: int('error_code'),
  /** 细分错误码（如 QUOTA_DAILY_EXCEEDED）：error_code 数值口径不变，明细走本列（191） */
  errorCodeName: varchar('error_code_name', { length: 64 }),
  /** 截断到 500，完整堆栈进 trace */
  errorMessage: varchar('error_message', { length: 500 }),
  /** 是否回落旧路径 */
  fallbackUsed: boolean('fallback_used').default(false).notNull(),
  /** C-D5 影子执行：1=只 propose、不写库；老 run 默认 0 */
  shadowMode: boolean('shadow_mode').default(false).notNull(),
  /** 父 run id：子工作流调用时写入，供跨层等待的父子续跑与追溯使用 */
  parentRunId: bigint('parent_run_id', { mode: 'number' }),
  /** 父 run 中发起调用的 workflow 节点 key */
  parentNodeKey: varchar('parent_node_key', { length: 64 }),
  startedAt: localDateTime('started_at').notNull(),
  finishedAt: localDateTime('finished_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiWfRunUuid: unique('uk_ai_wf_run_uuid').on(table.uuid),
  ukAiWfRunNo: unique('uk_ai_wf_run_no').on(table.runNo),
  idxAiWfRunWfStarted: index('idx_ai_wf_run_wf_started').on(table.workflowId, table.startedAt),
  idxAiWfRunUserStatusStarted: index('idx_ai_wf_run_user_status_started').on(table.triggerUserId, table.status, table.startedAt),
  idxAiWfRunStatusStarted: index('idx_ai_wf_run_status_started').on(table.status, table.startedAt),
  idxAiWfRunParent: index('idx_ai_wf_run_parent').on(table.parentRunId),
}));

/**
 * AI 工作流节点 trace ai_workflow_step_runs
 * 大字段唯一落点：inputJson / outputJson 只允许按 runId 或单条 stepId 读取
 */
export const aiWorkflowStepRuns = mysqlTable('ai_workflow_step_runs', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  runId: bigint('run_id', { mode: 'number' }).notNull(),
  nodeKey: varchar('node_key', { length: 64 }).notNull(),
  nodeType: varchar('node_type', { length: 16 }).notNull(),
  handlerKey: varchar('handler_key', { length: 64 }),
  /** 本次执行内的实际顺序，从 1 起 */
  seq: int('seq').notNull(),
  /** RUNNING / SUCCESS / FAILED / SKIPPED */
  status: varchar('status', { length: 16 }).notNull(),
  /** 重试序号，1=首跑 */
  attemptNo: int('attempt_no').default(1).notNull(),
  inputSummary: varchar('input_summary', { length: 500 }),
  outputSummary: varchar('output_summary', { length: 500 }),
  /** 仅详情接口按 runId/stepId 读取 */
  inputJson: mediumtext('input_json'),
  /** resume 的断点数据源 */
  outputJson: mediumtext('output_json'),
  /** 完整错误 */
  errorMessage: text('error_message'),
  /** 细分错误码，前端据此归类，不再匹配 error_message 文案（191） */
  errorCodeName: varchar('error_code_name', { length: 64 }),
  /** C-C：迭代序号 / 迭代键（单节点执行为 NULL） */
  iterationNo: int('iteration_no'),
  iterationKey: varchar('iteration_key', { length: 128 }),
  /** C-C：父容器 step id */
  parentStepId: bigint('parent_step_id', { mode: 'number' }),
  /** 实际走过的边（branch 命中边可据此复盘） */
  edgeKey: varchar('edge_key', { length: 160 }),
  /** 是否声明了写副作用 */
  writeEffect: boolean('write_effect').default(false).notNull(),
  /** 影子模式下被写守卫拦截的次数 */
  shadowBlocked: int('shadow_blocked').default(0).notNull(),
  /** C-D5：影子执行 propose 的「本来会写什么」 */
  wouldWriteJson: mediumtext('would_write_json'),
  /** C-F：本次节点实际引用的提示词资产与版本（未引用为 NULL），用于回答「run 用了哪版提示词」 */
  promptAssetKey: varchar('prompt_asset_key', { length: 64 }),
  promptAssetVersionId: bigint('prompt_asset_version_id', { mode: 'number' }),
  promptAssetVersionNo: int('prompt_asset_version_no'),
  durationMs: int('duration_ms').default(0).notNull(),
  startedAt: localDateTime('started_at').notNull(),
  finishedAt: localDateTime('finished_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiWfStepUuid: unique('uk_ai_wf_step_uuid').on(table.uuid),
  idxAiWfStepRunSeq: index('idx_ai_wf_step_run_seq').on(table.runId, table.seq),
  idxAiWfStepRunNode: index('idx_ai_wf_step_run_node').on(table.runId, table.nodeKey),
}));

/**
 * run 级变量快照 ai_workflow_run_vars（C-B4）
 * 写一次不可变：同 run 内 (run_id, var_name) 唯一；resume 先恢复此表再继续跑
 */
export const aiWorkflowRunVars = mysqlTable('ai_workflow_run_vars', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  runId: bigint('run_id', { mode: 'number' }).notNull(),
  varName: varchar('var_name', { length: 64 }).notNull(),
  /** JSON 编码的变量值（任意类型） */
  valueJson: mediumtext('value_json').notNull(),
  /** 首次写入的节点（写冲突定位 / 审计） */
  sourceNodeKey: varchar('source_node_key', { length: 64 }).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiWfRunVarUuid: unique('uk_ai_wf_run_var_uuid').on(table.uuid),
  ukAiWfRunVarName: unique('uk_ai_wf_run_var_name').on(table.runId, table.varName),
  idxAiWfRunVarRun: index('idx_ai_wf_run_var_run').on(table.runId),
}));

/**
 * 幂等键 ai_workflow_idempotency（C-D3）
 * (workflow_id, idem_key) 唯一：同键 3 次触发只产生 1 条 run
 */
export const aiWorkflowIdempotency = mysqlTable('ai_workflow_idempotency', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  workflowId: bigint('workflow_id', { mode: 'number' }).notNull(),
  idemKey: varchar('idem_key', { length: 128 }).notNull(),
  /** 预留期可为 NULL（先占键、后建 run），用于并发窗口识别 */
  runId: bigint('run_id', { mode: 'number' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiWfIdemUuid: unique('uk_ai_wf_idem_uuid').on(table.uuid),
  ukAiWfIdemKey: unique('uk_ai_wf_idem_key').on(table.workflowId, table.idemKey),
  idxAiWfIdemRun: index('idx_ai_wf_idem_run').on(table.runId),
}));

/**
 * 写节点账本 ai_workflow_write_ledger（M2 写副作用能力）
 *
 * 作用：行级写幂等。同一 run 的节点重复执行（重跑 / 重试 / resume）时，
 * (run_id, node_key, write_key) 唯一键命中即跳过该行，保证业务表不会重复写。
 *
 * 注意：账本行必须与业务写入在**同一个事务**里提交，否则会出现
 * 「账本已占位但数据未落库」导致的永久漏写。
 */
export const aiWorkflowWriteLedger = mysqlTable('ai_workflow_write_ledger', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  runId: bigint('run_id', { mode: 'number' }).notNull(),
  nodeKey: varchar('node_key', { length: 64 }).notNull(),
  /** 行级幂等键（由 handler 的 keyFields 拼出） */
  writeKey: varchar('write_key', { length: 128 }).notNull(),
  targetTable: varchar('target_table', { length: 64 }).notNull(),
  operation: varchar('operation', { length: 16 }).notNull(),
  /** CREATED / UPDATED / SKIPPED */
  action: varchar('action', { length: 16 }).notNull(),
  rowId: bigint('row_id', { mode: 'number' }),
  affectedRows: int('affected_rows').default(0).notNull(),
  /** 本行写入的字段快照（审计用，不含敏感列） */
  detailJson: text('detail_json'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiWfWriteUuid: unique('uk_ai_wf_write_uuid').on(table.uuid),
  ukAiWfWriteRow: unique('uk_ai_wf_write_row').on(table.runId, table.nodeKey, table.writeKey),
  idxAiWfWriteRun: index('idx_ai_wf_write_run').on(table.runId),
  idxAiWfWriteTable: index('idx_ai_wf_write_table').on(table.targetTable),
}));

/**
 * 人工确认待办 ai_workflow_approvals（C-F approval）
 *
 * 一条 run + 一个 approval 节点只允许一条待办；approval 节点执行时创建，
 * 批准/拒绝/超时全部写回本表，是「谁在什么时候批/拒了什么」的审计事实源。
 */
export const aiWorkflowApprovals = mysqlTable('ai_workflow_approvals', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  runId: bigint('run_id', { mode: 'number' }).notNull(),
  workflowId: bigint('workflow_id', { mode: 'number' }).notNull(),
  workflowKey: varchar('workflow_key', { length: 64 }).notNull(),
  versionId: bigint('version_id', { mode: 'number' }).notNull(),
  nodeKey: varchar('node_key', { length: 64 }).notNull(),
  /** PENDING / APPROVED / REJECTED / EXPIRED */
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  /** 显式确认人 id 列表（JSON 数组） */
  approverUserIds: varchar('approver_user_ids', { length: 500 }),
  /** 角色范围（JSON 数组） */
  approverRoles: varchar('approver_roles', { length: 255 }),
  /** run 触发人；发起人不允许自批 */
  requestedBy: bigint('requested_by', { mode: 'number' }).notNull(),
  promptText: varchar('prompt_text', { length: 500 }),
  /** 展示给确认人的上游摘要 / would_write（截断后 JSON） */
  summaryJson: mediumtext('summary_json'),
  summaryPreview: varchar('summary_preview', { length: 500 }),
  timeoutSeconds: int('timeout_seconds').default(3600).notNull(),
  /** reject=按拒绝结束 / continue=超时继续 */
  onTimeout: varchar('on_timeout', { length: 16 }).default('reject').notNull(),
  /** 本人确认语义：仅发起人可确认，默认 false（普通审批禁止自批） */
  allowSelfApprove: boolean('allow_self_approve').default(false).notNull(),
  /** 用户确认时提交的最终载荷（做T 卡片改过的草稿），写节点优先使用 */
  decisionPayloadJson: mediumtext('decision_payload_json'),
  expiresAt: datetime('expires_at').notNull(),
  decidedBy: bigint('decided_by', { mode: 'number' }),
  decidedAt: datetime('decided_at'),
  decisionComment: varchar('decision_comment', { length: 500 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiWfApprovalUuid: unique('uk_ai_wf_approval_uuid').on(table.uuid),
  ukAiWfApprovalRunNode: unique('uk_ai_wf_approval_run_node').on(table.runId, table.nodeKey),
  idxAiWfApprovalStatusExpires: index('idx_ai_wf_approval_status_expires').on(table.status, table.expiresAt),
  idxAiWfApprovalRun: index('idx_ai_wf_approval_run').on(table.runId),
  idxAiWfApprovalDecided: index('idx_ai_wf_approval_decided').on(table.decidedBy, table.decidedAt),
}));

/**
 * 工作流操作审计 ai_workflow_audit_logs（U3）
 *
 * 只增不改、持续增长：不存完整定义/提示词正文，只存摘要 + 版本 id 引用。
 * 写入失败不得阻断主流程（服务层 try/catch 后 logger.error），因此本表不是强一致事实源。
 */
export const aiWorkflowAuditLogs = mysqlTable('ai_workflow_audit_logs', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** WORKFLOW / PROMPT_ASSET */
  targetType: varchar('target_type', { length: 16 }).notNull(),
  targetId: bigint('target_id', { mode: 'number' }),
  /** workflow_key / asset_key 冗余快照，按业务键查询不必回 join */
  targetKey: varchar('target_key', { length: 64 }),
  /** CREATE_WORKFLOW / SAVE_DRAFT / PUBLISH / ROLLBACK / PROMPT_* */
  action: varchar('action', { length: 32 }).notNull(),
  versionId: bigint('version_id', { mode: 'number' }),
  versionNo: int('version_no'),
  fromVersionId: bigint('from_version_id', { mode: 'number' }),
  fromVersionNo: int('from_version_no'),
  /** 草稿定义指纹（定长 64），用于比对「这次保存是否真的改了定义」 */
  definitionHash: varchar('definition_hash', { length: 64 }),
  operatorId: bigint('operator_id', { mode: 'number' }).default(0).notNull(),
  /** 操作人姓名快照：用户改名不影响历史可读性 */
  operatorName: varchar('operator_name', { length: 64 }),
  summary: varchar('summary', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiWfAuditUuid: unique('uk_ai_wf_audit_uuid').on(table.uuid),
  idxAiWfAuditTargetTime: index('idx_ai_wf_audit_target_time').on(table.targetType, table.targetKey, table.createdAt),
  idxAiWfAuditOperatorTime: index('idx_ai_wf_audit_operator_time').on(table.operatorId, table.createdAt),
  idxAiWfAuditActionTime: index('idx_ai_wf_audit_action_time').on(table.action, table.createdAt),
  idxAiWfAuditCreated: index('idx_ai_wf_audit_created').on(table.createdAt),
}));

/**
 * 提示词资产 ai_prompt_assets（C-F prompt）
 *
 * asset_key 唯一；改内容只生成新版本（ai_prompt_asset_versions 不可变），
 * current_version_id 指向当前生效版本；启停只改 status，不删版本。
 */
export const aiPromptAssets = mysqlTable('ai_prompt_assets', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  assetKey: varchar('asset_key', { length: 64 }).notNull(),
  assetName: varchar('asset_name', { length: 128 }).notNull(),
  description: varchar('description', { length: 500 }),
  /** ACTIVE / DISABLED */
  status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
  currentVersionId: bigint('current_version_id', { mode: 'number' }),
  currentVersionNo: int('current_version_no'),
  /** 当前版本的变量声明快照（JSON 数组） */
  variablesJson: text('variables_json'),
  createdBy: bigint('created_by', { mode: 'number' }).default(0).notNull(),
  updatedBy: bigint('updated_by', { mode: 'number' }).default(0).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
}, (table) => ({
  ukAiPromptAssetUuid: unique('uk_ai_prompt_asset_uuid').on(table.uuid),
  ukAiPromptAssetKey: unique('uk_ai_prompt_asset_key').on(table.assetKey),
  idxAiPromptAssetStatus: index('idx_ai_prompt_asset_status').on(table.status),
}));

/** 提示词资产版本 ai_prompt_asset_versions：同资产内 version_no 唯一，内容不可变 */
export const aiPromptAssetVersions = mysqlTable('ai_prompt_asset_versions', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  promptAssetId: bigint('prompt_asset_id', { mode: 'number' }).notNull(),
  versionNo: int('version_no').notNull(),
  content: mediumtext('content').notNull(),
  variablesJson: text('variables_json').notNull(),
  remark: varchar('remark', { length: 255 }),
  createdBy: bigint('created_by', { mode: 'number' }).default(0).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiPromptVerUuid: unique('uk_ai_prompt_ver_uuid').on(table.uuid),
  ukAiPromptVerAssetNo: unique('uk_ai_prompt_ver_asset_no').on(table.promptAssetId, table.versionNo),
  idxAiPromptVerAsset: index('idx_ai_prompt_ver_asset').on(table.promptAssetId),
}));

/**
 * 只读工具注册表 ai_tools
 * 接口注册制事实源：登记即可审计可见，「可被模型调用」由 ai_enabled 逐条放开
 */
export const aiTools = mysqlTable('ai_tools', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 模型唯一可见标识，如 quote.get */
  toolKey: varchar('tool_key', { length: 64 }).notNull(),
  toolName: varchar('tool_name', { length: 128 }).notNull(),
  /** QUOTE / PORTFOLIO / SECTOR / FUNDAMENTAL / STRATEGY / REVIEW */
  toolGroup: varchar('tool_group', { length: 32 }).notNull(),
  /** READ=只读工具（模型可自选）；WRITE=需确认的写接口（强制 approval 闸门） */
  riskLevel: varchar('risk_level', { length: 16 }).default('READ').notNull(),
  /** ACTIVE / DISABLED / RESERVED */
  status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
  /** 白名单开关，默认关 */
  aiEnabled: boolean('ai_enabled').default(false).notNull(),
  /** READ 恒为 true；WRITE 工具必须为 false */
  readOnly: boolean('read_only').default(true).notNull(),
  /** 登记即可审计可见 */
  auditVisible: boolean('audit_visible').default(true).notNull(),
  ownerModule: varchar('owner_module', { length: 64 }).notNull(),
  /** 只含 key/name/summary/inputSchema，不含 url/method */
  capabilityBrief: json('capability_brief'),
  inputSchema: json('input_schema'),
  /** 确认表单 UI 配置（FieldConfig 数组）；WRITE 工具必填，大模型只引用不发明字段 */
  formSchema: json('form_schema'),
  outputSummary: varchar('output_summary', { length: 500 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiToolUuid: unique('uk_ai_tool_uuid').on(table.uuid),
  ukAiToolKey: unique('uk_ai_tool_key').on(table.toolKey),
  idxAiToolGroupEnabled: index('idx_ai_tool_group_enabled').on(table.toolGroup, table.aiEnabled),
  idxAiToolStatus: index('idx_ai_tool_status').on(table.status),
}));

/**
 * 聊天写接口确认单 ai_chat_confirmations（聊天动态化：独立确认单，解耦工作流 runId）
 *
 * 写接口（ai_tools riskLevel=WRITE）必须先走本表确认：大模型只产出 toolKey + draft，
 * formSchema 由工具预声明，用户回填 payload 后确认，才由 chatWriteActionService 调写 handler 落库。
 */
export const aiChatConfirmations = mysqlTable('ai_chat_confirmations', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 写工具 key（对应 ai_tools.tool_key / writeCatalog.writeKey） */
  toolKey: varchar('tool_key', { length: 64 }).notNull(),
  /** 会话业务键（conversationUuid），用于按会话找回未决确认单 */
  bizKey: varchar('biz_key', { length: 64 }),
  /** 触发确认的聊天消息 uuid */
  messageUuid: varchar('message_uuid', { length: 36 }),
  /** 大模型意图解析的预填值 */
  draft: json('draft'),
  /** 确认表单 UI 配置快照（FieldConfig 数组，建单时从工具复制，避免工具改版后错乱） */
  formSchema: json('form_schema'),
  /** 用户最终回填结果 */
  payload: json('payload'),
  /** PENDING / APPROVED / REJECTED / EXPIRED */
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  expiresAt: datetime('expires_at').notNull(),
  decidedAt: datetime('decided_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukAiChatConfUuid: unique('uk_ai_chat_conf_uuid').on(table.uuid),
  idxAiChatConfUserStatus: index('idx_ai_chat_conf_user_status').on(table.userId, table.status, table.expiresAt),
  idxAiChatConfBiz: index('idx_ai_chat_conf_biz').on(table.bizKey),
  idxAiChatConfMessage: index('idx_ai_chat_conf_message').on(table.messageUuid),
}));

// ============================================================
// 交易前复习（内容 / 已读回执 / 内容版本）
// ============================================================

/**
 * 交易前复习内容表 pre_trade_review_items
 * 纯文本内容，按 LESSON（惨案教训）/ RULE（交易规则）分组展示
 */
export const preTradeReviewItems = mysqlTable('pre_trade_review_items', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** LESSON=惨案教训，RULE=交易规则 */
  category: mysqlEnum('category', ['LESSON', 'RULE']).default('RULE').notNull(),
  title: varchar('title', { length: 128 }).notNull(),
  /** 纯文本，保留换行 */
  content: text('content').notNull(),
  sortOrder: int('sort_order').default(0).notNull(),
  /** 适用范围，v1 固定 ALL；USER 为按账号维度预留 */
  scope: mysqlEnum('scope', ['ALL', 'USER']).default('ALL').notNull(),
  /** scope=USER 时生效，预留 */
  userId: bigint('user_id', { mode: 'number' }),
  enabled: boolean('enabled').default(true).notNull(),
  createdBy: bigint('created_by', { mode: 'number' }),
  updatedBy: bigint('updated_by', { mode: 'number' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: bigint('deleted_by', { mode: 'number' }),
}, (table) => ({
  ukPtrItemsUuid: unique('uk_ptr_items_uuid').on(table.uuid),
  idxPtrItemsList: index('idx_ptr_items_list').on(table.enabled, table.category, table.sortOrder, table.deletedAt),
  idxPtrItemsScope: index('idx_ptr_items_scope').on(table.scope, table.userId, table.enabled, table.deletedAt),
}));

/**
 * 交易前复习已读回执表 pre_trade_review_reads
 * 唯一键保证「同一用户 + 交易日 + 上午/下午 + 内容版本」只记一次
 */
export const preTradeReviewReads = mysqlTable('pre_trade_review_reads', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 交易日（北京时间 YYYY-MM-DD） */
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  session: mysqlEnum('session', ['AM', 'PM']).notNull(),
  contentVersion: int('content_version').notNull(),
  /** 由服务端按北京时间显式写入，不依赖 DB 时区 */
  readAt: datetime('read_at').notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukPtrReadsUserDateSessionVer: unique('uk_ptr_reads_user_date_session_ver')
    .on(table.userId, table.tradeDate, table.session, table.contentVersion),
  idxPtrReadsTradeDate: index('idx_ptr_reads_trade_date').on(table.tradeDate),
}));

/**
 * 交易前复习内容版本表 pre_trade_review_meta（单行，id=1）
 */
export const preTradeReviewMeta = mysqlTable('pre_trade_review_meta', {
  id: bigint('id', { mode: 'number' }).primaryKey(),
  contentVersion: int('content_version').default(1).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 行情数据源注册表 data_sources
 *
 * 唯一事实源：数据源管理页负责「增 / 删 / 启停 / 超时 / 重试」，
 * 工作流只负责「先调哪个源、失败后调哪个源」的顺序。
 * source_key 必须与服务端 adapters 的 sourceKey 一致，不能凭空发明新协议。
 */
export const dataSources = mysqlTable('data_sources', {
  uuid: varchar('uuid', { length: 36 }).notNull(),
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 与 adapters/sourceKey 一致，如 sina-hq */
  sourceKey: varchar('source_key', { length: 64 }).notNull(),
  /** 中文展示名 */
  sourceName: varchar('source_name', { length: 64 }).notNull(),
  /** QUOTE / KLINE / SECTOR */
  category: mysqlEnum('category', ['QUOTE', 'KLINE', 'SECTOR']).notNull(),
  /** L1 权威 / L2 实时 / L3 延迟 / L4 合成 */
  level: varchar('level', { length: 4 }).default('L2').notNull(),
  /** 展示用主机（不参与实际请求，防 SSRF） */
  host: varchar('host', { length: 128 }),
  /** 单源超时（毫秒） */
  timeoutMs: int('timeout_ms').default(8000).notNull(),
  /** 单源重试次数（0=不重试） */
  retryCount: int('retry_count').default(0).notNull(),
  /** 启停：停用后工作流节点返回 SOURCE_DISABLED，自动降级 */
  enabled: boolean('enabled').default(true).notNull(),
  description: varchar('description', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
}, (table) => ({
  ukDataSourceUuid: unique('uk_data_source_uuid').on(table.uuid),
  ukDataSourceKey: unique('uk_data_source_key').on(table.sourceKey),
  idxDataSourceCategory: index('idx_data_source_category').on(table.category, table.enabled, table.deletedAt),
}));

/**
 * 个人复盘买入计划 / 条件单 buy_plans
 *
 * 为什么独立于 weekly_plans：weekly_plans 是周计划/复盘计划载体（action 固定 WATCH），
 * 语义与生命周期都对不上「次日买入条件单」；混用会让计划完成度统计与条件单状态互相污染。
 *
 * P0 边界：只做记录 + 成交匹配，不做行情触发判定（quoteScheduler 无当日最高/最低价，
 * 也无行情时间戳）；因此 trigger_type 只保留 PRICE_BELOW / PRICE_ABOVE。
 */
export const buyPlans = mysqlTable('buy_plans', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  /** 所属用户ID（所有查询按此隔离） */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** STOCK / ETF / CB，决定 tick 与费用 */
  securityType: varchar('security_type', { length: 16 }).default('STOCK').notNull(),
  /** 创建该计划的复盘 review_records.id */
  reviewId: bigint('review_id', { mode: 'number' }),
  /** 计划创建日（复盘日 T） */
  planDate: date('plan_date', { mode: 'string' }).notNull(),
  /** 生效起始交易日（默认 nextTradingDay(plan_date)） */
  validFrom: date('valid_from', { mode: 'string' }).notNull(),
  /** 生效截止交易日（含） */
  validUntil: date('valid_until', { mode: 'string' }).notNull(),
  /** PRICE_BELOW=低于触发 / PRICE_ABOVE=高于触发 */
  triggerType: varchar('trigger_type', { length: 16 }).default('PRICE_BELOW').notNull(),
  triggerPrice: decimal('trigger_price', { precision: 10, scale: 3 }).notNull(),
  planQty: int('plan_qty').notNull(),
  planAmount: decimal('plan_amount', { precision: 14, scale: 2 }),
  /** PENDING / PARTIAL_FILLED / FILLED / CANCELLED */
  conditionStatus: varchar('condition_status', { length: 16 }).default('PENDING').notNull(),
  executedQty: int('executed_qty').default(0).notNull(),
  /** NO_FILL / PARTIAL / FULL / EXCEEDED / UNMATCHED */
  executionStatus: varchar('execution_status', { length: 16 }).default('NO_FILL').notNull(),
  note: varchar('note', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: bigint('deleted_by', { mode: 'number' }),
}, (table) => ({
  ukBpUuid: unique('uk_bp_uuid').on(table.uuid),
  idxBpUserStock: index('idx_bp_user_stock').on(table.userId, table.stockCode, table.planDate),
  idxBpUserStatus: index('idx_bp_user_status').on(table.userId, table.conditionStatus, table.validFrom),
}));

/**
 * 股票基数表 stock_baselines
 *
 * 为什么独立成表：基数是「用户 × 标的」的持续状态，不是某张买入计划的属性；
 * 允许「把某笔做T手动转为基数」，换计划不应丢基线。
 *
 * 基数只在三处变更：首次成交 / 计划首次成交 / 手动转基数。
 * 正T、倒T 不直接改基数，检测时按未完成做T的 (open_qty - close_qty) 动态折算，
 * 避免每次成交都改基数导致审计丢失与并发漂移。
 */
export const stockBaselines = mysqlTable('stock_baselines', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  securityType: varchar('security_type', { length: 16 }).default('STOCK').notNull(),
  /** 基数数量（首次成交数量或手动设定） */
  baselineQty: int('baseline_qty').notNull(),
  /** 基数余额（增量判定的基线） */
  baselineShareBalance: int('baseline_share_balance').notNull(),
  baselineTradeDate: date('baseline_trade_date', { mode: 'string' }).notNull(),
  /** FIRST_TRADE / CARRY / PLAN_FILL / MANUAL / T_RECORD */
  baselineSource: varchar('baseline_source', { length: 16 }).default('FIRST_TRADE').notNull(),
  /** SET=有效 / BROKEN=基数不再适用 */
  status: varchar('status', { length: 16 }).default('SET').notNull(),
  planId: bigint('plan_id', { mode: 'number' }),
  note: varchar('note', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukSbUuid: unique('uk_sb_uuid').on(table.uuid),
  ukSbUserStock: unique('uk_sb_user_stock').on(table.userId, table.stockCode),
}));

/**
 * 违纪记录表 discipline_violations
 *
 * 口径：违纪只提醒，不阻断复盘、不阻断快照上传。
 * severity=INFO（提示，如新增股票未建计划）/ WARN（违纪，存量净增仓无法被做T解释）。
 * 幂等：uk_dv_biz(user_id, trade_date, stock_code, violation_type)，
 * 重复检测只刷新 delta/操作内容，不回退用户已处理的状态。
 */
export const disciplineViolations = mysqlTable('discipline_violations', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** 违纪发生日（成交日） */
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  detectedAt: datetime('detected_at').notNull(),
  reviewId: bigint('review_id', { mode: 'number' }),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** UNRECORDED_BUY=新增股票无计划 / UNRECORDED_T=存量净增仓未登记 */
  violationType: varchar('violation_type', { length: 24 }).notNull(),
  /** INFO=提示 / WARN=违纪 */
  severity: varchar('severity', { length: 8 }).default('INFO').notNull(),
  operationType: varchar('operation_type', { length: 16 }).default('BUY').notNull(),
  operationTime: varchar('operation_time', { length: 8 }),
  operationDetail: varchar('operation_detail', { length: 255 }).notNull(),
  deltaQty: int('delta_qty'),
  deltaAmount: decimal('delta_amount', { precision: 14, scale: 2 }),
  baselineId: bigint('baseline_id', { mode: 'number' }),
  importBatchId: varchar('import_batch_id', { length: 20 }).default('').notNull(),
  operationRecordIds: json('operation_record_ids'),
  occurrenceNo: int('occurrence_no').default(1).notNull(),
  /** PENDING / ACKNOWLEDGED / DISMISSED / WAIVED */
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  /** P1 预留：ADD_POSITION / T_RECORD / OTHER */
  classification: varchar('classification', { length: 16 }),
  resolvedTRecordId: bigint('resolved_t_record_id', { mode: 'number' }),
  note: varchar('note', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
}, (table) => ({
  ukDvUuid: unique('uk_dv_uuid').on(table.uuid),
  ukDvBiz: unique('uk_dv_biz').on(table.userId, table.tradeDate, table.stockCode, table.violationType),
  idxDvUserDate: index('idx_dv_user_date').on(table.userId, table.tradeDate, table.status),
  idxDvStatus: index('idx_dv_status').on(table.userId, table.status, table.detectedAt),
}));

/**
 * 股感训练会话 training_session
 *
 * 为什么整段日K快照进 bars_json：训练要求「未来行情不提前下发 + 历史可回放」。
 * 外部行情源会修正复权因子/补数据，若每次推进都重新拉，同一会话的既往结果会变。
 * 建会话时一次性快照（≤500 根，含起始日前 8 根算 MA8），之后只读本地，回放确定性。
 * bars_json 只在会话详情接口内部使用，列表接口不返回。
 */
export const trainingSession = mysqlTable('training_session', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  /** 区间第一个交易日 */
  startDate: date('start_date', { mode: 'string' }).notNull(),
  /** 区间最后一个交易日（含） */
  endDate: date('end_date', { mode: 'string' }).notNull(),
  /** 当前已揭晓到的交易日；接口只返回 ≤ cursorDate 的K线 */
  cursorDate: date('cursor_date', { mode: 'string' }).notNull(),
  initialCash: decimal('initial_cash', { precision: 14, scale: 2 }).notNull(),
  /** 最大亏损阈值（%） */
  lossLimit: decimal('loss_limit', { precision: 5, scale: 2 }).default('30.00').notNull(),
  cash: decimal('cash', { precision: 14, scale: 2 }).notNull(),
  position: int('position').default(0).notNull(),
  availablePosition: int('available_position').default(0).notNull(),
  /** 被卖出类条件单预留的股数 */
  reservedPosition: int('reserved_position').default(0).notNull(),
  /** 加权平均成本（含买入费用） */
  avgCost: decimal('avg_cost', { precision: 12, scale: 3 }).default('0.000').notNull(),
  peakEquity: decimal('peak_equity', { precision: 14, scale: 2 }).notNull(),
  maxDrawdown: decimal('max_drawdown', { precision: 6, scale: 2 }).default('0.00').notNull(),
  realizedPnl: decimal('realized_pnl', { precision: 14, scale: 2 }).default('0.00').notNull(),
  /** RUNNING / ENDED */
  status: varchar('status', { length: 16 }).default('RUNNING').notNull(),
  endReason: varchar('end_reason', { length: 128 }),
  barsJson: longtext('bars_json').notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukTsUuid: unique('uk_ts_uuid').on(table.uuid),
  idxTsUserStatus: index('idx_ts_user_status').on(table.userId, table.status, table.createdAt),
}));

/**
 * 股感训练条件单 training_order
 *
 * 为什么不用单一 trigger_price：四种模式（网格/止盈止损/下跌买入/上涨卖出）
 * 的参数差异太大，网格要存边界与格距，其他模式要存各自的目标价/涨跌幅口径。
 * 统一存 trigger_params/action_params，模式专属字段再冗余成列便于排查。
 * 创建当天不检测，从下一交易日起按 created_seq 逐笔检测。
 */
export const trainingOrder = mysqlTable('training_order', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  sessionId: bigint('session_id', { mode: 'number' }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  /** grid / tp_sl / pullback_sell / dip_buy / rise_sell */
  mode: varchar('mode', { length: 16 }).notNull(),
  /** buy / sell / both */
  side: varchar('side', { length: 8 }).default('buy').notNull(),
  /** fixed / all */
  qtyMode: varchar('qty_mode', { length: 8 }).default('fixed').notNull(),
  qty: int('qty').default(0).notNull(),
  triggerParams: json('trigger_params'),
  actionParams: json('action_params'),
  fillPriceRule: varchar('fill_price_rule', { length: 64 }),
  /** once / repeat */
  repeatPolicy: varchar('repeat_policy', { length: 8 }).default('once').notNull(),
  maxFills: int('max_fills').default(1).notNull(),
  dailyFillLimit: int('daily_fill_limit').default(1).notNull(),
  /** skip / buy_first / sell_first（日线无法判断同日高低点先后） */
  sameBarPolicy: varchar('same_bar_policy', { length: 16 }).default('skip').notNull(),
  reservedQty: int('reserved_qty').default(0).notNull(),
  /** 有效期（交易日），0 = 训练结束前有效 */
  validDays: int('valid_days').default(0).notNull(),
  remainingDays: int('remaining_days').default(0).notNull(),
  /** pending/working/filled/completed/expired/rejected/cancelled/terminated */
  status: varchar('status', { length: 16 }).default('pending').notNull(),
  statusReason: varchar('status_reason', { length: 255 }),
  fills: int('fills').default(0).notNull(),
  lastFillDate: date('last_fill_date', { mode: 'string' }),
  /** 重复单成交后需价格反向越过触发线才重新武装，避免连续无脑成交 */
  armed: boolean('armed').default(true).notNull(),
  /** 网格买入是否因可用资金不足暂停（仅网格；暂停后卖出仍正常执行） */
  buyPaused: boolean('buy_paused').default(false).notNull(),
  /** 最近一次暂停买入的时间节点（触发交易日） */
  buyPausedAt: datetime('buy_paused_at'),
  /** 暂停买入原因（可用资金不足的金额口径） */
  buyPausedReason: varchar('buy_paused_reason', { length: 255 }),
  /** 最近一次手动恢复买入的时间 */
  buyResumedAt: datetime('buy_resumed_at'),
  anchorPrice: decimal('anchor_price', { precision: 12, scale: 3 }),
  tpPrice: decimal('tp_price', { precision: 12, scale: 3 }),
  slPrice: decimal('sl_price', { precision: 12, scale: 3 }),
  targetPrice: decimal('target_price', { precision: 12, scale: 3 }),
  createdDate: date('created_date', { mode: 'string' }).notNull(),
  createdSeq: int('created_seq').default(0).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukToUuid: unique('uk_to_uuid').on(table.uuid),
  idxToSessionStatus: index('idx_to_session_status').on(table.sessionId, table.status),
}));

/**
 * 股感训练条件单成交明细 training_fill
 *
 * 为什么每笔成交单独一条：网格单会分多格成交，订单上的 fills 只有次数，
 * 复盘要看「第几格、什么价、触发原因」，故按 leg_no 落明细。
 */
export const trainingFill = mysqlTable('training_fill', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  sessionId: bigint('session_id', { mode: 'number' }).notNull(),
  orderId: bigint('order_id', { mode: 'number' }).notNull(),
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  legNo: int('leg_no').default(1).notNull(),
  side: varchar('side', { length: 8 }).notNull(),
  price: decimal('price', { precision: 12, scale: 3 }).notNull(),
  qty: int('qty').notNull(),
  fee: decimal('fee', { precision: 12, scale: 2 }).default('0.00').notNull(),
  statusReason: varchar('status_reason', { length: 255 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukTfUuid: unique('uk_tf_uuid').on(table.uuid),
  idxTfSessionDate: index('idx_tf_session_date').on(table.sessionId, table.tradeDate),
}));

/**
 * 股感训练成交记录 training_trade
 *
 * 唯一成交事实源：手动单与条件单都写这里，胜率/已实现盈亏/成交笔数只认本表。
 */
export const trainingTrade = mysqlTable('training_trade', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  sessionId: bigint('session_id', { mode: 'number' }).notNull(),
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  side: varchar('side', { length: 8 }).notNull(),
  price: decimal('price', { precision: 12, scale: 3 }).notNull(),
  qty: int('qty').notNull(),
  fee: decimal('fee', { precision: 12, scale: 2 }).default('0.00').notNull(),
  /** 卖出按加权平均成本结转 */
  realizedPnl: decimal('realized_pnl', { precision: 14, scale: 2 }).default('0.00').notNull(),
  source: varchar('source', { length: 32 }).notNull(),
  orderId: bigint('order_id', { mode: 'number' }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukTtUuid: unique('uk_tt_uuid').on(table.uuid),
  idxTtSessionDate: index('idx_tt_session_date').on(table.sessionId, table.tradeDate),
}));

/**
 * 股感训练每日账户快照 training_snapshot
 *
 * 为什么按日一行：最大回撤必须按「每日收盘总资产」相对历史峰值计算，
 * 只存最终值无法回放出回撤曲线，也无法做复盘对照。
 */
export const trainingSnapshot = mysqlTable('training_snapshot', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  sessionId: bigint('session_id', { mode: 'number' }).notNull(),
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  cash: decimal('cash', { precision: 14, scale: 2 }).notNull(),
  position: int('position').default(0).notNull(),
  availablePosition: int('available_position').default(0).notNull(),
  reservedPosition: int('reserved_position').default(0).notNull(),
  marketValue: decimal('market_value', { precision: 14, scale: 2 }).default('0.00').notNull(),
  equity: decimal('equity', { precision: 14, scale: 2 }).notNull(),
  drawdown: decimal('drawdown', { precision: 6, scale: 2 }).default('0.00').notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukTsnapUuid: unique('uk_tsnap_uuid').on(table.uuid),
  ukTsnapSessionDate: unique('uk_tsnap_session_date').on(table.sessionId, table.tradeDate),
}));

/**
 * 股票日K本地缓存 stock_daily_bars
 *
 * 为什么落库：行情工作流原本每次请求都打外部源（腾讯/新浪），只有进程内 60s 缓存，
 * 重启即失效、多实例不共享、历史也无法离线复现。这里按 (code, adjust, trade_date)
 * 幂等存最近一次取到的日K，工作流首节点先查本表，未命中或数据不够新才走外部源。
 * 只缓存最近一次请求窗口（≤500 根），更久历史不在本轮范围。
 */
export const stockDailyBars = mysqlTable('stock_daily_bars', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 复权口径（当前仅 qfq） */
  adjustType: varchar('adjust_type', { length: 8 }).default('qfq').notNull(),
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  open: decimal('open', { precision: 12, scale: 3 }).notNull(),
  high: decimal('high', { precision: 12, scale: 3 }).notNull(),
  low: decimal('low', { precision: 12, scale: 3 }).notNull(),
  close: decimal('close', { precision: 12, scale: 3 }).notNull(),
  /** 成交量（手，与腾讯源口径一致） */
  volume: bigint('volume', { mode: 'number' }).default(0).notNull(),
  amount: decimal('amount', { precision: 20, scale: 2 }),
  /** 最近一次写入的 data_sources.source_key */
  source: varchar('source', { length: 32 }).default('').notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukSdbCodeAdjustDate: unique('uk_sdb_code_adjust_date').on(table.stockCode, table.adjustType, table.tradeDate),
  idxSdbDate: index('idx_sdb_date').on(table.tradeDate),
}));

/**
 * 分钟K线 stock_minute_bars（股感训练分时回放）
 *
 * 为什么落库：分时可回放的历史日期会被同一会话反复打开、也会被多个用户/会话复用；
 * 免费源（新浪/东财）有窗口限制且不适合被当行情代理高频调用，落库后可按需离线回放。
 * 唯一键保证重复抓取幂等；synthetic=1 表示该日无真实分钟数据、由日K插值生成（前端必须标注"示意"）。
 */
export const stockMinuteBars = mysqlTable('stock_minute_bars', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 粒度：5m（当前唯一落地）/ 1m（预留） */
  granularity: varchar('granularity', { length: 8 }).default('5m').notNull(),
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  /** 区间结束时刻 HH:mm（5 分钟K的 09:35 覆盖 09:30–09:35） */
  minuteTime: varchar('minute_time', { length: 5 }).notNull(),
  open: decimal('open', { precision: 12, scale: 3 }).notNull(),
  high: decimal('high', { precision: 12, scale: 3 }).notNull(),
  low: decimal('low', { precision: 12, scale: 3 }).notNull(),
  close: decimal('close', { precision: 12, scale: 3 }).notNull(),
  /** 成交量（手，与日K口径一致） */
  volume: bigint('volume', { mode: 'number' }).default(0).notNull(),
  amount: decimal('amount', { precision: 20, scale: 2 }),
  /** 命中源：sina-5m / eastmoney-5m / synthetic */
  source: varchar('source', { length: 32 }).default('').notNull(),
  /** 1=日K插值示意，0=真实分钟数据 */
  synthetic: int('synthetic', { unsigned: true }).default(0).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukSmbCodeGranDateTime: unique('uk_smb_code_gran_date_time').on(
    table.stockCode,
    table.granularity,
    table.tradeDate,
    table.minuteTime,
  ),
  idxSmbDate: index('idx_smb_date').on(table.tradeDate),
}));

/**
 * 系统告警记录 sys_alert_logs
 *
 * 为什么落库：行情工作流触发配额上限时，仅有一条 logger.warn 容易被淹没；
 * 这里按「告警类型 + 工作流 + 错误码 + 10 分钟时间桶」去重落一行，
 * 供执行监控页展示与运维排查，避免行情高频轮询把告警表刷爆。
 */
export const sysAlertLogs = mysqlTable('sys_alert_logs', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  /** 告警类型，如 WORKFLOW_QUOTA_EXCEEDED */
  alertType: varchar('alert_type', { length: 48 }).notNull(),
  /** INFO / WARNING / CRITICAL */
  level: varchar('level', { length: 16 }).default('WARNING').notNull(),
  /** 来源模块 */
  source: varchar('source', { length: 64 }).default('').notNull(),
  /** 关联工作流 key */
  workflowKey: varchar('workflow_key', { length: 64 }),
  /** 关联执行记录 id */
  runId: bigint('run_id', { mode: 'number' }),
  /** 细分错误码 */
  errorCode: varchar('error_code', { length: 64 }),
  message: varchar('message', { length: 500 }).notNull(),
  /** 去重键（类型 + 工作流 + 错误码 + 时间桶） */
  dedupeKey: varchar('dedupe_key', { length: 128 }).notNull(),
  occurredAt: datetime('occurred_at').notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukSalDedupe: unique('uk_sal_dedupe').on(table.dedupeKey),
  idxSalOccurred: index('idx_sal_occurred').on(table.occurredAt),
  idxSalType: index('idx_sal_type').on(table.alertType),
}));


/**
 * 战法信号状态表 stock_strategy_runs（迁移 249）
 *
 * 个人复盘个股页「三号战法 v9」卡片的数据源。信号引擎（services/strategyV9.engine.ts）
 * 是纯函数，每天按 K 线日期推进一次；回测里放在内存的趋势 / 基准价 / 锁定基数 / 盈利峰值
 * 等状态在这里跨日落库，第二天取最新一行接着算。
 * 按（用户 + 股票 + 战法 + 信号日）唯一，同一天重复运行覆盖为最新结果。
 */
export const stockStrategyRuns = mysqlTable('stock_strategy_runs', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  /** 所属用户 */
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull().default(''),
  /** 战法 id，如 GRID_TREND_V9 */
  strategy: varchar('strategy', { length: 32 }).notNull(),
  /** 战法版本号（升 v10 后可区分历史状态） */
  version: int('version').notNull(),
  /** 信号日（所用 K 线最后一根的日期） */
  tradeDate: date('trade_date', { mode: 'string' }).notNull(),
  /** 本次计算所用 K 线的截止日期 */
  klineDate: date('kline_date', { mode: 'string' }),
  /** 当日实际持仓数量 */
  position: int('position').notNull().default(0),
  /** 当日信号 BUY/SELL/HOLD */
  action: varchar('action', { length: 8 }).notNull().default('HOLD'),
  /** 信号触发价 */
  triggerPrice: decimal('trigger_price', { precision: 12, scale: 3 }),
  /** 信号对应数量（股） */
  qty: int('qty').notNull().default(0),
  /** 信号说明 */
  reason: varchar('reason', { length: 255 }).notNull().default(''),
  /** 1=本行是启用日初始化状态 */
  initialized: boolean('initialized').notNull().default(false),
  /** 1=本次计算做了复权因子校正 */
  adjusted: boolean('adjusted').notNull().default(false),
  /** 可继续推进的策略状态 */
  stateJson: json('state_json'),
  /** 当日全部中间值（趋势/偏离度/三指标/浮盈等） */
  metaJson: json('meta_json'),
  /** 下一买/卖挂单价与数量等展示值 */
  planJson: json('plan_json'),
  /** 本次使用的参数（含用户覆盖项） */
  paramsJson: json('params_json'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
}, (table) => ({
  ukSsrUserStockStrategyDate: unique('uk_ssr_user_stock_strategy_date').on(table.userId, table.stockCode, table.strategy, table.tradeDate),
  idxSsrUserStrategyDate: index('idx_ssr_user_strategy_date').on(table.userId, table.strategy, table.tradeDate),
}));

/**
 * 战法测试模版 strategy_test_templates
 *
 * 为什么单独建表：战法管理页需要为同一战法保存多套「股票 + 区间 + 金额 + 规则」，
 * 并保留最近一次测试结果；放在 strategies 表里只能存一套，也不利于按用户/战法查询。
 * rule_type 为空表示内置战法默认 direction_follow；自建战法必须指定指标规则或条件单规则。
 */
export const strategyTestTemplates = mysqlTable('strategy_test_templates', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull().unique(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  strategyId: bigint('strategy_id', { mode: 'number' }).notNull(),
  name: varchar('name', { length: 64 }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull().default(''),
  startDate: date('start_date', { mode: 'string' }).notNull(),
  endDate: date('end_date', { mode: 'string' }).notNull(),
  initialCash: decimal('initial_cash', { precision: 14, scale: 2 }).notNull(),
  orderAmount: decimal('order_amount', { precision: 14, scale: 2 }).notNull(),
  /** 空 = 内置战法 direction_follow；指标规则或条件单规则 */
  ruleType: varchar('rule_type', { length: 32 }),
  /** 规则参数 */
  ruleParams: json('rule_params'),
  /** 1 = 该战法默认模版 */
  isDefault: boolean('is_default').default(false).notNull(),
  /** 最近一次测试结果（指标 + 成交 + 权益曲线） */
  lastResultJson: json('last_result_json'),
  lastRunAt: datetime('last_run_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
}, (table) => ({
  ukSttUuid: unique('uk_stt_uuid').on(table.uuid),
  idxSttUserStrategy: index('idx_stt_user_strategy').on(table.userId, table.strategyId, table.updatedAt),
  idxSttUserDefault: index('idx_stt_user_default').on(table.userId, table.strategyId, table.isDefault),
}));

/**
 * 大模型调用日志 llm_call_logs（迁移 255）
 *
 * 为什么单独建表：要求「所有调用大模型的地方都留存日志」，
 * 而 ai_mode_runs / ai_workflow_runs / chat_messages 都是按「业务运行」落库，
 * 覆盖不到短信解析、截图视觉识别、RAG Embedding、模型连通性测试等链路；
 * 这里按「每一次真实 HTTP 模型调用」记一行，成功/失败/取消都记。
 *
 * 保留 7 天：由 jobs/tasks/llmCallLogCleanup.task.ts 分批删除超期行。
 * 大字段约束：request_json / response_json 落库前统一脱敏（Key/图片 base64）并截断。
 */
export const llmCallLogs = mysqlTable('llm_call_logs', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  uuid: varchar('uuid', { length: 36 }).notNull(),
  /** 调用发起用户；工作流内部/定时任务拿不到时为空 */
  userId: bigint('user_id', { mode: 'number' }),
  /** 场景：AI_MODE / AI_PARSER / MODEL_TEST / CHAT / CHAT_ORCH / VISION / RAG_EMBED */
  scene: varchar('scene', { length: 64 }).notNull(),
  /** CHAT / EMBEDDING */
  requestType: varchar('request_type', { length: 16 }).notNull().default('CHAT'),
  model: varchar('model', { length: 128 }).notNull().default(''),
  apiUrl: varchar('api_url', { length: 512 }).notNull().default(''),
  /** SUCCESS / FAILED / CANCELLED */
  status: varchar('status', { length: 16 }).notNull(),
  httpStatus: int('http_status'),
  durationMs: int('duration_ms'),
  promptTokens: int('prompt_tokens'),
  completionTokens: int('completion_tokens'),
  totalTokens: int('total_tokens'),
  /** 请求体（脱敏 + 截断） */
  requestJson: mediumtext('request_json'),
  /** 响应内容（脱敏 + 截断） */
  responseJson: mediumtext('response_json'),
  errorMessage: varchar('error_message', { length: 1024 }),
  createdAt: datetime('created_at').default(new Date()).notNull(),
}, (table) => ({
  ukLlmCallLogUuid: unique('uk_llm_call_logs_uuid').on(table.uuid),
  idxLlmCallLogCreated: index('idx_llm_call_logs_created_at').on(table.createdAt),
  idxLlmCallLogSceneCreated: index('idx_llm_call_logs_scene_created').on(table.scene, table.createdAt),
  idxLlmCallLogUserCreated: index('idx_llm_call_logs_user_created').on(table.userId, table.createdAt),
}));
