import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import * as schema from '../db/schema.js';
import { CONFIG } from './index.js';
import { logger } from '../utils/logger.js';
import '../config/timezone.js';

/**
 * Drizzle ORM 数据库连接
 * 创建 MySQL 连接池并导出 drizzle 实例
 */
type Db = MySql2Database<typeof schema> & { $client: mysql.Pool };
let db: Db;

/**
 * 初始化数据库连接
 */
export async function initDatabase() {
  try {
    const pool = mysql.createPool({
      uri: CONFIG.databaseUrl,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      charset: 'utf8mb4', // 显式指定连接字符集，避免因MySQL默认连接编码(latin1)导致中文字符乱码
    });
    /**
     * DATETIME 字面值与 DB 默认时间统一为北京时间。
     *
     * ORM 的 Date 模式 DATETIME 已在 db/beijing-datetime.ts 显式按 +08 编解码；
     * 这里再把 MySQL 会话切到 +08，保证 NOW()/CURDATE()/CURRENT_TIMESTAMP 同口径。
     * DATE 日历日仍按字符串使用，不能在业务层额外加 8 小时。
     */
    pool.on('connection', (connection) => {
      connection.query("SET time_zone = '+08:00'");
    });

    db = drizzle(pool, { schema, mode: 'default' });
    logger.info('数据库连接已建立');
    return db;
  } catch (error) {
    logger.error('数据库连接失败:', error);
    throw error;
  }
}

/**
 * 获取数据库实例
 * 如果没有初始化则自动初始化
 */
export function getDb() {
  if (!db) {
    throw new Error('数据库未初始化，请先调用 initDatabase()');
  }
  return db;
}

export { mysql };
