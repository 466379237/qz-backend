/**
 * 历史时间字段只读审计
 *
 * 为什么单独做脚本：271 个 DATETIME 列来自不同写入时期，不能按表名或字段名统一 +8。
 * 本脚本只查询 information_schema 与业务表，不执行 INSERT/UPDATE/DDL，也不输出连接凭据。
 *
 * 用法：
 *   npx tsx scripts/timezone-audit.ts
 *   npx tsx scripts/timezone-audit.ts --output-dir ../.trae/acceptance-logs/timezone-unification
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

type ColumnRow = {
  TABLE_NAME: string;
  COLUMN_NAME: string;
  COLUMN_TYPE: string;
  DATA_TYPE: 'datetime' | 'date' | 'timestamp' | 'time';
  IS_NULLABLE: 'YES' | 'NO';
  COLUMN_DEFAULT: string | null;
  EXTRA: string;
  COLUMN_KEY: string;
};

type KeyRow = {
  TABLE_NAME: string;
  COLUMN_NAME: string;
  NON_UNIQUE: number;
  SEQ_IN_INDEX: number;
  INDEX_NAME: string;
};

type TableStat = {
  table: string;
  approximateRows: number | null;
  primaryKey: string | null;
  uniqueKeys: Array<{ name: string; columns: string[] }>;
  columns: Array<Record<string, unknown>>;
  error?: string;
};

const args = process.argv.slice(2);
const outputArgIndex = args.indexOf('--output-dir');
const outputDir = resolve(
  process.cwd(),
  outputArgIndex >= 0 && args[outputArgIndex + 1]
    ? args[outputArgIndex + 1]
    : '../.trae/acceptance-logs/timezone-unification',
);

function quoteIdentifier(value: string): string {
  return `\`${value.replace(/`/g, '``')}\``;
}

function normalizeRows(raw: any): any[] {
  return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
}

function classifyColumn(column: ColumnRow): string {
  if (column.DATA_TYPE === 'date') return 'DATE_KEEP';
  if (column.DATA_TYPE === 'timestamp') return 'TIMESTAMP_REVIEW';
  if (/(^|_)(trade_date|plan_date|valid_date|snapshot_date|batch_date|target_date|signal_date|check_date|analysis_date|record_date|review_date|delivery_date|event_date|start_date|end_date)$/.test(column.COLUMN_NAME)) {
    return 'DATE_LIKE_DATETIME_REVIEW';
  }
  if (/(_at|time|timestamp)$/.test(column.COLUMN_NAME)) return 'NEEDS_EVIDENCE';
  return 'AMBIGUOUS_MANUAL';
}

/**
 * 已核实的写入路径规则。这里的 READY_CONDITIONAL 仍需用户审批，不代表允许直接 UPDATE。
 * 未列出的系统默认时间一律进入分段复核，避免把早期北京值再次 +8。
 */
