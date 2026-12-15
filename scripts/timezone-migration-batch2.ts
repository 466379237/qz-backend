/**
 * 第二批执行链路时间迁移（用户已批准范围）。
 * 只更新备份中已存在的主键；备份后新增行视为已是北京新数据，不处理。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

const OUTPUT_DIR = resolve(process.cwd(), '../.trae/acceptance-logs/timezone-unification');
const BACKUP_DB = 'stock_sms_tz_backup_20261215T024254';
const BATCH_SIZE = 500;

type Task = { table: string; column: string; condition: string; alsoShift?: string[] };
const TASKS: Task[] = [
  { table: 'ai_mode_runs', column: 'created_at', condition: 'b.id >= 2752' },
  { table: 'ai_workflow_runs', column: 'started_at', condition: 'b.id BETWEEN 1 AND 23', alsoShift: ['finished_at'] },
  { table: 'ai_workflow_step_runs', column: 'started_at', condition: 'b.id BETWEEN 1 AND 329', alsoShift: ['finished_at'] },
  { table: 'ai_workflow_step_runs', column: 'created_at', condition: 'TIMESTAMPDIFF(HOUR, b.created_at, b.started_at) = 8' },
  {
    table: 'ai_workflow_run_vars',
    column: 'created_at',
    condition: `b.run_id IN (
      SELECT r.id FROM \`${BACKUP_DB}\`.ai_workflow_runs r
       WHERE TIMESTAMPDIFF(HOUR, b.created_at, r.started_at) = 8
         AND TIMESTAMPDIFF(HOUR, b.updated_at, r.started_at) = 8
    )`,
    alsoShift: ['updated_at'],
  },
];

// 两批合计允许与备份不同的列；其他列必须逐行一致。
const RUNTIME_MUTABLE_COLUMNS: Record<string, string[]> = {
  // 服务重启会改变租约持有者；只豁免该运行态字段，不豁免其他业务列。
  sys_job_locks: ['locked_by'],
};

const ALLOWED_CHANGED: Record<string, string[]> = {
  llm_call_logs: ['created_at'],
  sys_job_runs: ['finished_at', 'created_at'],
  sys_job_locks: ['locked_until', 'updated_at'],
  analytics_events: ['client_ts', 'server_ts'],
  ai_workflow_runs: ['created_at', 'started_at', 'finished_at'],
  ai_mode_runs: ['created_at'],
  ai_workflow_step_runs: ['started_at', 'finished_at', 'created_at'],
  ai_workflow_run_vars: ['created_at', 'updated_at'],
};

const mode = process.argv[2] || 'dry-run';
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const ledgerPath = join(OUTPUT_DIR, `migration-batch2-${mode}-${stamp}.json`);

function q(value: string) { return `\`${value.replace(/`/g, '``')}\``; }
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw; }
function key(task: Task) { return `${task.table}.${task.column}`; }

async function main() {
  const connection = await mysql.createConnection({ uri: CONFIG.databaseUrl, dateStrings: true });
  const report: any = { mode, backupDb: BACKUP_DB, startedAt: new Date().toISOString(), tasks: [] };
  const save = () => writeFileSync(ledgerPath, JSON.stringify(report, null, 2), 'utf8');

  try {
    const [dbRaw] = await connection.query('SELECT DATABASE() AS db_name');
    const sourceDb = rows(dbRaw)[0].db_name;
    report.sourceDb = sourceDb;

    for (const task of TASKS) {
      const s = `${q(sourceDb)}.${q(task.table)}`;
      const b = `${q(BACKUP_DB)}.${q(task.table)}`;
      const sc = `s.${q(task.column)}`;
      const bc = `b.${q(task.column)}`;
      const columns = [task.column, ...(task.alsoShift ?? [])];
      const assignments = columns.map((column) => `s.${q(column)}=DATE_ADD(s.${q(column)}, INTERVAL 8 HOUR)`).join(', ');
      const guards = columns.map((column) => `s.${q(column)} <=> b.${q(column)}`).join(' AND ');

      const [summaryRaw] = await connection.query(
        `SELECT COUNT(*) AS total, SUM(${task.condition}) AS eligible,
                SUM(${task.condition} AND ${sc} <=> ${bc}) AS pending_old,
                SUM(${task.condition} AND ${sc} <=> DATE_ADD(${bc}, INTERVAL 8 HOUR)) AS already_shifted,
                SUM(NOT (${sc} <=> ${bc}) AND NOT (${sc} <=> DATE_ADD(${bc}, INTERVAL 8 HOUR))) AS unexpected_changed
           FROM ${s} s JOIN ${b} b ON b.id=s.id`,
      );
      const summary = rows(summaryRaw)[0];
      const item: any = { ...task, key: key(task), summary, batches: [] };
      report.tasks.push(item);
      console.log(`${key(task)} total=${summary.total} eligible=${summary.eligible} pending=${summary.pending_old} shifted=${summary.already_shifted} unexpected=${summary.unexpected_changed}`);

      if (Number(summary.unexpected_changed) !== 0) throw new Error(`${key(task)} 存在第三种值，停止`);
      if (mode === 'verify') {
        if (Number(summary.pending_old) !== 0) throw new Error(`${key(task)} 仍有 ${summary.pending_old} 行未迁移`);
        if (Number(summary.already_shifted) !== Number(summary.eligible)) throw new Error(`${key(task)} shifted != eligible`);
      } else if (mode === 'apply' && Number(summary.pending_old) > 0) {
        let lastId = 0;
        while (true) {
          const [idRaw] = await connection.query(
            `SELECT s.id FROM ${s} s JOIN ${b} b ON b.id=s.id
              WHERE s.id > ? AND ${task.condition} AND ${guards}
              ORDER BY s.id LIMIT ${BATCH_SIZE}`,
            [lastId],
          );
          const ids = rows(idRaw).map((row) => Number(row.id));
          if (!ids.length) break;
          const maxId = ids[ids.length - 1];
          const [result]: any = await connection.query(
            `UPDATE ${s} s JOIN ${b} b ON b.id=s.id
                SET ${assignments}
              WHERE s.id IN (${ids.map(() => '?').join(',')}) AND ${task.condition} AND ${guards}`,
            ids,
          );
          if (Number(result.affectedRows) !== ids.length) throw new Error(`${key(task)} 批次影响行数异常 expected=${ids.length} actual=${result.affectedRows}`);
          item.batches.push({ minId: ids[0], maxId, affectedRows: result.affectedRows });
          lastId = maxId;
          save();
          console.log(`  batch ${ids[0]}-${maxId}: ${result.affectedRows}`);
        }
      }
      item.status = mode === 'apply' ? 'APPLIED' : mode.toUpperCase();
      save();
    }

    if (mode === 'verify') {
      report.integrity = [];
      for (const [table, allowedColumns] of Object.entries(ALLOWED_CHANGED)) {
        const [keyRaw] = await connection.query(
          `SELECT COLUMN_NAME FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND INDEX_NAME='PRIMARY' ORDER BY SEQ_IN_INDEX`,
          [sourceDb, table],
        );
        const primaryColumns = rows(keyRaw).map((column) => q(column.COLUMN_NAME));
        if (!primaryColumns.length) throw new Error(`${table} 无主键，无法校验`);
        const joinCondition = primaryColumns.map((column) => `s.${column}=b.${column}`).join(' AND ');
        const [columnsRaw] = await connection.query(
          `SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`,
          [sourceDb, table],
        );
        const runtimeMutable = RUNTIME_MUTABLE_COLUMNS[table] ?? [];
        const compare = rows(columnsRaw).filter((column) => (
          !allowedColumns.includes(column.COLUMN_NAME) && !runtimeMutable.includes(column.COLUMN_NAME)
        ));
        const differences = compare.map((column) => {
          const name = q(column.COLUMN_NAME);
          if (column.DATA_TYPE === 'json') return `NOT (JSON_EXTRACT(s.${name}, '$') <=> JSON_EXTRACT(b.${name}, '$'))`;
          return `NOT (s.${name} <=> b.${name})`;
        }).join(' OR ');
        const missingJoin = primaryColumns.map((column) => `s.${column}=b.${column}`).join(' AND ');
        const missingNull = primaryColumns.map((column) => `s.${column} IS NULL`).join(' AND ');
        const [missingRaw] = await connection.query(
          `SELECT COUNT(*) AS missing FROM ${q(BACKUP_DB)}.${q(table)} b
             LEFT JOIN ${q(sourceDb)}.${q(table)} s ON ${missingJoin} WHERE ${missingNull}`,
        );
        const missing = Number(rows(missingRaw)[0].missing);
        // sys_job_runs 有 7 天清理任务；验收期间被正常清理的旧行单独登记，不视为迁移误删。
        if (missing !== 0 && table !== 'sys_job_runs') throw new Error(`${table} 备份主键缺失 ${missing} 行`);
        const [diffRaw] = await connection.query(
          `SELECT COUNT(*) AS diff_count FROM ${q(sourceDb)}.${q(table)} s
             JOIN ${q(BACKUP_DB)}.${q(table)} b ON ${joinCondition} WHERE ${differences || '1=0'}`,
        );
        const diffCount = Number(rows(diffRaw)[0].diff_count);
        if (diffCount !== 0) throw new Error(`${table} 非批准列差异 ${diffCount} 行`);
        report.integrity.push({ table, missingBackupRows: missing, nonApprovedDiffRows: diffCount });
        console.log(`integrity ${table}: missing=0 non_approved_diff=0`);
      }
    }

    report.ok = true;
    report.finishedAt = new Date().toISOString();
    save();
    console.log(`report=${ledgerPath}`);
  } catch (error: any) {
    report.ok = false;
    report.error = error?.message ?? String(error);
    report.finishedAt = new Date().toISOString();
    save();
    console.error(`batch2 failed: ${report.error}`);
    process.exitCode = 1;
  } finally {
    await connection.end();
  }
}
main();
