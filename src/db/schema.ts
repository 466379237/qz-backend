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
  createdAt: datetime('created_at').default(new Date()).notNull(),
  updatedAt: datetime('updated_at').default(new Date()).notNull(),
  deletedAt: datetime('deleted_at'),
  deletedBy: varchar('deleted_by', { length: 50 }),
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