const COLUMN_DECISIONS: Record<string, { action: string; evidence: string; condition?: string }> = {
  'llm_call_logs.created_at': { action: 'READY_SHIFT_8H', evidence: '迁移255晚于UTC连接切换，DB CURRENT_TIMESTAMP 按UTC会话写入' },
  'sys_job_runs.started_at': { action: 'KEEP_BEIJING', evidence: '调度器传入 new Date()，mysql2 按当前+08连接序列化；与 finished_at 同行为8小时差' },
  'sys_job_runs.finished_at': { action: 'READY_SHIFT_8H', evidence: 'finished_at=NOW(3)，UTC会话；表创建于2026-12-08，晚于切换' },
  'sys_job_runs.created_at': { action: 'READY_SHIFT_8H', evidence: 'CURRENT_TIMESTAMP(3)，UTC会话；表创建于2026-12-08，晚于切换' },
  'sys_job_locks.locked_until': { action: 'READY_SHIFT_8H', evidence: 'expiresAt=DATE_ADD(NOW(3),TTL)，UTC会话；当前无后端监听，迁移时无活跃写入' },
  'sys_job_locks.updated_at': { action: 'READY_SHIFT_8H', evidence: 'ON UPDATE CURRENT_TIMESTAMP(3)，UTC会话' },
  'analytics_events.client_ts': { action: 'READY_SHIFT_8H', evidence: 'analytics.routes.ts 明确 client_ts 为UTC并 DATE_ADD 8小时；前端上报 instant' },
  'analytics_events.server_ts': {
    action: 'READY_CONDITIONAL_SHIFT_8H',
    evidence: '早期 server_ts 为DB北京、比 client_ts 快8小时；UTC连接后两者接近。只迁移与 client_ts 同为UTC的行',
    condition: 'TIMESTAMPDIFF(MINUTE, server_ts, client_ts) BETWEEN -5 AND 5',
  },
  'stock_check_latest.last_success_at': { action: 'KEEP_BEIJING', evidence: 'stockCheckLatest.service.ts 显式 formatBeijingDateTime 写入' },
  'pre_trade_review_reads.read_at': { action: 'KEEP_BEIJING', evidence: 'preTradeReview.service.ts 显式 formatBeijingDateTime 写入' },
  'ai_workflow_runs.started_at': { action: 'SEGMENT_REVIEW', evidence: 'localDateTime；2026-11-12前存在UTC样本，之后基本北京，需按id/run_no分段' },
  'ai_workflow_runs.finished_at': { action: 'SEGMENT_REVIEW', evidence: 'localDateTime；需与同run started_at 同段校准' },
  'ai_workflow_runs.created_at': {
    action: 'READY_CONDITIONAL_SHIFT_8H',
    evidence: 'id=1962起出现created_at比run_no/started_at慢8小时；只迁移满足8小时差的行',
    condition: 'id >= 1962 AND TIMESTAMPDIFF(HOUR, created_at, started_at) = 8',
  },
  'ai_workflow_step_runs.started_at': { action: 'SEGMENT_REVIEW', evidence: 'localDateTime，需按所属run与id分段' },
  'ai_workflow_step_runs.finished_at': { action: 'SEGMENT_REVIEW', evidence: 'localDateTime，需按所属run与id分段' },
  'ai_workflow_step_runs.created_at': { action: 'SEGMENT_REVIEW', evidence: 'DB默认时间，需按所属run的UTC/北京区间判断' },
  'holding_snapshots.snapshot_date': { action: 'BUSINESS_REVIEW', evidence: '实际为业务快照时间，大量15:00/07:00等固定时刻，不能按系统created_at处理' },
  'review_records.review_time': { action: 'BUSINESS_REVIEW', evidence: '复盘业务时间，含历史导入/上传时刻，需确认业务语义' },
  'cleared_holdings_history.close_date': { action: 'BUSINESS_REVIEW', evidence: '清仓业务时间，可能由交易日期构造，禁止机械+8' },
  'trading_rounds.open_date': { action: 'BUSINESS_REVIEW', evidence: '交易轮次业务日期时间，空表；保留待业务确认' },
  'trading_rounds.close_date': { action: 'BUSINESS_REVIEW', evidence: '交易轮次业务日期时间，空表；保留待业务确认' },
  'intraday_t_records.open_time': { action: 'BUSINESS_REVIEW', evidence: '做T首腿成交时间，可能来自用户/券商数据' },
  'intraday_t_records.close_time': { action: 'BUSINESS_REVIEW', evidence: '做T平仓时间，可能来自用户/券商数据' },
  'intraday_t_fills.filled_at': { action: 'BUSINESS_REVIEW', evidence: '成交时间，可能来自用户/券商数据' },
  'investment_events.occurred_at': { action: 'BUSINESS_REVIEW', evidence: '事件发生时间由用户/文本提取，非系统审计时间' },
  'investment_event_revisions.occurred_at': { action: 'BUSINESS_REVIEW', evidence: '事件事实发生时间，非系统审计时间' },
};

