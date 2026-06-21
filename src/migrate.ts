import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from './config/index.js';
import { logger } from './utils/logger.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 数据库迁移脚本
 * 执行 migrations/ 目录下的SQL文件
 */
async function runMigrations() {
  logger.info('开始执行数据库迁移...');

  try {
    const connection = await mysql.createConnection(CONFIG.databaseUrl);
    logger.info('已连接到数据库');

    // 执行初始化迁移
    const initSql = readFileSync(join(__dirname, '..', 'migrations', '001Init.sql'), 'utf-8');
    const initStatements = initSql
      .split(';')
      .map(s => s.trim())
      .filter(s => s.length > 0 && !s.startsWith('--'));

    for (const stmt of initStatements) {
      await connection.execute(stmt);
    }
    logger.info('001Init.sql 迁移完成');

    // 执行 v1.1 增量迁移
    try {
      const v11Sql = readFileSync(join(__dirname, '..', 'migrations', '002V1_1Addons.sql'), 'utf-8');
      const v11Statements = v11Sql
        .split(';')
        .map(s => s.trim())
        .filter(s => s.length > 0 && !s.startsWith('--'));

      for (const stmt of v11Statements) {
        await connection.execute(stmt);
      }
      logger.info('002V1_1Addons.sql 迁移完成');
    } catch {
      logger.warn('v1.1 迁移文件不存在或执行失败，跳过');
    }

    await connection.end();
    logger.info('数据库迁移全部完成');
  } catch (error) {
    logger.error('数据库迁移失败:', error);
    process.exit(1);
  }
}

runMigrations();
