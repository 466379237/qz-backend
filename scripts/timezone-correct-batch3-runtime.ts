/**
 * 纠正第三批中“新代码运行时已写北京、又被 +8”的少量行。
 * 判定：033139 基线与 024254 原始备份不同，说明它在两次备份之间被运行时改写；
 * 仅当当前值=033139+8 时，把该列精确恢复为 033139 的值。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

const BEFORE = 'stock_sms_tz_backup_20261215T024254';
const BASE = 'stock_sms_tz_backup_20261215T033139';
const tasks: Array<{ table: string; columns: string[] }> = [
  { table: 'stock_reconcile_checks', columns: ['created_at', 'updated_at', 'checked_at'] },
  { table: 'strategy_test_templates', columns: ['created_at', 'updated_at', 'last_run_at'] },
  { table: 'stock_check_latest', columns: ['created_at', 'updated_at'] },
  { table: 'watchlist', columns: ['params_refreshed_at'] },
  { table: 'users', columns: ['updated_at', 'last_login_at'] },
  { table: 'chat_conversations', columns: ['last_message_at'] },
  { table: 'stock_pool', columns: ['grid_monitor_at'] },
  { table: 'ai_workflow_approvals', columns: ['created_at', 'updated_at', 'decided_at', 'expires_at'] },
  { table: 'ai_workflow_versions', columns: ['published_at'] },
];
const mode = process.argv[2] || 'dry-run';
function q(v: string) { return `\`${v.replace(/`/g, '``')}\``; }
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw; }

async function main() {
  const conn = await mysql.createConnection({ uri: CONFIG.databaseUrl, dateStrings: true });
  try {
    const [dbRaw] = await conn.query('SELECT DATABASE() AS db');
    const db = rows(dbRaw)[0].db;
    for (const task of tasks) {
      for (const column of task.columns) {
        const [countRaw] = await conn.query(
          `SELECT COUNT(*) AS n
             FROM ${q(db)}.${q(task.table)} s
             JOIN ${q(BASE)}.${q(task.table)} b ON b.id=s.id
             JOIN ${q(BEFORE)}.${q(task.table)} old ON old.id=s.id
            WHERE NOT (b.${q(column)} <=> old.${q(column)})
              AND b.${q(column)} IS NOT NULL
              AND s.${q(column)} <=> DATE_ADD(b.${q(column)}, INTERVAL 8 HOUR)`,
        );
        const n = Number(rows(countRaw)[0].n);
        if (!n) continue;
        console.log(`${task.table}.${column}: runtime_changed_then_shifted=${n}`);
        if (mode === 'apply') {
          const [result]: any = await conn.query(
            `UPDATE ${q(db)}.${q(task.table)} s
               JOIN ${q(BASE)}.${q(task.table)} b ON b.id=s.id
               JOIN ${q(BEFORE)}.${q(task.table)} old ON old.id=s.id
               SET s.${q(column)}=b.${q(column)}
             WHERE NOT (b.${q(column)} <=> old.${q(column)})
               AND b.${q(column)} IS NOT NULL
               AND s.${q(column)} <=> DATE_ADD(b.${q(column)}, INTERVAL 8 HOUR)`,
          );
          console.log(`  restored=${result.affectedRows}`);
        }
      }
    }
    console.log(`correction ${mode} done`);
  } finally { await conn.end(); }
}
main().catch((error) => { console.error(error?.message ?? error); process.exitCode = 1; });
