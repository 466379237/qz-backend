/**
 * 后台构建 Docker 镜像
 */
import { Client } from 'ssh2';
const HOST = '47.97.113.25';
const PASS = '87657321sS';

const conn = new Client();
conn.on('ready', () => {
  conn.exec('cd /opt/stock-sms-backend && docker build -t stock-sms-backend:latest . > /tmp/docker-build.log 2>&1 & echo "BUILD_STARTED"', (e, s) => {
    let o = '';
    s.on('data', d => o += d);
    s.stderr.on('data', d => o += d);
    s.on('close', (code) => {
      console.log('后台构建已启动, exit code:', code);
      console.log('输出:', o.trim());
      conn.end();
    });
  });
});
conn.connect({ host: HOST, username: 'root', password: PASS, readyTimeout: 30000 });
