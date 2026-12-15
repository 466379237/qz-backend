/** 只读：统计同时有 created_at/updated_at 的表在可信备份中的时间差，辅助识别写入路径。 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

const BACKUP = 'stock_sms_tz_backup_20261215T024254';
const OUT = resolve(process.cwd(), '../.trae/acceptance-logs/timezone-unification/timezone-pair-audit.json');
function q(v: string) { return `\`${v.replace(/`/g, '``')}\``; }
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw; }

async function main() {
  const conn = await mysql.createConnection({ uri: CONFIG.databaseUrl, dateStrings: true });
  try {
    const [tablesRaw] = await conn.query(
      `SELECT TABLE_NAME FROM information_schema.TABLES
        WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME`, [BACKUP],
    );
    const output: any[] = [];
    for (const { TABLE_NAME: table } of rows(tablesRaw)) {
      if (/_bak_|_backup_/.test(table)) continue;
      const [colsRaw] = await conn.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME IN ('id','created_at','updated_at','deleted_at')`,
        [BACKUP, table],
      );
      const cols = new Set(rows(colsRaw).map((row) => row.COLUMN_NAME));
      if (!cols.has('id') || !cols.has('created_at')) continue;
      const updated = cols.has('updated_at') ? `SUM(TIMESTAMPDIFF(HOUR, created_at, updated_at)=8) AS created_8h_behind_updated,
             SUM(TIMESTAMPDIFF(HOUR, created_at, updated_at)=0) AS created_same_updated,
             SUM(updated_at IS NOT NULL) AS updated_nonnull` : 'NULL AS created_8h_behind_updated, NULL AS created_same_updated, 0 AS updated_nonnull';
      const [statRaw] = await conn.query(
        `SELECT COUNT(*) AS total,
                SUM(created_at >= '2026-11-30 09:20:18') AS after_switch_window,
                ${updated}
           FROM ${q(BACKUP)}.${q(table)}`,
      );
      output.push({ table, ...rows(statRaw)[0] });
    }
    writeFileSync(OUT, JSON.stringify({ backup: BACKUP, generatedAt: new Date().toISOString(), tables: output }, null, 2), 'utf8');
    for (const row of output) {
      if (Number(row.updated_nonnull) > 0 && (Number(row.created_8h_behind_updated) > 0 || Number(row.after_switch_window) > 0)) {
        console.log(`${row.table}: total=${row.total} after=${row.after_switch_window} created_8h_behind_updated=${row.created_8h_behind_updated}/${row.updated_nonnull} same=${row.created_same_updated}`);
      }
    }
    console.log(`out=${OUT}`);
  } finally { await conn.end(); }
}
main().catch((error) => { console.error(error?.message ?? error); process.exitCode = 1; });
