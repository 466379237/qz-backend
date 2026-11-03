/**
 * 日内做T P0 迁移单跑脚本（只执行 156~160，绝不重跑全量 db:migrate）
 *
 * 为什么单独提供：项目历史上出现过全量 `db:migrate` 在早期迁移处受阻、
 * 后续迁移被静默跳过导致接口 `Failed query` 的事故；本次只针对做T 相关迁移单独、幂等地执行，
 * 并在结束时用 information_schema 校验「表 / 列 / 索引 / 配置」是否真的落地。
 *
 * 幂等说明：160 的 ADD COLUMN / ADD INDEX 在 MySQL 上不支持 IF NOT EXISTS，
 * 重复执行会返回 1060（列已存在）/ 1061（索引已存在），这里识别后跳过（其余语句本身幂等）。
 *
 * 运行：npm run migrate:dot
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../src/config/index.js';
import { DOT_CONFIG_DEFINITIONS, DOT_CONFIG_GROUP } from '../src/constants/doTParams.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 迁移文件按编号顺序执行（幂等 DDL + upsert 配置） */
const MIGRATION_FILES = [
  '156CreateIntradayTRecords.sql',
  '157CreateIntradayTConditionLogs.sql',
  '158AddDoTConfigs.sql',
  '159CreateDoTWatchStocks.sql',
  '160AddDoTWatchMonitorWindow.sql',
];

/** 允许「列/索引已存在」错误（1060/1061）的文件：MySQL 不支持 ADD COLUMN IF NOT EXISTS */
const IDEMPOTENT_TOLERANT_FILES = new Set(['160AddDoTWatchMonitorWindow.sql']);

/** 主表必须存在的列（少一列就会在接口层触发 Failed query，必须显式校验） */
const RECORD_COLUMNS = [
  'uuid', 'id', 'user_id', 'stock_code', 'stock_name', 'security_type', 'trade_date',
  'direction', 'open_side', 'open_price', 'open_qty', 'open_amount', 'open_time', 'open_source',
  'open_fee_commission', 'open_fee_stamp', 'open_fee_transfer', 'open_fee_other', 'fee_override',
  'target_mode', 'target_rate', 'target_amount', 'breakeven_close_price', 'target_close_price',
  'suggest_close_low', 'suggest_close_high', 'holding_qty_at_open', 'frozen_qty_at_open',
  'available_qty_at_open', 'available_cash_at_open', 'position_ratio_after_open',
  'close_qty', 'close_avg_price', 'close_amount', 'close_fee', 'close_time', 'status',
  'realized_profit', 'realized_profit_rate', 'cost_dilution', 'close_price',
  'suitability_level', 'suitability_score', 'idempotency_key', 'forced_by_user', 'source_channel',
  'condition_order_status', 'condition_order_note', 'condition_order_updated_at',
  'condition_order_updated_by', 'note', 'created_at', 'updated_at', 'deleted_at', 'deleted_by',
];

/** 成交明细必须存在的列 */
const FILL_COLUMNS = [
  'uuid', 'id', 'user_id', 't_record_id', 'stock_code', 'leg', 'side', 'price', 'qty', 'amount',
  'fee_commission', 'fee_stamp', 'fee_transfer', 'fee_other', 'filled_at', 'source', 'note',
  'created_at', 'deleted_at',
];

/** 条件单流水必须存在的列 */
const CONDITION_LOG_COLUMNS = [
  'uuid', 'id', 'user_id', 'record_id', 'from_status', 'to_status', 'note', 'batch_id',
  'operated_by', 'operated_at', 'created_at',
];

/** 监听名单必须存在的列（含迁移 160 的监听时段字段） */
const WATCH_COLUMNS = [
  'id', 'user_id', 'stock_code', 'stock_name', 'note', 'target_price',
  'monitor_duration', 'monitor_start_at', 'monitor_end_at', 'monitor_status',
  'created_at', 'updated_at', 'deleted_at',
];

/** 按分号拆分 SQL 文件，移除整行 `--` 注释（与 migrate.ts 的解析口径一致） */
function parseSqlFile(filePath: string): string[] {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);
}

async function getColumns(connection: mysql.Connection, table: string): Promise<string[]> {
  const [rows] = await connection.query<any>(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table],
  );
  return (rows as any[]).map((row) => String(row.COLUMN_NAME));
}

