/**
 * 修复数据库中双重编码的中文数据
 * 
 * 问题原因：MySQL 连接未指定 charset（默认使用 latin1），
 * 导致 UTF-8 字节被当作 Latin-1 字符存储，形成双重编码。
 * 
 * 修复原理：
 * 原始数据 "管理员" → UTF-8 字节 E7 AE A1 ...
 * 错误存储 → 被当作 latin1 转换为 utf8mb4 → 存储了 "ç®¡ç†å'˜"
 * 修复过程 → 读取 "ç®¡ç†å'˜"，按 latin1 解码得到原始 UTF-8 字节，再按 utf8 解码
 */

import mysql from 'mysql2/promise';
import 'dotenv/config';

const DATABASE_URL = process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms';

async function fixEncoding() {
  console.log('连接数据库...');
  
  // 关键：使用 utf8mb4 连接 charset
  const connection = await mysql.createConnection({
    uri: DATABASE_URL,
    charset: 'utf8mb4',
  });
  
  console.log('已连接，查询 users 表中的中文数据...');
  
  // 查询所有用户
  const [rows] = await connection.execute(
    'SELECT id, username, display_name, HEX(display_name) as hex_val FROM users'
  );
  
  for (const row of rows) {
    console.log(`\n用户 #${row.id} (${row.username}):`);
    console.log(`  当前 display_name: "${row.display_name}"`);
    console.log(`  当前 HEX: ${row.hex_val}`);
    
    // 判断是否乱码：正确的中文 UTF-8 HEX 以 E 开头（如 E7AEA1...）
    const isGarbled = row.hex_val && !row.hex_val.startsWith('E');
    
    if (isGarbled) {
      console.log(`  ⚠️  检测到乱码，尝试修复...`);
      
      // 修复双重编码：把当前的 utf8mb4 字符串当作 latin1 解码，再转为 utf8mb4
      await connection.execute(
        `UPDATE users SET display_name = CONVERT(CAST(CONVERT(display_name USING latin1) AS BINARY) USING utf8mb4) WHERE id = ?`,
        [row.id]
      );
      
      // 验证修复结果
      const [updated] = await connection.execute(
        'SELECT display_name, HEX(display_name) as hex_val FROM users WHERE id = ?',
        [row.id]
      );
      console.log(`  ✅ 修复后 display_name: "${updated[0].display_name}"`);
      console.log(`  ✅ 修复后 HEX: ${updated[0].hex_val}`);
    } else {
      console.log(`  ✅ 数据正常，无需修复`);
    }
  }
  
  await connection.end();
  console.log('\n修复完成！');
}

fixEncoding().catch(err => {
  console.error('修复失败:', err);
  process.exit(1);
});
