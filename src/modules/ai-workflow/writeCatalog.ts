/**
 * 写节点静态契约目录（M2）
 *
 * 这个文件刻意**不 import 数据库**：定义期校验（definition.ts）和离线单测都要读它，
 * 不能因为引一张注册表就把 DB 连接链拉进来。
 *
 * 「能写什么」只在这里声明一次，handler 实现反过来从这里取，避免声明与实现漂移。
 */

export interface WriteNodeSpec {
  /** 稳定业务键，同时作为 node.handlerKey */
  writeKey: string;
  /** 唯一目标表（写死，不接受运行期传入） */
  targetTable: string;
  operation: 'INSERT' | 'UPSERT' | 'DELETE';
  /** 允许写入的列（白名单） */
  allowedFields: readonly string[];
  /** 行级幂等键字段 */
  keyFields: readonly string[];
  /** 单次执行最多写多少行 */
  maxRowsPerRun: number;
  /** node.config 允许出现的顶层键 */
  configKeys: readonly string[];
}

export const STOCK_POOL_WRITE_SPEC: WriteNodeSpec = {
  writeKey: 'write.stockpool.upsertFromHotspot',
  targetTable: 'stock_pool',
  operation: 'UPSERT',
  allowedFields: ['stockCode', 'stockName', 'securityType', 'stockSource', 'note', 'industry'],
  keyFields: ['stockCode'],
  maxRowsPerRun: 50,
  configKeys: ['items', 'note', 'batchKey'],
};

/** 做T 聊天登记写节点：只写 intraday_t_records，数据来自用户确认后的草稿 */
export const DOT_CHAT_WRITE_SPEC: WriteNodeSpec = {
  writeKey: 'write.dot.createRecords',
  targetTable: 'intraday_t_records',
  operation: 'INSERT',
  allowedFields: [
    'direction', 'stockCode', 'stockName', 'openPrice', 'openQty', 'openTime',
    'targetMode', 'targetRate', 'source', 'note',
    'triggerMode', 'triggerParams',
    'triggerMonitorPrice', 'triggerPct', 'triggerTargetPrice', 'trainingOrderId',
  ],
  keyFields: ['idempotencyKey'],
  maxRowsPerRun: 10,
  configKeys: [],
};

/** 聊天渠道商管理：新增渠道商（channels） */
export const CHANNEL_CREATE_WRITE_SPEC: WriteNodeSpec = {
  writeKey: 'write.channel.create',
  targetTable: 'channels',
  operation: 'INSERT',
  allowedFields: ['name', 'remark', 'enabled'],
  keyFields: ['name'],
  maxRowsPerRun: 1,
  configKeys: ['params'],
};

/** 聊天渠道商管理：软删渠道商（channels，连带其下股票由 service 处理） */
export const CHANNEL_DELETE_WRITE_SPEC: WriteNodeSpec = {
  writeKey: 'write.channel.delete',
  targetTable: 'channels',
  operation: 'DELETE',
  allowedFields: ['channelId'],
  keyFields: ['channelId'],
  maxRowsPerRun: 1,
  configKeys: ['params'],
};

/** 聊天渠道商管理：给渠道商新增推荐股票（channel_stocks） */
export const CHANNEL_STOCK_ADD_WRITE_SPEC: WriteNodeSpec = {
  writeKey: 'write.channel.stock.add',
  targetTable: 'channel_stocks',
  operation: 'INSERT',
  allowedFields: ['channelId', 'stockCode', 'stockName', 'buyRange', 'stopLossRange', 'position', 'note'],
  keyFields: ['channelId', 'stockCode'],
  maxRowsPerRun: 1,
  configKeys: ['params'],
};

/** 聊天渠道商管理：软删渠道商下的股票（channel_stocks） */
export const CHANNEL_STOCK_DELETE_WRITE_SPEC: WriteNodeSpec = {
  writeKey: 'write.channel.stock.delete',
  targetTable: 'channel_stocks',
  operation: 'DELETE',
  allowedFields: ['channelId', 'stockId', 'stockCode'],
  keyFields: ['stockId'],
  maxRowsPerRun: 1,
  configKeys: ['params'],
};

/** 聊天创建关注事件：只写 investment_events，数据来自用户确认后的草稿 */
export const INVESTMENT_EVENT_CREATE_WRITE_SPEC: WriteNodeSpec = {
  writeKey: 'write.investmentEvent.create',
  targetTable: 'investment_events',
  operation: 'INSERT',
  allowedFields: [
    'title', 'content', 'occurredAt', 'level', 'status', 'followExpireAt', 'note', 'stockCodes',
  ],
  keyFields: ['title', 'occurredAt'],
  maxRowsPerRun: 1,
  configKeys: ['params'],
};

/** 事件 AI 分析 v2 版本化落库：写 analysis_versions 并同步事件当前指针/板块/关联股票 */
export const INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC: WriteNodeSpec = {
  writeKey: 'write.investmentEvent.analysis',
  targetTable: 'investment_event_analysis_versions',
  operation: 'INSERT',
  allowedFields: [
    'eventId', 'revisionId', 'triggerType', 'schemaVersion', 'summary', 'factStatus',
    'impactDirection', 'impactStrength', 'impactStartDate', 'impactEndDate', 'longTerm',
    'partial', 'preserveManualPeriod', 'workflowRunId', 'aiModeId', 'aiModelId', 'result',
  ],
  keyFields: ['eventId', 'revisionId', 'triggerType', 'workflowRunId'],
  maxRowsPerRun: 1,
  configKeys: [],
};

/** 写节点静态契约表（编译期固定；数据库/配置无法新增条目） */
export const WRITE_NODE_SPECS: Record<string, WriteNodeSpec> = {
  [STOCK_POOL_WRITE_SPEC.writeKey]: STOCK_POOL_WRITE_SPEC,
  [DOT_CHAT_WRITE_SPEC.writeKey]: DOT_CHAT_WRITE_SPEC,
  [CHANNEL_CREATE_WRITE_SPEC.writeKey]: CHANNEL_CREATE_WRITE_SPEC,
  [CHANNEL_DELETE_WRITE_SPEC.writeKey]: CHANNEL_DELETE_WRITE_SPEC,
  [CHANNEL_STOCK_ADD_WRITE_SPEC.writeKey]: CHANNEL_STOCK_ADD_WRITE_SPEC,
  [CHANNEL_STOCK_DELETE_WRITE_SPEC.writeKey]: CHANNEL_STOCK_DELETE_WRITE_SPEC,
  [INVESTMENT_EVENT_CREATE_WRITE_SPEC.writeKey]: INVESTMENT_EVENT_CREATE_WRITE_SPEC,
  [INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC.writeKey]: INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC,
};

/** 按 writeKey 取静态契约 */
export function getWriteSpec(writeKey: string): WriteNodeSpec | undefined {
  return WRITE_NODE_SPECS[String(writeKey ?? '').trim()];
}

/** 写节点 handler 的 config 键白名单（定义期校验用，DB-free） */
export const WRITE_HANDLER_CONFIG_KEYS: Record<string, readonly string[]> = Object.fromEntries(
  Object.values(WRITE_NODE_SPECS).map((spec) => [spec.writeKey, spec.configKeys]),
);