async function getIndexes(connection: mysql.Connection, table: string): Promise<string[]> {
  const [rows] = await connection.query<any>(
    `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table],
  );
  return (rows as any[]).map((row) => String(row.INDEX_NAME));
}

function assertColumns(table: string, actual: string[], expected: string[]): string[] {
  const missing = expected.filter((col) => !actual.includes(col));
  if (missing.length > 0) {
    throw new Error(`${table} 缺列：${missing.join(', ')}`);
  }
  console.log(`✔ ${table} 列校验通过（${expected.length} 列）`);
  return missing;
}

async function main() {
  const connection = await mysql.createConnection(CONFIG.databaseUrl);
  console.log('已连接数据库，开始执行日内做T P0 迁移（156/157/158/159/160）');

  for (const file of MIGRATION_FILES) {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', file));
    for (const stmt of statements) {
      try {
        await connection.execute(stmt);
      } catch (error: any) {
        const benign = error?.errno === 1060 || error?.errno === 1061;
        if (benign && IDEMPOTENT_TOLERANT_FILES.has(file)) continue;
        throw error;
      }
    }
    console.log(`✔ ${file} 迁移完成`);
  }

  // ---- 结构校验 ----
  const [tables] = await connection.query<any>(
    `SELECT TABLE_NAME FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME IN ('intraday_t_records','intraday_t_fills','intraday_t_condition_logs','do_t_watch_stocks')`,
  );
  const tableNames = (tables as any[]).map((row) => String(row.TABLE_NAME));
  if (tableNames.length !== 4) {
    throw new Error(`表校验失败，实际存在：${tableNames.join(', ') || '无'}`);
  }
  console.log(`✔ 四张表存在：${tableNames.join(', ')}`);

  assertColumns('intraday_t_records', await getColumns(connection, 'intraday_t_records'), RECORD_COLUMNS);
  assertColumns('intraday_t_fills', await getColumns(connection, 'intraday_t_fills'), FILL_COLUMNS);
  assertColumns(
    'intraday_t_condition_logs',
    await getColumns(connection, 'intraday_t_condition_logs'),
    CONDITION_LOG_COLUMNS,
  );
  assertColumns('do_t_watch_stocks', await getColumns(connection, 'do_t_watch_stocks'), WATCH_COLUMNS);

  // 监听名单索引校验（唯一键 + 列表索引 + 有效名单索引）
  const watchIndexes = await getIndexes(connection, 'do_t_watch_stocks');
  const missingWatchIndexes = ['uk_dot_watch_user_stock', 'idx_dot_watch_user', 'idx_dot_watch_active']
    .filter((idx) => !watchIndexes.includes(idx));
  if (missingWatchIndexes.length > 0) {
    throw new Error(`do_t_watch_stocks 缺索引：${missingWatchIndexes.join(', ')}`);
  }
  console.log('✔ do_t_watch_stocks 索引校验通过（3 个）');

  // ---- 索引校验（唯一键 + 列表索引） ----
  const recordIndexes = await getIndexes(connection, 'intraday_t_records');
  const expectedIndexes = [
    'uk_dot_uuid', 'uk_dot_idempotency', 'idx_dot_user_date', 'idx_dot_user_status',
    'idx_dot_user_direction', 'idx_dot_condition', 'idx_dot_sort',
  ];
  const missingIndexes = expectedIndexes.filter((idx) => !recordIndexes.includes(idx));
  if (missingIndexes.length > 0) {
    throw new Error(`intraday_t_records 缺索引：${missingIndexes.join(', ')}`);
  }
  console.log(`✔ intraday_t_records 索引校验通过（${expectedIndexes.length} 个）`);

  // ---- 配置校验（10 项且默认值一致） ----
  const [configRows] = await connection.query<any>(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_group = ? AND deleted_at IS NULL`,
    [DOT_CONFIG_GROUP],
  );
  const configMap = new Map<string, string>(
    (configRows as any[]).map((row) => [String(row.config_key), String(row.config_value)]),
  );
  const configProblems: string[] = [];
  for (const item of DOT_CONFIG_DEFINITIONS) {
    const actual = configMap.get(item.key);
    if (actual === undefined) {
      configProblems.push(`${item.key} 缺失`);
    } else if (actual !== item.defaultValue) {
      configProblems.push(`${item.key} 默认值不一致：期望 ${item.defaultValue}，实际 ${actual}`);
    }
  }
  if (configProblems.length > 0) {
    throw new Error(`配置校验失败：${configProblems.join('；')}`);
  }
  console.log(`✔ do_t 配置校验通过（${DOT_CONFIG_DEFINITIONS.length} 项，默认值一致）`);

  await connection.end();
  console.log('\n日内做T P0 迁移全部完成，且结构/索引/配置校验通过');
}

main().catch((err) => {
  console.error('日内做T P0 迁移失败：', err?.message || err);
  process.exit(1);
});