function decideColumn(table: TableStat, column: Record<string, any>): Record<string, unknown> {
  const key = `${table.table}.${column.name}`;
  if (/_bak_|_backup_/.test(table.table)) return { action: 'BACKUP_EXCLUDE', evidence: '历史备份表默认只保留在独立备份库，不做语义迁移', approved: false };
  if (column.dataType === 'date') return { action: 'KEEP_DATE', evidence: 'DATE 是日历日，不允许加8小时', requiresUpdate: false };
  if (!column.rangeScanned) return { action: 'LARGE_TABLE_REVIEW', evidence: '大表未在首次审计中扫描，需按主键分段统计后再决定', requiresUpdate: false };
  if (Number(column.non_null_count ?? 0) === 0) return { action: 'EMPTY_NO_DATA', evidence: '当前无非空值，无需UPDATE；新数据按新规则写入', requiresUpdate: false };
  if (COLUMN_DECISIONS[key]) return { ...COLUMN_DECISIONS[key], requiresUpdate: !COLUMN_DECISIONS[key].action.startsWith('KEEP_') };
  if (['created_at', 'updated_at', 'deleted_at'].includes(column.name)) {
    return {
      action: 'SYSTEM_SEGMENT_REVIEW',
      evidence: 'ORM未显式传值时走SQL DEFAULT；需按该表实际部署/脚本写入确定UTC区间，不能整表+8。2026-11-30 09:20:18仅为排查线索，不是通用更新条件',
      requiresUpdate: false,
    };
  }
  return { action: 'BUSINESS_OR_SOURCE_REVIEW', evidence: '尚未取得足够写入路径/来源证据；默认不迁移', requiresUpdate: false };
}

