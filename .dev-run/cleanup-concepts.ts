/** 临时：检查/清理测试用户遗留的概念板块数据（不入库） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

async function main() {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [boards] = await conn.query<any>('SELECT id, user_id, name, board_code, created_at FROM concept_boards WHERE user_id = ? ORDER BY id', [170]);
  const [members] = await conn.query<any>('SELECT COUNT(*) c FROM concept_board_stocks WHERE user_id = ?', [170]);
  console.log('boards=', JSON.stringify(boards));
  console.log('members=', JSON.stringify(members));
  if (process.argv.includes('--delete')) {
    await conn.execute('DELETE FROM concept_board_stocks WHERE user_id = ?', [170]);
    await conn.execute('DELETE FROM concept_boards WHERE user_id = ?', [170]);
    const [afterB] = await conn.query<any>('SELECT COUNT(*) c FROM concept_boards WHERE user_id = ?', [170]);
    const [afterM] = await conn.query<any>('SELECT COUNT(*) c FROM concept_board_stocks WHERE user_id = ?', [170]);
    console.log('after=', JSON.stringify({ boards: afterB, members: afterM }));
  }
  await conn.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
