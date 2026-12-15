/**
 * 时区迁移前的独立影子备份
 *
 * 通过项目现有 DATABASE_URL 建立已认证连接，不把密码放到命令行。
 * 新建独立 schema，并使用 CREATE TABLE LIKE + INSERT SELECT 复制全部基表；
 * 不修改源表、不 DROP 备份，也不打印连接凭据。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONFIG } from '../src/config/index.js';

const outputDir = resolve(process.cwd(), '../.trae/acceptance-logs/timezone-unification');

function quote(value: string): string {
  return `\`${value.replace(/`/g, '``')}\``;
}

function rows(raw: any): any[] {
  return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
}

async function main(): Promise<void> {
  const connection = await mysql.createConnection(CONFIG.databaseUrl);
  const progressPath = join(outputDir, 'shadow-backup-latest.json');
  let backupDatabase = '';
  const startedAt = new Date().toISOString();
  const tables: Array<{ table: string; sourceRows: number; backupRows: number; status: string }> = [];

  const save = (status: string) => {
    writeFileSync(progressPath, JSON.stringify({ startedAt, updatedAt: new Date().toISOString(), status, backupDatabase, tables }, null, 2), 'utf8');
  };

  try {
    const [dbRows] = await connection.query('SELECT DATABASE() AS db_name');
    const sourceDatabase = rows(dbRows)[0].db_name as string;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    backupDatabase = `${sourceDatabase}_tz_backup_${stamp}`;

    const [existing] = await connection.query(
      'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
      [backupDatabase],
    );
    if (rows(existing).length) throw new Error(`备份库已存在，拒绝覆盖: ${backupDatabase}`);

    await connection.query(`CREATE DATABASE ${quote(backupDatabase)} CHARACTER SET utf8mb4`);
    save('RUNNING');

    const [tableRaw] = await connection.query(
      `SELECT TABLE_NAME FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`,
      [sourceDatabase],
    );
    const tableNames = rows(tableRaw).map((row: any) => row.TABLE_NAME as string);

    for (const table of tableNames) {
      await connection.query(`CREATE TABLE ${quote(backupDatabase)}.${quote(table)} LIKE ${quote(sourceDatabase)}.${quote(table)}`);

      const [columnRaw] = await connection.query(
        `SELECT COLUMN_NAME, DATA_TYPE, EXTRA, GENERATION_EXPRESSION FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
        [sourceDatabase, table],
      );
      const writableColumns = rows(columnRaw)
        // DEFAULT_GENERATED 也包含 GENERATED 字样，不能据此排除；只有表达式生成列无需/禁止显式插入。
        .filter((column: any) => !column.GENERATION_EXPRESSION);
      const insertColumns = writableColumns.map((column: any) => quote(column.COLUMN_NAME));
      const columnList = insertColumns.join(', ');

      await connection.query(
        `INSERT INTO ${quote(backupDatabase)}.${quote(table)} (${columnList})
         SELECT ${columnList} FROM ${quote(sourceDatabase)}.${quote(table)}`,
      );

      const [countRaw] = await connection.query(
        `SELECT (SELECT COUNT(*) FROM ${quote(sourceDatabase)}.${quote(table)}) AS source_rows,
                (SELECT COUNT(*) FROM ${quote(backupDatabase)}.${quote(table)}) AS backup_rows`,
      );
      // 上面的 COUNT 子查询没有 FROM 别名，仅用于行数；字段对账 SQL 单独使用 s/b 别名。
      const count = rows(countRaw)[0];
      const sourceRows = Number(count.source_rows);
      const backupRows = Number(count.backup_rows);
      if (sourceRows !== backupRows) throw new Error(`${table} 行数不一致: source=${sourceRows}, backup=${backupRows}`);

      // 行数不足以防 DEFAULT_CURRENT_TIMESTAMP 漏列；必须逐列比较全部可插入字段。
      const differenceCondition = writableColumns
        .map((column: any) => {
          const name = quote(column.COLUMN_NAME);
          if (column.DATA_TYPE === 'json') {
            // JSON 二进制编码/键顺序可能不同，按规范化后的 JSON 语义比较。
            return `NOT (JSON_EXTRACT(s.${name}, '$') <=> JSON_EXTRACT(b.${name}, '$'))`;
          }
          return `NOT (s.${name} <=> b.${name})`;
        })
        .join(' OR ');
      const [keyRaw] = await connection.query(
        `SELECT COLUMN_NAME FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY'
          ORDER BY SEQ_IN_INDEX`,
        [sourceDatabase, table],
      );
      const primaryColumns = rows(keyRaw).map((column: any) => quote(column.COLUMN_NAME));
      let diffCount = 0;
      let verification = 'row_by_row';
      if (!primaryColumns.length) {
        // 仅无主键的历史备份表允许聚合校验；业务目标表必须有主键并逐行比较。
        verification = 'count_only_no_primary_key';
      } else {
        const joinCondition = primaryColumns
          .map((column) => `b.${column} = s.${column}`)
          .join(' AND ');
        const [diffRaw] = await connection.query(
          `SELECT COUNT(*) AS diff_count
             FROM ${quote(sourceDatabase)}.${quote(table)} s
             JOIN ${quote(backupDatabase)}.${quote(table)} b ON ${joinCondition}
            WHERE ${differenceCondition || '1=0'}`,
        );
        diffCount = Number(rows(diffRaw)[0].diff_count);
        if (diffCount !== 0) throw new Error(`${table} 有 ${diffCount} 行字段值与源表不一致`);
      }

      tables.push({ table, sourceRows, backupRows, diffRows: diffCount, verification, status: 'SUCCESS' });
      save('RUNNING');
      console.log(`backup ok ${table}: ${sourceRows}`);
    }

    save('SUCCESS');
    console.log(JSON.stringify({ ok: true, backupDatabase, tableCount: tables.length, rows: tables.reduce((sum, item) => sum + item.backupRows, 0), progressPath }, null, 2));
  } catch (error: any) {
    save('FAILED');
    console.error(`shadow backup failed: ${error?.message ?? error}`);
    process.exitCode = 1;
  } finally {
    await connection.end();
  }
}

main();
