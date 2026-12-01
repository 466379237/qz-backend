import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import * as schema from '../db/schema.js';
import { CONFIG } from './index.js';
import { logger } from '../utils/logger.js';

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
     * 时间口径统一走 UTC。
     *
     * drizzle 的 datetime 列写入时按 toISOString（UTC）落库，而 DB 侧
     * DEFAULT CURRENT_TIMESTAMP 用的是会话时区（本地 +08），同一列里会混着两种口径。
     * 这里把每个新连接的会话时区切成 UTC，让 DB 默认值也写 UTC。
     *
     * 注意：不要给连接加 timezone:'Z' —— 那会让 DATE 列的参数（如交易日）按 UTC 格式化，
     * 本地零点会变成前一天 16:00，交易日整体前移一天。会话时区对 DATETIME/DATE 字面量无影响。
     */
    pool.on('connection', (connection) => {
      connection.query("SET time_zone = '+00:00'");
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
