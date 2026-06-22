import 'dotenv/config';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';

const url = process.env.DATABASE_URL;

async function main() {
  const hash = await bcrypt.hash('admin123', 10);
  console.log('New hash:', hash);

  const conn = await mysql.createConnection({ uri: url });
  await conn.execute('UPDATE users SET password_hash = ? WHERE username = ?', [hash, 'admin']);
  console.log('Password updated!');

  const [rows] = await conn.execute('SELECT id, username, password_hash FROM users WHERE username = ?', ['admin']);
  console.log('User:', rows[0]);

  // Test the hash
  const valid = await bcrypt.compare('admin123', rows[0].password_hash);
  console.log('Hash valid:', valid);

  await conn.end();
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
