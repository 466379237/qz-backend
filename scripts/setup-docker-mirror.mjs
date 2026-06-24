/**
 * 为阿里云 ECS 配置 Docker 镜像加速器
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
    console.log('1. 配置 Docker 镜像加速器...');
    const daemonConfig = JSON.stringify({
      "registry-mirrors": [
        "https://docker.1ms.run",
        "https://docker.xuanyuan.me",
        "https://dockerpull.com"
      ]
    });
    // Use echo + base64 to avoid heredoc escaping issues
    const b64 = Buffer.from(daemonConfig).toString('base64');
    let r = await exec(`mkdir -p /etc/docker && echo ${b64} | base64 -d > /etc/docker/daemon.json`);
    console.log('   ' + (r || '配置已写入'));

    console.log('2. 重启 Docker...');
    r = await exec('systemctl daemon-reload && systemctl restart docker && docker info 2>/dev/null | grep -i "registry"');
    console.log('   ' + (r || '检查镜像配置'));

    console.log('3. 测试拉取...');
    r = await exec('docker pull hello-world 2>&1 | tail -5');
    console.log('   ' + r.split('\n').slice(-3).join('\n   '));

    console.log('\n✅ Docker 镜像加速器配置完成');
  } finally {
    conn.end();
  }
});
conn.connect({ host: HOST, username: 'root', password: PASS, readyTimeout: 30000 });
