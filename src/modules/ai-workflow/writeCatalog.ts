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
  operation: 'INSERT' | 'UPSERT';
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

/** 写节点静态契约表（编译期固定；数据库/配置无法新增条目） */
export const WRITE_NODE_SPECS: Record<string, WriteNodeSpec> = {
  [STOCK_POOL_WRITE_SPEC.writeKey]: STOCK_POOL_WRITE_SPEC,
};

/** 按 writeKey 取静态契约 */
export function getWriteSpec(writeKey: string): WriteNodeSpec | undefined {
  return WRITE_NODE_SPECS[String(writeKey ?? '').trim()];
}

/** 写节点 handler 的 config 键白名单（定义期校验用，DB-free） */
export const WRITE_HANDLER_CONFIG_KEYS: Record<string, readonly string[]> = Object.fromEntries(
  Object.values(WRITE_NODE_SPECS).map((spec) => [spec.writeKey, spec.configKeys]),
);
