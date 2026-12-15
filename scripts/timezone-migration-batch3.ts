/** 第三批运行态时间迁移；只处理用户批准的表/列/条件，基线为 033139 可信备份。 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

const BACKUP_DB = 'stock_sms_tz_backup_20261215T033139';
const OUTPUT_DIR = resolve(process.cwd(), '../.trae/acceptance-logs/timezone-unification');
const CUTOFF = "2026-11-30 09:20:18";
const mode = process.argv[2] || 'dry-run';
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const ledgerPath = join(OUTPUT_DIR, `migration-batch3-${mode}-${stamp}.json`);

type Task = { table: string; columns: string[]; condition: string; pk?: string };
const tasks: Task[] = [
  { table: 'stock_reconcile_checks', columns: ['created_at', 'updated_at', 'checked_at'], condition: `b.created_at >= '${CUTOFF}'` },
  { table: 'strategy_test_templates', columns: ['created_at', 'updated_at', 'last_run_at'], condition: '1=1' },
  { table: 'stock_check_latest', columns: ['created_at', 'updated_at'], condition: '1=1' },
  { table: 'watchlist', columns: ['params_refreshed_at'], condition: `b.params_refreshed_at >= '${CUTOFF}'` },
  { table: 'users', columns: ['updated_at', 'last_login_at'], condition: `b.updated_at >= '${CUTOFF}'` },
  { table: 'chat_conversations', columns: ['last_message_at'], condition: `b.last_message_at >= '${CUTOFF}'` },
  { table: 'stock_pool', columns: ['grid_monitor_at'], condition: `b.grid_monitor_at >= '${CUTOFF}'` },
  { table: 'ai_workflow_approvals', columns: ['created_at', 'updated_at', 'decided_at', 'expires_at'], condition: 'b.id >= 36' },
  { table: 'ai_workflow_versions', columns: ['published_at'], condition: 'b.id >= 46' },
];

function q(v: string) { return `\`${v.replace(/`/g, '``')}\``; }
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw; }

async function main() {
  const conn = await mysql.createConnection({ uri: CONFIG.databaseUrl, dateStrings: true });
  const report: any = { mode, backupDb: BACKUP_DB, startedAt: new Date().toISOString(), tasks: [] };
  const save = () => writeFileSync(ledgerPath, JSON.stringify(report, null, 2), 'utf8');
  try {
    const [dbRaw] = await conn.query('SELECT DATABASE() AS db');
    const sourceDb = rows(dbRaw)[0].db;
    for (const task of tasks) {
      const pk = task.pk || 'id';
      const s = `${q(sourceDb)}.${q(task.table)}`;
      const b = `${q(BACKUP_DB)}.${q(task.table)}`;
      const assignments = task.columns.map((column) => `s.${q(column)}=DATE_ADD(s.${q(column)}, INTERVAL 8 HOUR)`).join(', ');
      // NULL 保持 NULL；只要求非 NULL 旧值与备份一致，NULL 列不参与守卫。
      const guards = task.columns.map((column) => `(s.${q(column)} <=> b.${q(column)})`).join(' AND ');
      const comparisons = task.columns.map((column) => `SUM(CASE WHEN b.${q(column)} IS NOT NULL AND ${task.condition} THEN
          CASE WHEN s.${q(column)} <=> b.${q(column)} THEN 1
               WHEN s.${q(column)} <=> DATE_ADD(b.${q(column)}, INTERVAL 8 HOUR) THEN 2 ELSE 3 END ELSE 0 END) AS ${q(column)}`).join(', ');
      const [summaryRaw] = await conn.query(
        `SELECT COUNT(*) AS total, SUM(${task.condition}) AS eligible, ${comparisons}
           FROM ${s} s JOIN ${b} b ON b.${q(pk)}=s.${q(pk)}`,
      );
      const summary = rows(summaryRaw)[0];
      const item: any = { ...task, summary };
      report.tasks.push(item);
      console.log(`${task.table}: eligible=${summary.eligible} ` + task.columns.map((c) => `${c}[old=${summary[c] ? 'mixed' : ''}]`).join(' '));

      // 逐列统计 pending/shifted/unexpected，避免上面的组合状态不可读。
      item.columns = {};
      for (const column of task.columns) {
        const [statRaw] = await conn.query(
          `SELECT SUM(b.${q(column)} IS NOT NULL AND ${task.condition}) AS eligible_nonnull,
                  SUM(b.${q(column)} IS NOT NULL AND ${task.condition} AND s.${q(column)} <=> b.${q(column)}) AS pending_old,
                  SUM(b.${q(column)} IS NOT NULL AND ${task.condition} AND s.${q(column)} <=> DATE_ADD(b.${q(column)}, INTERVAL 8 HOUR)) AS shifted,
                  SUM(b.${q(column)} IS NOT NULL AND ${task.condition} AND NOT (s.${q(column)} <=> b.${q(column)}) AND NOT (s.${q(column)} <=> DATE_ADD(b.${q(column)}, INTERVAL 8 HOUR))) AS unexpected
             FROM ${s} s JOIN ${b} b ON b.${q(pk)}=s.${q(pk)}`,
        );
        const stat = rows(statRaw)[0];
        item.columns[column] = stat;
        console.log(`  ${column}: eligible=${stat.eligible_nonnull} pending=${stat.pending_old} shifted=${stat.shifted} unexpected=${stat.unexpected}`);
        if (Number(stat.unexpected) !== 0) throw new Error(`${task.table}.${column} 存在第三种值`);
        if (mode === 'verify' && Number(stat.pending_old) !== 0) throw new Error(`${task.table}.${column} 仍有 ${stat.pending_old} 行未迁移`);
        if (mode === 'verify' && Number(stat.shifted) !== Number(stat.eligible_nonnull)) throw new Error(`${task.table}.${column} shifted != eligible`);
      }

      if (mode === 'apply') {
        const [idRaw] = await conn.query(
          `SELECT s.${q(pk)} AS pk FROM ${s} s JOIN ${b} b ON b.${q(pk)}=s.${q(pk)}
            WHERE ${task.condition} AND ${guards} ORDER BY s.${q(pk)} LIMIT 2000`,
        );
        const ids = rows(idRaw).map((row) => row.pk);
        if (ids.length) {
          const [result]: any = await conn.query(
            `UPDATE ${s} s JOIN ${b} b ON b.${q(pk)}=s.${q(pk)}
                SET ${assignments}
              WHERE s.${q(pk)} IN (${ids.map(() => '?').join(',')}) AND ${task.condition} AND ${guards}`,
            ids,
          );
          item.affectedRows = result.affectedRows;
          console.log(`  updated_rows=${result.affectedRows}`);
        }
      }
      save();
    }
    report.ok = true;
    report.finishedAt = new Date().toISOString();
    save();
    console.log(`report=${ledgerPath}`);
  } catch (error: any) {
    report.ok = false;
    report.error = error?.message ?? String(error);
    save();
    console.error(`batch3 failed: ${report.error}`);
    process.exitCode = 1;
  } finally { await conn.end(); }
}
main();
