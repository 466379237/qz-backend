/** 第四批：高置信配置更新与真实删除时间；只更新满足条件的行。 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

const BACKUP = 'stock_sms_tz_backup_20261215T033139';
const OUT = resolve(process.cwd(), '../.trae/acceptance-logs/timezone-unification');
const CUTOFF = "2026-11-30 09:20:18";
const SEED_START = '2026-12-04 14:03:00';
const SEED_END = '2026-12-04 14:04:00';

const updatedCondition = `b.updated_at >= '${CUTOFF}'
  AND b.updated_at > DATE_ADD(b.created_at, INTERVAL 1 MINUTE)
  AND b.updated_at NOT BETWEEN '${SEED_START}' AND '${SEED_END}'`;

type Task = { table: string; columns: string[]; condition: string };
const tasks: Task[] = [
  { table: 'sys_configs', columns: ['updated_at'], condition: updatedCondition },
  { table: 'ai_models', columns: ['updated_at'], condition: updatedCondition },
  { table: 'ai_workflows', columns: ['updated_at'], condition: updatedCondition },
  { table: 'channel_stocks', columns: ['deleted_at', 'updated_at'], condition: `b.deleted_at >= '${CUTOFF}'` },
  { table: 'intraday_t_records', columns: ['deleted_at', 'updated_at'], condition: `b.deleted_at >= '${CUTOFF}'` },
  { table: 'review_records', columns: ['deleted_at', 'updated_at'], condition: `b.deleted_at >= '${CUTOFF}'` },
  { table: 'strategies', columns: ['deleted_at', 'updated_at'], condition: `b.deleted_at >= '${CUTOFF}'` },
];
const mode = process.argv[2] || 'dry-run';
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const ledger = join(OUT, `migration-batch4-${mode}-${stamp}.json`);
function q(v: string) { return `\`${v.replace(/`/g, '``')}\``; }
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw; }

async function main() {
  const conn = await mysql.createConnection({ uri: CONFIG.databaseUrl, dateStrings: true });
  const report: any = { mode, backup: BACKUP, tasks: [] };
  try {
    const [dbRaw] = await conn.query('SELECT DATABASE() AS db');
    const db = rows(dbRaw)[0].db;
    for (const task of tasks) {
      const s = `${q(db)}.${q(task.table)}`;
      const b = `${q(BACKUP)}.${q(task.table)}`;
      for (const column of task.columns) {
        const [statRaw] = await conn.query(
          `SELECT COUNT(*) AS eligible,
                  SUM(s.${q(column)} <=> b.${q(column)}) AS pending,
                  SUM(s.${q(column)} <=> DATE_ADD(b.${q(column)}, INTERVAL 8 HOUR)) AS shifted,
                  SUM(NOT (s.${q(column)} <=> b.${q(column)}) AND NOT (s.${q(column)} <=> DATE_ADD(b.${q(column)}, INTERVAL 8 HOUR))) AS unexpected
             FROM ${s} s JOIN ${b} b ON b.id=s.id
            WHERE ${task.condition} AND b.${q(column)} IS NOT NULL`,
        );
        const stat = rows(statRaw)[0];
        report.tasks.push({ table: task.table, column, ...stat });
        console.log(`${task.table}.${column}: eligible=${stat.eligible} pending=${stat.pending} shifted=${stat.shifted} unexpected=${stat.unexpected}`);
        if (Number(stat.unexpected) !== 0) throw new Error(`${task.table}.${column} 存在第三种值，停止`);
        if (mode === 'verify' && Number(stat.pending) !== 0) throw new Error(`${task.table}.${column} 未全部迁移`);
        if (mode === 'verify' && Number(stat.shifted) !== Number(stat.eligible)) throw new Error(`${task.table}.${column} shifted != eligible`);
      }
      if (mode === 'apply') {
        const assignments = task.columns.map((column) => `s.${q(column)}=DATE_ADD(s.${q(column)}, INTERVAL 8 HOUR)`).join(', ');
        const guards = task.columns.map((column) => `(s.${q(column)} <=> b.${q(column)} OR b.${q(column)} IS NULL)`).join(' AND ');
        const [result]: any = await conn.query(
          `UPDATE ${s} s JOIN ${b} b ON b.id=s.id
              SET ${assignments}
            WHERE ${task.condition} AND ${guards}`,
        );
        console.log(`  affected_rows=${result.affectedRows}`);
      }
    }
    report.ok = true;
    writeFileSync(ledger, JSON.stringify(report, null, 2), 'utf8');
    console.log(`report=${ledger}`);
  } catch (error: any) {
    report.ok = false;
    report.error = error?.message ?? String(error);
    writeFileSync(ledger, JSON.stringify(report, null, 2), 'utf8');
    console.error(`batch4 failed: ${report.error}`);
    process.exitCode = 1;
  } finally { await conn.end(); }
}
main();
