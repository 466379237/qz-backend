/**
 * 在远程服务器后台构建 Docker 镜像
 */
import { Client } from 'ssh2';
const HOST = '47.97.113.25';
const PASS = '87657321sS';

const conn = new Client();
conn.on('ready', () => {
  const cmd = 'cd /opt/stock-sms-backend && nohup docker build -t stock-sms-backend:latest . > /tmp/docker-build.log 2>&1 & echo "PID=$!"';
  conn.exec(cmd, (e, s) => {
    if (e) { console.error('Error:', e.message); conn.end(); return; }
    let o = '';
    s.on('data', d => o += d.toString());
    s.stderr.on('data', d => o += d.toString());
    s.on('close', () => {
      console.log('构建已启动:', o.trim());
      conn.end();
    });
  });
});
conn.connect({ host: HOST, username: 'root', password: PASS, readyTimeout: 15000 });
