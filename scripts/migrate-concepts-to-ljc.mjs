/**
 * 概念板块数据合并迁移：admin（测试账号）→ ljc（正式使用）
 *
 * 背景：ljc 账号 08-05 由 create-user-ljc-and-clone.mjs 克隆创建时，概念板块功能尚未上线
 * （克隆清单不含 concept_boards / concept_board_stocks）。此后每日热点同步一直落在 admin
 * 名下，导致 ljc 登录后概念列表"变少"。本脚本把 admin 的概念板块及成分股合并到 ljc 名下。
 *
 * 合并规则（幂等，可重复执行）：
 *   - ljc 名下已存在相同 board_code（非空）或相同 name 的概念 → 不重复建概念，
 *     仅合并成分股（按 concept_id + stock_code 去重，已存在跳过）
 *   - 否则 → 新建概念（新 uuid / user_id，其余字段原样含创建时间），并克隆全部成分股
 *   - 仅迁移 deleted_at IS NULL 的概念；admin 侧数据保留不动
 *
 * 用法：在 qz-backend 目录执行
 *   node scripts/migrate-concepts-to-ljc.mjs
 *
 * 依赖环境变量 DATABASE_URL（可读 .env）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';

const SOURCE_USERNAME = 'admin';
const TARGET_USERNAME = 'ljc';

/** 规范化写入值：undefined→null；非 Date 的对象/数组 JSON 序列化（避免 mysql2 展开数组） */
function normalizeSqlValue(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

/** 插入行（排除 id，重写 uuid），返回新 id */
async function insertRow(conn, table, row) {
  const newRow = { ...row };
  delete newRow.id;
  if ('uuid' in newRow) newRow.uuid = randomUUID();

  const cols = Object.keys(newRow);
  const placeholders = cols.map(() => '?').join(', ');
  const colList = cols.map((c) => `\`${c}\``).join(', ');
  const values = cols.map((c) => normalizeSqlValue(newRow[c]));

  const [result] = await conn.query(
    `INSERT INTO \`${table}\` (${colList}) VALUES (${placeholders})`,
    values
  );
  return result.insertId;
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
    // 1. 解析源/目标用户 id（按 username 查，避免硬编码 user_id）
    const [[sourceUser], [targetUser]] = await Promise.all([
      conn.query('SELECT id FROM users WHERE username = ? LIMIT 1', [SOURCE_USERNAME]),
      conn.query('SELECT id FROM users WHERE username = ? LIMIT 1', [TARGET_USERNAME]),
    ]);
    if (!sourceUser || !sourceUser.length) throw new Error(`源用户 ${SOURCE_USERNAME} 不存在`);
    if (!targetUser || !targetUser.length) throw new Error(`目标用户 ${TARGET_USERNAME} 不存在`);
    const sourceUserId = sourceUser[0].id;
    const targetUserId = targetUser[0].id;
    console.log(`源用户: ${SOURCE_USERNAME} (id=${sourceUserId}) → 目标用户: ${TARGET_USERNAME} (id=${targetUserId})`);

    // 2. 读取 admin 未删除的全部概念
    const [boards] = await conn.query(
      'SELECT * FROM concept_boards WHERE user_id = ? AND deleted_at IS NULL ORDER BY id',
      [sourceUserId]
    );
    if (!boards.length) {
      console.log('源用户无有效概念数据，无需迁移');
      return;
    }

    // 3. 读取 ljc 已有概念（构建 boardCode/name 索引，用于匹配合并）
    const [targetBoards] = await conn.query(
      'SELECT * FROM concept_boards WHERE user_id = ? AND deleted_at IS NULL',
      [targetUserId]
    );
    const targetByCode = new Map(); // board_code → 概念行
    const targetByName = new Map(); // name → 概念行
    for (const tb of targetBoards) {
      if (tb.board_code) targetByCode.set(tb.board_code, tb);
      targetByName.set(tb.name, tb);
    }

    let createdBoards = 0;
    let mergedBoards = 0;
    let insertedStocks = 0;
    let skippedStocks = 0;

    await conn.beginTransaction();

    for (const board of boards) {
      // 3.1 匹配目标侧已有概念：优先板块码，其次名称
      const matched =
        (board.board_code && targetByCode.get(board.board_code)) ||
        targetByName.get(board.name);

      let targetConceptId;
      if (matched) {
        targetConceptId = matched.id;
        mergedBoards += 1;
      } else {
        // 3.2 新建概念：新 uuid + 目标 user_id，其余字段（含创建/更新时间、备注）原样保留
        targetConceptId = await insertRow(conn, 'concept_boards', {
          ...board,
          user_id: targetUserId,
        });
        createdBoards += 1;
      }

      // 3.3 合并成分股：按 stock_code 去重（同一概念内）
      const [stocks] = await conn.query(
        'SELECT * FROM concept_board_stocks WHERE concept_id = ? ORDER BY id',
        [board.id]
      );
      if (stocks.length) {
        const [existingStocks] = await conn.query(
          'SELECT stock_code FROM concept_board_stocks WHERE concept_id = ?',
          [targetConceptId]
        );
        const existingCodes = new Set(existingStocks.map((s) => s.stock_code));

        for (const stock of stocks) {
          if (existingCodes.has(stock.stock_code)) {
            skippedStocks += 1;
            continue;
          }
          await insertRow(conn, 'concept_board_stocks', {
            ...stock,
            user_id: targetUserId,
            concept_id: targetConceptId,
          });
          existingCodes.add(stock.stock_code);
          insertedStocks += 1;
        }
      }
    }

    await conn.commit();
    console.log('迁移完成并已提交:');
    console.log(`  新建概念: ${createdBoards} 个`);
    console.log(`  合并概念: ${mergedBoards} 个（已存在，仅补成分股）`);
    console.log(`  新增成分股: ${insertedStocks} 条`);
    console.log(`  跳过成分股: ${skippedStocks} 条（目标侧已存在）`);

    // 4. 校验行数
    const [cnt] = await conn.query(
      `SELECT user_id, COUNT(*) AS cnt FROM concept_boards
         WHERE deleted_at IS NULL AND user_id IN (?, ?) GROUP BY user_id`,
      [sourceUserId, targetUserId]
    );
    for (const row of cnt) {
      console.log(`  concept_boards（未删）: user_id=${row.user_id} → ${row.cnt} 条`);
    }
    const [stockCnt] = await conn.query(
      `SELECT user_id, COUNT(*) AS cnt FROM concept_board_stocks
         WHERE user_id IN (?, ?) GROUP BY user_id`,
      [sourceUserId, targetUserId]
    );
    for (const row of stockCnt) {
      console.log(`  concept_board_stocks: user_id=${row.user_id} → ${row.cnt} 条`);
    }
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {
      /* ignore */
    }
    console.error('失败（已回滚）:', err.message);
    process.exit(1);
  } finally {
    await conn.end();
  }
}

main();
