/**
 * 一次性脚本：为渠道商（channel id=4「早盘之星」）批量添加股票
 * 运行：node scripts/add-channel-stocks.mjs
 *
 * 说明：
 * - 已存在的股票（同渠道同代码未删除）自动跳过
 * - 新股票仅写 channel_stocks，不纳入关注列表（synced_at 保持 NULL）
 * - 全部插入完成后触碰 channels.updated_at，保证前端列表排序刷新
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';

const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';
const conn = await mysql.createConnection({ uri: databaseUrl, charset: 'utf8mb4' });

// 渠道商 ID 与所属用户（从 channels 表校验）
const CHANNEL_ID = 4;

// 待添加股票（代码 / 官方名称）
const STOCKS = [
  { code: '605499', name: '东鹏饮料' }, // 用户口述：东鹏特饮
  { code: '600967', name: '内蒙一机' },
  { code: '601890', name: '亚星锚链' },
  { code: '601336', name: '新华保险' },
  { code: '002557', name: '洽洽食品' }, // 已存在，预期跳过
  { code: '600030', name: '中信证券' },
  { code: '600150', name: '中国船舶' }, // 用户口述：中国传播
  { code: '002517', name: '恺英网络' }, // 用户口述：凯英网络
  { code: '601288', name: '农业银行' },
];

try {
  // 1. 校验渠道商存在并取 user_id
  const [channels] = await conn.query(
    'SELECT id, user_id, name FROM channels WHERE id = ? AND deleted_at IS NULL LIMIT 1',
    [CHANNEL_ID],
  );
  if (!channels.length) {
    console.error(`✘ 渠道商 id=${CHANNEL_ID} 不存在或已删除`);
    process.exit(1);
  }
  const { user_id: userId, name: channelName } = channels[0];
  console.log(`✔ 渠道商：${channelName}（id=${CHANNEL_ID}, user_id=${userId}）\n`);

  let added = 0;
  let skipped = 0;

  for (const s of STOCKS) {
    // 2. 查重：同渠道同代码未删除
    const [dups] = await conn.query(
      `SELECT id, stock_name FROM channel_stocks
       WHERE channel_id = ? AND user_id = ? AND stock_code = ? AND deleted_at IS NULL
       LIMIT 1`,
      [CHANNEL_ID, userId, s.code],
    );
    if (dups.length) {
      console.log(`- 跳过 ${s.code} ${s.name}：已存在（${dups[0].stock_name}）`);
      skipped += 1;
      continue;
    }

    // 3. 插入新股票（建议区间/仓位/备注留空，不纳入关注）
    await conn.query(
      `INSERT INTO channel_stocks
         (uuid, channel_id, user_id, stock_code, stock_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NOW(), NOW())`,
      [randomUUID(), CHANNEL_ID, userId, s.code, s.name],
    );
    console.log(`✔ 已添加 ${s.code} ${s.name}`);
    added += 1;
  }

  // 4. 触碰渠道商 updated_at（对齐 service.addStock 行为，保证列表按更新时间排序）
  await conn.query('UPDATE channels SET updated_at = NOW() WHERE id = ?', [CHANNEL_ID]);

  console.log(`\n完成：新增 ${added} 只，跳过 ${skipped} 只（已存在）`);
} finally {
  await conn.end();
}
