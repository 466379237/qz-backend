/**
 * 在 ECS 上构建 Docker 镜像并启动容器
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
    console.log('1. 构建 Docker 镜像...');
    let r = await exec('cd /opt/stock-sms-backend && docker build -t stock-sms-backend:latest . 2>&1');
    const buildLines = r.split('\n').filter(l => l.includes('Successfully') || l.includes('ERROR') || l.includes('Error'));
    buildLines.forEach(l => console.log('   ' + l));
    if (r.includes('ERROR') || r.includes('error')) {
      console.log('   ❌ 构建失败，查看完整输出:');
      console.log(r.split('\n').slice(-5).join('\n'));
      conn.end();
      return;
    }
    console.log('   ✅ 镜像构建成功');

    console.log('2. 停止旧容器...');
    await exec('docker stop stock-sms-backend 2>/dev/null; docker rm stock-sms-backend 2>/dev/null');

    console.log('3. 启动新容器...');
    r = await exec('docker run -d --name stock-sms-backend --restart unless-stopped -p 3000:3000 --env-file /opt/stock-sms-backend/.env.production -v /opt/stock-sms-backend/logs:/app/logs stock-sms-backend:latest');
    console.log('   容器ID: ' + r.slice(0, 12));

    console.log('4. 等待启动...');
    await new Promise(r => setTimeout(r, 5000));

    console.log('5. 健康检查...');
    r = await exec('curl -s http://localhost:3000/api/health');
    if (r) {
      console.log('   ✅ ' + r);
    } else {
      console.log('   ⚠️ 无响应，查看日志...');
      r = await exec('docker logs stock-sms-backend --tail 30');
      console.log(r);
    }
  } finally {
    conn.end();
  }
});
conn.connect({ host: HOST, username: 'root', password: PASS, readyTimeout: 120000 });
