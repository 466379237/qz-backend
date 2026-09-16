import mysql from 'mysql2/promise';

const pool = mysql.createPool({ uri: 'mysql://root:password@localhost:3306/stock_sms', connectionLimit: 1 });

// 看 users 真实列名
const [cols] = await pool.query(`SHOW COLUMNS FROM users`);
console.log('=== users 列 ===');
console.log(JSON.stringify(cols.map(c => c.Field), null, 2));

const [users] = await pool.query(`SELECT * FROM users LIMIT 20`);
console.log('=== users ===');
console.log(JSON.stringify(users, null, 2));

// 每 user+日期 条数
const [sub] = await pool.query(`SELECT user_id, trade_date, COUNT(*) c FROM sector_ma38_score GROUP BY user_id, trade_date ORDER BY user_id, trade_date`);
console.log('=== 每 user+日期 条数 ===');
console.log(JSON.stringify(sub, null, 2));

await pool.end();