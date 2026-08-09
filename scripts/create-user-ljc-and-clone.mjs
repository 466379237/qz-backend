/**
 * 创建正式账号 ljc/ljc123（SUPER_ADMIN），并以 admin（测试账号）的业务数据为基准克隆一份
 * 约定：admin = 测试（ADMIN，不可建号）；ljc = 正式使用（SUPER_ADMIN，可建号）
 * 全局共享表（字典/配置/行情/AI/模板）不复制
 *
 * 用法：在 qz-backend 目录执行
 *   node scripts/create-user-ljc-and-clone.mjs
 *
 * 依赖环境变量 DATABASE_URL（可读 .env）
 * 幂等：若 ljc 已存在则直接退出，避免重复克隆污染
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';

const SOURCE_USERNAME = 'admin';
const TARGET_USERNAME = 'ljc';
const TARGET_PASSWORD = 'ljc123';
const TARGET_DISPLAY_NAME = '正式使用';
const TARGET_ROLE = 'SUPER_ADMIN';

/** 需要按用户克隆的表（不含依赖子表，子表单独处理） */
const CLONE_TABLES = [
  'sms_records',
  'signals',
  'stock_pool',
  'stop_loss_configs',
  'stock_assessment_conditions',
  'stock_round_records',
  'stock_version_rounds',
  'trading_rounds',
  'trades',
  'holding_snapshots',
  'cleared_holdings_history',
  'review_records',
  'weekly_plans',
  'watchlist',
  'calendar_events',
];

