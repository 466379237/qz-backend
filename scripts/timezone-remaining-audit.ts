/** 只读：列出当前仍非空的 DATETIME 列及范围，供后续分批裁决。 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

const OUT = resolve(process.cwd(), '../.trae/acceptance-logs/timezone-unification/timezone-remaining-columns.md');
function q(v: string) { return `\`${v.replace(/`/g, '``')}\``; }
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw; }

async function main() {
  const conn = await mysql.createConnection({ uri: CONFIG.databaseUrl, dateStrings: true });
  try {
    const [dbRaw] = await conn.query('SELECT DATABASE() AS db');
    const db = rows(dbRaw)[0].db;
    const [colsRaw] = await conn.query(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA=? AND DATA_TYPE='datetime' ORDER BY TABLE_NAME, ORDINAL_POSITION`, [db],
    );
    const lines = ['# 当前仍有数据的 DATETIME 列（只读）', '', '> 不代表都需要迁移；DATE 列不在此清单。', '', '| 表.列 | 非空数 | 最小值 | 最大值 |', '|---|---:|---|---|'];
    let columns = 0;
    let values = 0;
    for (const col of rows(colsRaw)) {
      const table = col.TABLE_NAME;
      const name = col.COLUMN_NAME;
      const fsp = /\((\d+)\)/.exec(col.COLUMN_TYPE)?.[1];
      const fmt = fsp ? '%Y-%m-%d %H:%i:%s.%f' : '%Y-%m-%d %H:%i:%s';
      try {
        const [statRaw] = await conn.query(
          `SELECT COUNT(${q(name)}) AS n, DATE_FORMAT(MIN(${q(name)}), '${fmt}') AS mn, DATE_FORMAT(MAX(${q(name)}), '${fmt}') AS mx
             FROM ${q(db)}.${q(table)}`,
        );
        const stat = rows(statRaw)[0];
        if (Number(stat.n) > 0) {
          columns += 1;
          values += Number(stat.n);
          lines.push(`| ${table}.${name} | ${stat.n} | ${stat.mn} | ${stat.mx} |`);
        }
      } catch (error: any) {
        lines.push(`| ${table}.${name} | ERROR | ${error?.message ?? error} | |`);
      }
    }
    lines.splice(2, 0, `当前非空 DATETIME 列：**${columns}**；非空值约 **${values}**。`);
    writeFileSync(OUT, lines.join('\n'), 'utf8');
    console.log(JSON.stringify({ columns, values, out: OUT }, null, 2));
  } finally { await conn.end(); }
}
main().catch((error) => { console.error(error?.message ?? error); process.exitCode = 1; });