async function main(): Promise<void> {
  mkdirSync(outputDir, { recursive: true });
  const connection = await mysql.createConnection(CONFIG.databaseUrl);
  try {
    const [sessionRows] = await connection.query(
      "SELECT DATABASE() AS db_name, @@session.time_zone AS session_tz, TIMEDIFF(NOW(), UTC_TIMESTAMP()) AS now_minus_utc",
    );
    const session = normalizeRows(sessionRows)[0];

    const [columnsRaw] = await connection.query(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE,
              COLUMN_DEFAULT, EXTRA, COLUMN_KEY
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND DATA_TYPE IN ('datetime', 'date', 'timestamp', 'time')
        ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    );
    const columns = normalizeRows(columnsRaw) as ColumnRow[];

    const [keysRaw] = await connection.query(
      `SELECT TABLE_NAME, COLUMN_NAME, NON_UNIQUE, SEQ_IN_INDEX, INDEX_NAME
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
        ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    );
    const keys = normalizeRows(keysRaw) as KeyRow[];

    const [tablesRaw] = await connection.query(
      `SELECT TABLE_NAME, TABLE_ROWS
         FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'`,
    );
    const tableRows = new Map<string, number | null>(
      normalizeRows(tablesRaw).map((row: any) => [row.TABLE_NAME, row.TABLE_ROWS == null ? null : Number(row.TABLE_ROWS)]),
    );

    const keysByTable = new Map<string, KeyRow[]>();
    for (const key of keys) {
      const list = keysByTable.get(key.TABLE_NAME) ?? [];
      list.push(key);
      keysByTable.set(key.TABLE_NAME, list);
    }

    const columnsByTable = new Map<string, ColumnRow[]>();
    for (const column of columns) {
      const list = columnsByTable.get(column.TABLE_NAME) ?? [];
      list.push(column);
      columnsByTable.set(column.TABLE_NAME, list);
    }

    const tableStats: TableStat[] = [];
    for (const [table, tableColumns] of [...columnsByTable.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const tableKeys = keysByTable.get(table) ?? [];
      const primaryKey = tableKeys
        .filter((key) => key.INDEX_NAME === 'PRIMARY')
        .sort((a, b) => a.SEQ_IN_INDEX - b.SEQ_IN_INDEX)
        .map((key) => key.COLUMN_NAME)
        .join(',') || null;
      const uniqueMap = new Map<string, string[]>();
      for (const key of tableKeys.filter((item) => item.NON_UNIQUE === 0)) {
        const list = uniqueMap.get(key.INDEX_NAME) ?? [];
        list.push(key.COLUMN_NAME);
        uniqueMap.set(key.INDEX_NAME, list);
      }

      const stat: TableStat = {
        table,
        approximateRows: tableRows.get(table) ?? null,
        primaryKey,
        uniqueKeys: [...uniqueMap.entries()].map(([name, keyColumns]) => ({ name, columns: keyColumns })),
        columns: [],
      };

      // 只对较小表自动求范围；大表的全表 MIN/MAX 留到分批审计，避免给生产库增加压力。
      const canScanRange = (stat.approximateRows ?? 0) <= 20_000;
      for (const column of tableColumns) {
        let range: Record<string, unknown> = {};
        if (canScanRange) {
          try {
            const columnSql = quoteIdentifier(column.COLUMN_NAME);
            const precision = /\((\d+)\)/.exec(column.COLUMN_TYPE)?.[1];
            const dateFormat = precision ? `%Y-%m-%d %H:%i:%s.%f` : `%Y-%m-%d %H:%i:%s`;
            const [rangeRaw] = await connection.query(
              `SELECT COUNT(${columnSql}) AS non_null_count,
                      DATE_FORMAT(MIN(${columnSql}), '${dateFormat}') AS min_value,
                      DATE_FORMAT(MAX(${columnSql}), '${dateFormat}') AS max_value
                 FROM ${quoteIdentifier(table)}`,
            );
            range = normalizeRows(rangeRaw)[0] ?? {};
          } catch (error: any) {
            range = { range_error: error?.message ?? String(error) };
          }
        }
        const auditColumn = {
          name: column.COLUMN_NAME,
          type: column.COLUMN_TYPE,
          dataType: column.DATA_TYPE,
          nullable: column.IS_NULLABLE === 'YES',
          default: column.COLUMN_DEFAULT,
          extra: column.EXTRA,
          columnKey: column.COLUMN_KEY,
          classification: classifyColumn(column),
          rangeScanned: canScanRange,
          ...range,
        };
        stat.columns.push({
          ...auditColumn,
          decision: decideColumn(stat, auditColumn),
        });
      }
      tableStats.push(stat);
    }

    // run_no 内是北京时间 yyyyMMddHHmmss，可用于校准工作流时间列；只取最近样本，避免扫全表。
    let workflowSamples: unknown[] = [];
    try {
      const [sampleRaw] = await connection.query(
        `SELECT id, run_no,
                DATE_FORMAT(started_at, '%Y-%m-%d %H:%i:%s') AS started_at,
                DATE_FORMAT(finished_at, '%Y-%m-%d %H:%i:%s') AS finished_at,
                DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at
           FROM ai_workflow_runs
          WHERE run_no REGEXP '^WF[0-9]+-[0-9]{14}-'
          ORDER BY id DESC
          LIMIT 100`,
      );
      workflowSamples = normalizeRows(sampleRaw);
    } catch (error: any) {
      workflowSamples = [{ error: error?.message ?? String(error) }];
    }

    const generatedAt = new Date().toISOString();
    const report = {
      generatedAt,
      readOnly: true,
      session,
      summary: {
        tablesWithTimeColumns: tableStats.length,
        datetimeColumns: columns.filter((column) => column.DATA_TYPE === 'datetime').length,
        dateColumns: columns.filter((column) => column.DATA_TYPE === 'date').length,
        timestampColumns: columns.filter((column) => column.DATA_TYPE === 'timestamp').length,
      },
      tableStats,
      workflowSamples,
      notes: [
        'classification 仅是静态初筛，不代表允许迁移；必须结合代码写入方式和数据分布人工审批。',
        'DATE_KEEP 不允许加 8 小时；DATE_LIKE_DATETIME_REVIEW 需确认是否实际保存交易/计划日期。',
        'rangeScanned=false 的大表只保存结构，不在首次审计中执行全表 MIN/MAX。',
        '备份表默认只做结构记录，是否纳入迁移由清单审批决定。',
      ],
    };

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const jsonPath = join(outputDir, `timezone-audit-${stamp}.json`);
    const latestPath = join(outputDir, 'timezone-audit-latest.json');
    writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
    writeFileSync(latestPath, JSON.stringify(report, null, 2), 'utf8');

    const lines = [
      '# 时间字段只读审计摘要',
      '',
      `- 生成时间：${generatedAt}`,
      `- 数据库会话：${JSON.stringify(session)}`,
      `- DATETIME 列：${report.summary.datetimeColumns}`,
      `- DATE 列：${report.summary.dateColumns}`,
      `- TIMESTAMP 列：${report.summary.timestampColumns}`,
      `- 含时间列表：${report.summary.tablesWithTimeColumns}`,
      '',
      '> 分类只是初筛，不是迁移授权。完整逐列范围与主键见 JSON。',
      '',
      '| 表 | 约行数 | 主键 | 时间列数 | 需证据列 |',
      '|---|---:|---|---:|---:|',
    ];
    for (const table of tableStats) {
      const needsEvidence = table.columns.filter((column: any) => column.classification !== 'DATE_KEEP').length;
      lines.push(`| ${table.table} | ${table.approximateRows ?? '-'} | ${table.primaryKey ?? '无'} | ${table.columns.length} | ${needsEvidence} |`);
    }
    const markdownPath = join(outputDir, 'timezone-audit-summary.md');
    writeFileSync(markdownPath, lines.join('\n'), 'utf8');

    const decisionCounts = new Map<string, { columns: number; nonNullValues: number }>();
    const decisionRows: string[] = [
      '# 历史时间迁移候选清单（未批准、未执行）',
      '',
      '> 本清单由只读审计生成。任何 `requiresUpdate=true` 都只是候选，不代表已授权 UPDATE。',
      '> 可信影子备份：`stock_sms_tz_backup_20261215T024254`（105 表；有主键表逐行逐字段一致，无主键历史备份表仅行数校验）。',
      '',
      '| 动作 | 列数 | 非空值约数 | 含义 |',
      '|---|---:|---:|---|',
    ];
    const decisionDetails: string[] = [
      '',
      '## 候选与待裁决明细',
      '',
      '| 表.列 | 动作 | 非空数 | 最小值 | 最大值 | 条件 / 证据 |',
      '|---|---|---:|---|---|---|',
    ];
    for (const table of tableStats) {
      for (const column of table.columns as any[]) {
        const action = column.decision?.action ?? 'UNKNOWN';
        const entry = decisionCounts.get(action) ?? { columns: 0, nonNullValues: 0 };
        entry.columns += 1;
        entry.nonNullValues += Number(column.non_null_count ?? 0);
        decisionCounts.set(action, entry);
        if (!['KEEP_DATE', 'EMPTY_NO_DATA', 'BACKUP_EXCLUDE'].includes(action)) {
          decisionDetails.push(`| ${table.table}.${column.name} | ${action} | ${column.non_null_count ?? '-'} | ${column.min_value ?? '-'} | ${column.max_value ?? '-'} | ${String(column.decision?.condition ?? column.decision?.evidence ?? '').replace(/\|/g, '/')} |`);
        }
      }
    }
    for (const [action, count] of [...decisionCounts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      decisionRows.push(`| ${action} | ${count.columns} | ${count.nonNullValues} | 见 JSON 与下方明细 |`);
    }
    decisionRows.push(...decisionDetails);
    const manifestPath = join(outputDir, 'timezone-migration-candidates.md');
    writeFileSync(manifestPath, decisionRows.join('\n'), 'utf8');

    console.log(JSON.stringify({ ok: true, ...report.summary, decisionCounts: Object.fromEntries(decisionCounts), jsonPath, markdownPath, manifestPath }, null, 2));
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(`timezone-audit failed: ${error?.message ?? error}`);
  process.exitCode = 1;
});
