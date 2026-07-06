import { mysqlTable, bigint, varchar, text, datetime, decimal, int, boolean, mysqlEnum, date, json } from 'drizzle-orm/mysql-core';

// ============================================================
// Drizzle ORM Schema 定义 — 8张表
// ============================================================

/**
 * 短信原始记录表 sms_records
 */
export const smsRecords = mysqlTable('sms_records', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  deviceId: varchar('device_id', { length: 64 }).notNull(),
  senderPhone: varchar('sender_phone', { length: 20 }).notNull(),
  smsContent: text('sms_content').notNull(),
  smsTime: datetime('sms_time').notNull(),
  smsType: mysqlEnum('sms_type', ['TRADE_CONFIRM', 'MEMBER_SIGNAL', 'UNKNOWN']).default('UNKNOWN').notNull(),
  contentHash: varchar('content_hash', { length: 64 }).notNull().unique(),
  uploadStatus: mysqlEnum('upload_status', ['PENDING', 'UPLOADED', 'FAILED']).default('PENDING').notNull(),
  parseStatus: mysqlEnum('parse_status', ['PENDING', 'PARSED', 'FAILED', 'MANUAL']).default('PENDING').notNull(),
  uploadedAt: datetime('uploaded_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 交易记录表 trades
 */
export const trades = mysqlTable('trades', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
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
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 股票代码 */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 股票名称 */
  stockName: varchar('stock_name', { length: 32 }).notNull(),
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
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 止损配置表 stop_loss_configs
 * 存储每只持仓股票的止损线配置（固定价格/比例/追踪止损）
 */
export const stopLossConfigs = mysqlTable('stop_loss_configs', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 股票代码（唯一，每只股票一个配置） */
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  /** 固定止损价格 */
  stopLossPrice: decimal('stop_loss_price', { precision: 10, scale: 3 }),
  /** 止损比例（百分比，如-5表示-5%） */
  stopLossRatio: decimal('stop_loss_ratio', { precision: 5, scale: 2 }),
  /** 追踪止损比例（从最高点回落百分比） */
  trailingStopRatio: decimal('trailing_stop_ratio', { precision: 5, scale: 2 }),
  /** 是否启用 */
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
});

/**
 * 会员信号表 signals
 */
export const signals = mysqlTable('signals', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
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
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  username: varchar('username', { length: 64 }).notNull().unique(),
  passwordHash: varchar('password_hash', { length: 256 }).notNull(),
  displayName: varchar('display_name', { length: 64 }).notNull(),
  role: mysqlEnum('role', ['ADMIN', 'USER']).default('USER').notNull(),
  lastLoginAt: datetime('last_login_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
});

/**
 * 周计划表 weekly_plans (v1.1)
 */
export const weeklyPlans = mysqlTable('weekly_plans', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  action: mysqlEnum('action', ['BUY', 'SELL', 'WATCH']).notNull(),
  targetPrice: decimal('target_price', { precision: 10, scale: 3 }),
  weekYear: int('week_year').notNull(),
  weekNumber: int('week_number').notNull(),
  weekStartDate: date('week_start_date').notNull(),
  weekEndDate: date('week_end_date').notNull(),
  note: text('note'),
  status: mysqlEnum('status', ['PENDING', 'EXECUTED', 'CANCELLED', 'SKIPPED', 'REVIEWED']).default('PENDING').notNull(),
  source: varchar('source', { length: 32 }).default('MANUAL').notNull(),
  executedTradeId: bigint('executed_trade_id', { mode: 'number' }),
  executedAt: datetime('executed_at'),
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
});

/**
 * 关注列表表 watchlist (v1.1)
 */
export const watchlist = mysqlTable('watchlist', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  stockCode: varchar('stock_code', { length: 10 }).notNull(),
  stockName: varchar('stock_name', { length: 32 }).notNull(),
  source: mysqlEnum('source', ['SIGNAL', 'MANUAL']).default('MANUAL').notNull(),
  sourceChannel: varchar('source_channel', { length: 64 }),
  sourceSignalId: bigint('source_signal_id', { mode: 'number' }),
  note: text('note'),
  status: mysqlEnum('status', ['WATCHING', 'HOLDING', 'PAST_HOLDING']).default('WATCHING').notNull(),
  promotedTradeId: bigint('promoted_trade_id', { mode: 'number' }),
  promotedAt: datetime('promoted_at'),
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
 * 系统配置表 sys_configs
 * 存储系统运行参数（如同步频率、通知开关等）
 */
export const sysConfigs = mysqlTable('sys_configs', {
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
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  /** 行类型: CATALOG=字典类目, ITEM=字典值 */
  dictRowType: mysqlEnum('dict_row_type', ['CATALOG', 'ITEM']).default('ITEM').notNull(),
  /** 字典类型（已弃用，统一使用 dictKey） */
  dictType: varchar('dict_type', { length: 32 }),
  /** 字典展示名称（如行业分类） */
  dictName: varchar('dict_name', { length: 64 }),
  /** 字典引用 key（其他下拉框配置时引用） */
  dictKey: varchar('dict_key', { length: 64 }),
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