/** 规范化写入值：undefined→null；非 Date 的对象/数组 JSON 序列化（避免 mysql2 展开数组） */
function normalizeSqlValue(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

/**
 * 克隆单表：排除 id，写入新 uuid + 新 user_id，返回旧 id → 新 id 映射
 * @param {import('mysql2/promise').Connection} conn
 * @param {string} table
 * @param {number} sourceUserId
 * @param {number} targetUserId
 * @param {(row: Record<string, any>) => Record<string, any>} [transform] 插入前改写行（如重映射外键）
 */
async function cloneTable(conn, table, sourceUserId, targetUserId, transform) {
  const [rows] = await conn.query(
    `SELECT * FROM \`${table}\` WHERE user_id = ? ORDER BY id`,
    [sourceUserId]
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    console.log(`  [${table}] 无数据，跳过`);
    return new Map();
  }

  const idMap = new Map();
  let inserted = 0;

  for (const row of rows) {
    const oldId = row.id;
    const newRow = { ...row };
    delete newRow.id;
    newRow.user_id = targetUserId;
    if ('uuid' in newRow) {
      newRow.uuid = randomUUID();
    }

    const finalRow = transform ? transform(newRow, oldId, idMap) : newRow;
    if (finalRow === null) continue;

    const cols = Object.keys(finalRow);
    const placeholders = cols.map(() => '?').join(', ');
    const colList = cols.map((c) => `\`${c}\``).join(', ');
    // mysql2 会把数组展开成多个占位符，JSON 列必须先 stringify
    const values = cols.map((c) => normalizeSqlValue(finalRow[c]));

    const [result] = await conn.query(
      `INSERT INTO \`${table}\` (${colList}) VALUES (${placeholders})`,
      values
    );
    idMap.set(oldId, result.insertId);
    inserted += 1;
  }

  console.log(`  [${table}] 克隆 ${inserted} 行`);
  return idMap;
}

/**
 * 克隆 review_holdings（无 user_id，靠 review_id 归属）
 */
async function cloneReviewHoldings(conn, reviewIdMap) {
  if (reviewIdMap.size === 0) {
    console.log('  [review_holdings] 无复盘映射，跳过');
    return;
  }

  const oldReviewIds = [...reviewIdMap.keys()];
  const placeholders = oldReviewIds.map(() => '?').join(',');
  const [rows] = await conn.query(
    `SELECT * FROM review_holdings WHERE review_id IN (${placeholders}) ORDER BY id`,
    oldReviewIds
  );

  if (!Array.isArray(rows) || rows.length === 0) {
    console.log('  [review_holdings] 无数据，跳过');
    return;
  }

  let inserted = 0;
  for (const row of rows) {
    const newReviewId = reviewIdMap.get(row.review_id);
    if (!newReviewId) continue;

    const newRow = { ...row };
    delete newRow.id;
    newRow.uuid = randomUUID();
    newRow.review_id = newReviewId;

    const cols = Object.keys(newRow);
    const ph = cols.map(() => '?').join(', ');
    const colList = cols.map((c) => `\`${c}\``).join(', ');
    const values = cols.map((c) => normalizeSqlValue(newRow[c]));

    await conn.query(`INSERT INTO review_holdings (${colList}) VALUES (${ph})`, values);
    inserted += 1;
  }
  console.log(`  [review_holdings] 克隆 ${inserted} 行`);
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL');
    process.exit(1);
  }

  const conn = await mysql.createConnection(databaseUrl);
  console.log('已连接数据库');

  try {
    // 1. 查源用户
    const [sourceRows] = await conn.query(
      'SELECT id, username FROM users WHERE username = ? LIMIT 1',
      [SOURCE_USERNAME]
    );
    if (!sourceRows.length) {
      throw new Error(`源用户 ${SOURCE_USERNAME} 不存在`);
    }
    const sourceUserId = sourceRows[0].id;
    console.log(`源用户: ${SOURCE_USERNAME} (id=${sourceUserId})`);

    // 2. 幂等：目标用户已存在则退出
    const [existing] = await conn.query(
      'SELECT id, username FROM users WHERE username = ? LIMIT 1',
      [TARGET_USERNAME]
    );
    if (existing.length) {
      console.error(
        `用户 ${TARGET_USERNAME} 已存在 (id=${existing[0].id})，为避免重复克隆，脚本退出。`
      );
      console.error('如需重新克隆，请先手动删除该用户及其业务数据。');
      process.exit(1);
    }

    // 3. 创建目标用户
    const passwordHash = await bcrypt.hash(TARGET_PASSWORD, 10);
    const [userResult] = await conn.query(
      `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NOW(), NOW())`,
      [randomUUID(), TARGET_USERNAME, passwordHash, TARGET_DISPLAY_NAME, TARGET_ROLE]
    );
    const targetUserId = userResult.insertId;
    console.log(`已创建用户: ${TARGET_USERNAME} (id=${targetUserId})`);

    await conn.beginTransaction();
    console.log('开始克隆业务数据...');

    // 4. 按依赖顺序克隆
    const smsIdMap = await cloneTable(conn, 'sms_records', sourceUserId, targetUserId);

    const signalIdMap = await cloneTable(
      conn,
      'signals',
      sourceUserId,
      targetUserId,
      (row) => {
        if (row.sms_record_id != null) {
          row.sms_record_id = smsIdMap.get(row.sms_record_id) ?? null;
          if (row.sms_record_id == null) {
            // sms 未复制到则跳过该信号（表要求 sms_record_id NOT NULL）
            return null;
          }
        }
        // related_trade_id 稍后无法反向映射，先置空
        row.related_trade_id = null;
        return row;
      }
    );

    await cloneTable(conn, 'stock_pool', sourceUserId, targetUserId);
    await cloneTable(conn, 'stop_loss_configs', sourceUserId, targetUserId);
    await cloneTable(conn, 'stock_assessment_conditions', sourceUserId, targetUserId);
    await cloneTable(conn, 'stock_round_records', sourceUserId, targetUserId);
    await cloneTable(conn, 'stock_version_rounds', sourceUserId, targetUserId);

    const roundIdMap = await cloneTable(conn, 'trading_rounds', sourceUserId, targetUserId);

    const tradeIdMap = await cloneTable(
      conn,
      'trades',
      sourceUserId,
      targetUserId,
      (row) => {
        if (row.round_id != null) {
          row.round_id = roundIdMap.get(row.round_id) ?? null;
        }
        if (row.sms_record_id != null) {
          row.sms_record_id = smsIdMap.get(row.sms_record_id) ?? null;
        }
        if (row.related_signal_id != null) {
          row.related_signal_id = signalIdMap.get(row.related_signal_id) ?? null;
        }
        return row;
      }
    );

    await cloneTable(conn, 'holding_snapshots', sourceUserId, targetUserId);
    await cloneTable(conn, 'cleared_holdings_history', sourceUserId, targetUserId);

    const reviewIdMap = await cloneTable(conn, 'review_records', sourceUserId, targetUserId);
    await cloneReviewHoldings(conn, reviewIdMap);

    await cloneTable(
      conn,
      'weekly_plans',
      sourceUserId,
      targetUserId,
      (row) => {
        if (row.executed_trade_id != null) {
          row.executed_trade_id = tradeIdMap.get(row.executed_trade_id) ?? null;
        }
        // 多天计划 group_id 为业务 UUID，两端可共用同一 UUID 字符串（各用户独立行）
        return row;
      }
    );

    await cloneTable(
      conn,
      'watchlist',
      sourceUserId,
      targetUserId,
      (row) => {
        if (row.source_signal_id != null) {
          row.source_signal_id = signalIdMap.get(row.source_signal_id) ?? null;
        }
        if (row.promoted_trade_id != null) {
          row.promoted_trade_id = tradeIdMap.get(row.promoted_trade_id) ?? null;
        }
        return row;
      }
    );

    await cloneTable(conn, 'calendar_events', sourceUserId, targetUserId);

    await conn.commit();
    console.log('克隆完成并已提交');

    // 5. 校验
    console.log('校验各表行数（admin vs ljc）:');
    for (const table of CLONE_TABLES) {
      const [cnt] = await conn.query(
        `SELECT
           SUM(user_id = ?) AS admin_cnt,
           SUM(user_id = ?) AS ljc_cnt
         FROM \`${table}\``,
        [sourceUserId, targetUserId]
      );
      console.log(
        `  ${table}: admin=${cnt[0].admin_cnt ?? 0}, ljc=${cnt[0].ljc_cnt ?? 0}`
      );
    }

    const [holdingCnt] = await conn.query(
      `SELECT
         (SELECT COUNT(*) FROM review_holdings rh
            JOIN review_records rr ON rh.review_id = rr.id WHERE rr.user_id = ?) AS admin_h,
         (SELECT COUNT(*) FROM review_holdings rh
            JOIN review_records rr ON rh.review_id = rr.id WHERE rr.user_id = ?) AS ljc_h`,
      [sourceUserId, targetUserId]
    );
    console.log(
      `  review_holdings: admin=${holdingCnt[0].admin_h}, ljc=${holdingCnt[0].ljc_h}`
    );

    // 登录密码自检
    const [ljcUser] = await conn.query(
      'SELECT password_hash FROM users WHERE id = ?',
      [targetUserId]
    );
    const ok = await bcrypt.compare(TARGET_PASSWORD, ljcUser[0].password_hash);
    console.log(`密码校验 ljc/ljc123: ${ok ? '通过' : '失败'}`);
    console.log(`完成。可用 ${TARGET_USERNAME}/${TARGET_PASSWORD} 登录。`);
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {
      /* ignore */
    }
    console.error('失败:', err.message);
    process.exit(1);
  } finally {
    await conn.end();
  }
}

main();
