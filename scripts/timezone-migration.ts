/**
 * 首批北京时间历史迁移（已由用户逐列批准）
 *
 * 安全约束：
 * - 只处理 TASKS 中列出的表/列/条件，不扫描或拼接其他表；
 * - 每行与独立影子备份比较，仅当当前值仍等于备份原值时 +8；
 * - 已等于备份值 +8 的行视为已完成，其他变化一律中止；
 * - 不更新 DATE、非目标列、业务时间列，不删除影子备份。
 *
 * 用法：
 *   npx tsx scripts/timezone-migration.ts dry-run
 *   npx tsx scripts/timezone-migration.ts apply
 *   npx tsx scripts/timezone-migration.ts verify
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

const OUTPUT_DIR = resolve(process.cwd(), '../.trae/acceptance-logs/timezone-unification');
const BACKUP_DB = process.env.TZ_SHADOW_BACKUP || 'stock_sms_tz_backup_20261215T024254';
const BATCH_SIZE = 500;

type Task = {
  table: string;
  column: string;
  pk: string;
  /** s=源表，b=备份表；条件必须同时适用于备份原值 */
  condition: string;
  /** 同一条 UPDATE 中需要一并按备份值平移的列（用于 ON UPDATE 时间列） */
  alsoShift?: string[];
};

const TASKS: Task[] = [
  { table: 'llm_call_logs', column: 'created_at', pk: 'id', condition: '1=1' },
  { table: 'sys_job_runs', column: 'finished_at', pk: 'id', condition: '1=1' },
  { table: 'sys_job_runs', column: 'created_at', pk: 'id', condition: '1=1' },
  { table: 'sys_job_locks', column: 'locked_until', pk: 'job_key', condition: '1=1', alsoShift: ['updated_at'] },
  { table: 'analytics_events', column: 'server_ts', pk: 'id', condition: 'TIMESTAMPDIFF(MINUTE, b.server_ts, b.client_ts) BETWEEN -5 AND 5' },
  { table: 'analytics_events', column: 'client_ts', pk: 'id', condition: '1=1' },
  { table: 'ai_workflow_runs', column: 'created_at', pk: 'id', condition: "b.id >= 1962 AND TIMESTAMPDIFF(HOUR, b.created_at, s.started_at) = 8" },
];

const mode = process.argv[2] || 'dry-run';
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const ledgerPath = join(OUTPUT_DIR, `migration-first-batch-${mode}-${stamp}.json`);

function q(value: string): string {
  return `\`${value.replace(/`/g, '``')}\``;
}

function rows(raw: any): any[] {
  return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
}

function taskKey(task: Task): string {
  return `${task.table}.${task.column}`;
}

