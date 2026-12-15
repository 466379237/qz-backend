/** 只读统计：2026-11-30 09:20:18 后、本次新代码启动前的系统默认时间候选行。 */
import 'dotenv/config';
import '../src/config/timezone.js';
import mysql from 'mysql2/promise';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

const START = '2026-11-30 09:20:18';
const END = '2026-12-15 10:56:00';
const OUT = resolve(process.cwd(), '../.trae/acceptance-logs/timezone-unification/timezone-second-batch-candidates.json');

function q(v: string) { return `\`${v.replace(/`/g, '``')}\``; }
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw; }

async function main() {
  const conn = await mysql.createConnection({ uri: CONFIG.databaseUrl, dateStrings: true });
  try {
    const [dbRaw] = await conn.query('SELECT DATABASE() AS db');
    const db = rows(dbRaw)[0].db;
    const [colsRaw] = await conn.query(
      `SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA=? AND DATA_TYPE='datetime'
          AND COLUMN_NAME IN ('created_at','updated_at','deleted_at')
        ORDER BY TABLE_NAME, COLUMN_NAME`, [db],
    );
    const result: any[] = [];
    for (const col of rows(colsRaw)) {
      const table = col.TABLE_NAME;
      const name = col.COLUMN_NAME;
      if (/_bak_|_backup_/.test(table)) continue;
      try {
        const [statRaw] = await conn.query(
          `SELECT COUNT(*) AS total,
                  SUM(${q(name)} >= ? AND ${q(name)} < ?) AS candidate_rows,
                  DATE_FORMAT(MIN(${q(name)}), '%Y-%m-%d %H:%i:%s') AS min_value,
                  DATE_FORMAT(MAX(${q(name)}), '%Y-%m-%d %H:%i:%s') AS max_value
             FROM ${q(db)}.${q(table)}`,
          [START, END],
        );
        const stat = rows(statRaw)[0];
        result.push({ table, column: name, ...stat });
      } catch (error: any) {
        result.push({ table, column: name, error: error?.message ?? String(error) });
      }
    }
    const candidate = result.filter((row) => Number(row.candidate_rows) > 0);
    const summary = {
      start: START,
      endExclusive: END,
      columnsWithCandidates: candidate.length,
      candidateRows: candidate.reduce((sum, row) => sum + Number(row.candidate_rows ?? 0), 0),
      totalRows: result.reduce((sum, row) => sum + Number(row.total ?? 0), 0),
    };
    writeFileSync(OUT, JSON.stringify({ summary, columns: result }, null, 2), 'utf8');
    console.log(JSON.stringify({ ...summary, out: OUT }, null, 2));
    for (const row of candidate) console.log(`${row.table}.${row.column}: ${row.candidate_rows}`);
  } finally {
    await conn.end();
  }
}
main().catch((error) => { console.error(error?.message ?? error); process.exitCode = 1; });
