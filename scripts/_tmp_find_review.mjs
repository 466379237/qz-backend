import 'dotenv/config';
import mysql from 'mysql2/promise';

const url = process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms';
const conn = await mysql.createConnection(url);
const [users] = await conn.execute(`SELECT id, username FROM users WHERE username = 'ljc'`);
console.log('users:', JSON.stringify(users));
if (users.length) {
  const uid = users[0].id;
  const [reviews] = await conn.execute(
    `SELECT uuid, review_date, status FROM review_records WHERE user_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 5`,
    [uid]
  );
  console.log('reviews:', JSON.stringify(reviews));
}
await conn.end();