async function main(): Promise<void> {
  const connection = await mysql.createConnection({ uri: CONFIG.databaseUrl, dateStrings: true });
  const report: any = { mode, backupDb: BACKUP_DB, startedAt: new Date().toISOString(), tasks: [] };
  const save = () => writeFileSync(ledgerPath, JSON.stringify(report, null, 2), 'utf8');

  try {
    const [dbRaw] = await connection.query('SELECT DATABASE() AS db_name');
    const sourceDb = rows(dbRaw)[0].db_name as string;
    report.sourceDb = sourceDb;

    if (mode === 'sample') {
      const s = `${q(sourceDb)}.${q('ai_workflow_runs')}`;
      const b = `${q(BACKUP_DB)}.${q('ai_workflow_runs')}`;
      await connection.beginTransaction();
      try {
        const [beforeRaw] = await connection.query(
          `SELECT DATE_FORMAT(s.created_at, '%Y-%m-%d %H:%i:%s') AS value
             FROM ${s} s JOIN ${b} b ON b.id=s.id
            WHERE s.id=4444 AND TIMESTAMPDIFF(HOUR, b.created_at, s.started_at)=8 FOR UPDATE`,
        );
        const before = rows(beforeRaw)[0]?.value;
        const [updateResult]: any = await connection.query(
          `UPDATE ${s} s JOIN ${b} b ON b.id=s.id
              SET s.created_at=DATE_ADD(s.created_at, INTERVAL 8 HOUR)
            WHERE s.id=4444 AND TIMESTAMPDIFF(HOUR, b.created_at, s.started_at)=8
              AND s.created_at <=> b.created_at`,
        );
        if (Number(updateResult.affectedRows) !== 1) throw new Error(`样本更新行数异常: ${updateResult.affectedRows}`);
        const [afterRaw] = await connection.query(
          `SELECT DATE_FORMAT(s.created_at, '%Y-%m-%d %H:%i:%s') AS value FROM ${s} s WHERE s.id=4444`,
        );
        const after = rows(afterRaw)[0]?.value;
        if (after !== '2026-12-14 22:57:50') throw new Error(`样本 +8 结果不符合预期: ${after}`);
        await connection.rollback();
        const [restoredRaw] = await connection.query(
          `SELECT DATE_FORMAT(s.created_at, '%Y-%m-%d %H:%i:%s') AS value FROM ${s} s WHERE s.id=4444`,
        );
        const restored = rows(restoredRaw)[0]?.value;
        if (restored !== before) throw new Error(`回滚后的值不一致: before=${before}, restored=${restored}`);
        report.sample = { id: 4444, before, after, restored, rollbackVerified: true };
        report.ok = true;
        report.finishedAt = new Date().toISOString();
        save();
        console.log(JSON.stringify(report.sample, null, 2));
        return;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    }

    for (const task of TASKS) {
      const s = `${q(sourceDb)}.${q(task.table)}`;
      const b = `${q(BACKUP_DB)}.${q(task.table)}`;
      const sc = `s.${q(task.column)}`;
      const bc = `b.${q(task.column)}`;
      const pk = q(task.pk);
      const allTargetColumns = [task.column, ...(task.alsoShift ?? [])];
      const assignments = allTargetColumns
        .map((column) => `${`s.${q(column)}`}=DATE_ADD(${`s.${q(column)}`}, INTERVAL 8 HOUR)`)
        .join(', ');
      const oldValueGuards = allTargetColumns
        .map((column) => `${`s.${q(column)}`} <=> ${`b.${q(column)}`}`)
        .join(' AND ');

      const summarySql = `
        SELECT COUNT(*) AS total,
               SUM(${task.condition}) AS eligible,
               SUM(${task.condition} AND ${sc} <=> ${bc}) AS pending_old,
               SUM(${task.condition} AND ${sc} <=> DATE_ADD(${bc}, INTERVAL 8 HOUR)) AS already_shifted,
               SUM(NOT (${sc} <=> ${bc}) AND NOT (${sc} <=> DATE_ADD(${bc}, INTERVAL 8 HOUR))) AS unexpected_changed
          FROM ${s} s JOIN ${b} b ON b.${pk} = s.${pk}`;
      const [summaryRaw] = await connection.query(summarySql);
      const summary = rows(summaryRaw)[0];
      const extraSummaries: Record<string, unknown> = {};
      for (const extra of task.alsoShift ?? []) {
        const ec = `s.${q(extra)}`;
        const eb = `b.${q(extra)}`;
        const [extraRaw] = await connection.query(
          `SELECT SUM(${ec} <=> ${eb}) AS pending_old,
                  SUM(${ec} <=> DATE_ADD(${eb}, INTERVAL 8 HOUR)) AS already_shifted,
                  SUM(NOT (${ec} <=> ${eb}) AND NOT (${ec} <=> DATE_ADD(${eb}, INTERVAL 8 HOUR))) AS unexpected_changed
             FROM ${s} s JOIN ${b} b ON b.${pk} = s.${pk}
            WHERE ${task.condition}`,
        );
        extraSummaries[extra] = rows(extraRaw)[0];
        if (Number(rows(extraRaw)[0].unexpected_changed) !== 0) throw new Error(`${taskKey(task)} 附带列 ${extra} 存在第三种值，停止`);
      }
      const item: any = { ...task, key: taskKey(task), summary, extraSummaries, batches: [] };
      report.tasks.push(item);
      console.log(`${taskKey(task)} total=${summary.total} eligible=${summary.eligible} pending=${summary.pending_old} shifted=${summary.already_shifted} unexpected=${summary.unexpected_changed}`);

      if (Number(summary.total) === 0 && task.table !== 'sys_job_locks') throw new Error(`${task.table} 为空或备份缺失，停止`);
      if (Number(summary.unexpected_changed) !== 0) throw new Error(`${taskKey(task)} 存在备份后第三种值，停止`);
      if (mode === 'verify') {
        if (Number(summary.pending_old) !== 0) throw new Error(`${taskKey(task)} 仍有 ${summary.pending_old} 行未迁移`);
        if (Number(summary.already_shifted) !== Number(summary.eligible)) {
          throw new Error(`${taskKey(task)} 已迁移行数 ${summary.already_shifted} 不等于批准条件命中数 ${summary.eligible}`);
        }
        for (const [extra, extraSummary] of Object.entries(extraSummaries)) {
          const extraRow: any = extraSummary;
          if (Number(extraRow.pending_old) !== 0 || Number(extraRow.already_shifted) !== Number(summary.eligible)) {
            throw new Error(`${taskKey(task)} 附带列 ${extra} 校验失败: ${JSON.stringify(extraRow)}`);
          }
        }
      }

      if (mode === 'apply') {
        if (Number(summary.pending_old) === 0) {
          item.status = 'NO_PENDING';
          save();
          continue;
        }
        if (task.pk !== 'id') {
          const [idRaw] = await connection.query(
            `SELECT s.${pk} AS pk FROM ${s} s JOIN ${b} b ON b.${pk}=s.${pk}
              WHERE ${task.condition} AND ${sc} <=> ${bc}`,
          );
          const ids = rows(idRaw).map((row) => row.pk);
          if (ids.length) {
            const placeholders = ids.map(() => '?').join(',');
            const [result]: any = await connection.query(
              `UPDATE ${s} s JOIN ${b} b ON b.${pk}=s.${pk}
                  SET ${assignments}
                WHERE ${task.condition} AND ${oldValueGuards} AND s.${pk} IN (${placeholders})`,
              ids,
            );
            item.batches.push({ affectedRows: result.affectedRows, pks: ids });
            console.log(`  updated ${result.affectedRows} rows`);
          }
        } else {
          let lastId = 0;
          while (true) {
            const [idRaw] = await connection.query(
              `SELECT s.id AS id FROM ${s} s JOIN ${b} b ON b.id=s.id
                WHERE s.id > ? AND ${task.condition} AND ${sc} <=> ${bc}
                ORDER BY s.id LIMIT ${BATCH_SIZE}`,
              [lastId],
            );
            const ids = rows(idRaw).map((row) => Number(row.id));
            if (!ids.length) break;
            const maxId = ids[ids.length - 1];
            const [result]: any = await connection.query(
              `UPDATE ${s} s JOIN ${b} b ON b.id=s.id
                  SET ${assignments}
                WHERE s.id IN (${ids.map(() => '?').join(',')})
                  AND ${task.condition} AND ${oldValueGuards}`,
              ids,
            );
            if (Number(result.affectedRows) !== ids.length) {
              throw new Error(`${taskKey(task)} 批次影响行数异常: expected=${ids.length}, actual=${result.affectedRows}`);
            }
            item.batches.push({ minId: ids[0], maxId, affectedRows: result.affectedRows });
            lastId = maxId;
            save();
            console.log(`  batch ${ids[0]}-${maxId}: ${result.affectedRows}`);
          }
        }
        item.status = 'APPLIED';
      } else {
        item.status = mode === 'verify' ? 'VERIFIED' : 'DRY_RUN';
      }
      save();
    }

    if (mode === 'verify') {
      report.tableIntegrity = [];
      const tables = [...new Set(TASKS.map((task) => task.table))];
      for (const table of tables) {
        const targetColumns = TASKS
          .filter((task) => task.table === table)
          .flatMap((task) => [task.column, ...(task.alsoShift ?? [])]);
        const pk = TASKS.find((task) => task.table === table)!.pk;
        const [countRaw] = await connection.query(
          `SELECT (SELECT COUNT(*) FROM ${q(sourceDb)}.${q(table)}) AS source_count,
                  (SELECT COUNT(*) FROM ${q(BACKUP_DB)}.${q(table)}) AS backup_count`,
        );
        const counts = rows(countRaw)[0];
        if (Number(counts.source_count) !== Number(counts.backup_count)) throw new Error(`${table} 行数发生变化`);

        const [columnsRaw] = await connection.query(
          `SELECT COLUMN_NAME FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`,
          [sourceDb, table],
        );
        const compareColumns = rows(columnsRaw)
          .map((column) => column.COLUMN_NAME as string)
          .filter((column) => !targetColumns.includes(column));
        const differences = compareColumns.map((column) => `NOT (s.${q(column)} <=> b.${q(column)})`).join(' OR ');
        const [diffRaw] = await connection.query(
          `SELECT COUNT(*) AS diff_count
             FROM ${q(sourceDb)}.${q(table)} s
             JOIN ${q(BACKUP_DB)}.${q(table)} b ON b.${q(pk)}=s.${q(pk)}
            WHERE ${differences || '1=0'}`,
        );
        const diffCount = Number(rows(diffRaw)[0].diff_count);
        if (diffCount !== 0) throw new Error(`${table} 非目标列差异 ${diffCount} 行`);
        report.tableIntegrity.push({ table, sourceCount: counts.source_count, backupCount: counts.backup_count, nonTargetDiffRows: diffCount });
        console.log(`integrity ${table}: rows=${counts.source_count}, non_target_diff=0`);
      }
    }

    report.finishedAt = new Date().toISOString();
    report.ok = true;
    save();
    console.log(`report=${ledgerPath}`);
  } catch (error: any) {
    report.ok = false;
    report.error = error?.message ?? String(error);
    report.finishedAt = new Date().toISOString();
    save();
    console.error(`migration failed: ${report.error}`);
    process.exitCode = 1;
  } finally {
    await connection.end();
  }
}

main();
