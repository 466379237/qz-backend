import { Client } from 'ssh2';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOST = '47.97.113.25';
const PASS = '87657321sS';

const initSql = readFileSync(join(__dirname, '..', 'migrations', '001Init.sql'), 'utf8');
const v11Sql = readFileSync(join(__dirname, '..', 'migrations', '002V1_1Addons.sql'), 'utf8');

// Escape for shell: replace quotes and backticks
function esc(str) {
  return str.replace(/'/g, "'\\''").replace(/`/g, '\\`');
}

const conn = new Client();
console.log('Connecting to ECS...');

conn.on('ready', () => {
  console.log('Connected!');

  // Write SQL to temp file on server using base64 encoding
  const bufInit = Buffer.from(initSql).toString('base64');
  const bufV11 = Buffer.from(v11Sql).toString('base64');

  const cmds = [
    `echo ${bufInit} | base64 -d > /tmp/001Init.sql`,
    `echo ${bufV11} | base64 -d > /tmp/002V1_1Addons.sql`,
    `mysql -u root -p'${PASS}' stock_sms < /tmp/001Init.sql 2>&1`,
    `mysql -u root -p'${PASS}' stock_sms < /tmp/002V1_1Addons.sql 2>&1`,
    `mysql -u root -p'${PASS}' -e 'SHOW TABLES;' stock_sms 2>&1`,
    `mysql -u stock_user -pStockSms2024%21 -e 'SELECT COUNT(*) AS user_count FROM users;' stock_sms 2>&1`,
  ];

  let idx = 0;
  function next() {
    if (idx >= cmds.length) {
      console.log('\n=== Migration complete! ===');
      conn.end();
      return;
    }
    const cmd = cmds[idx];
    conn.exec(cmd, (err, stream) => {
      let out = '';
      stream.on('data', d => out += d.toString());
      stream.stderr.on('data', d => out += d.toString());
      stream.on('close', () => {
        if (out.trim()) console.log(`[${idx}] ${out.trim().split('\n')[0]}...`);
        idx++;
        next();
      });
    });
  }
  next();
}).connect({
  host: HOST, username: 'root', password: PASS, readyTimeout: 60000,
});
