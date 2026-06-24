/**
 * 在 ECS 上执行数据库迁移
 */
import { Client } from 'ssh2';
const HOST = '47.97.113.25';
const PASS = '87657321sS';

const conn = new Client();
const exec = (cmd) => new Promise((res, rej) => {
  conn.exec(cmd, (e, s) => {
    if (e) return rej(e);
    let o = '';
    s.on('data', d => o += d);
    s.stderr.on('data', d => o += d);
    s.on('close', () => res(o.trim()));
  });
});

conn.on('ready', async () => {
  try {
    console.log('1. 执行数据库迁移...');
    let r = await exec('docker exec stock-sms-backend sh -c "cd /app && npx tsx src/migrate.ts" 2>&1');
    console.log(r || '   ✅ 迁移完成（可能已存在）');

    console.log('2. 测试登录接口...');
    r = await exec('curl -s -X POST http://localhost:3000/api/v1/auth/login -H "Content-Type: application/json" -d \'{"username":"admin","password":"admin123"}\'');
    if (r) {
      const parsed = JSON.parse(r);
      if (parsed.code === 0 && parsed.data && parsed.data.token) {
        console.log('   ✅ 登录成功，获取到 Token');
        console.log('   Token (前20位):', parsed.data.token.slice(0, 20) + '...');
        console.log('   用户:', parsed.data.user.displayName);
      } else {
        console.log('   ❌ 登录失败:', r);
      }
    } else {
      console.log('   ❌ 登录接口无响应');
      r = await exec('docker logs stock-sms-backend --tail 20');
      console.log('容器日志:', r);
    }
  } finally {
    conn.end();
  }
});
conn.connect({ host: HOST, username: 'root', password: PASS, readyTimeout: 30000 });
