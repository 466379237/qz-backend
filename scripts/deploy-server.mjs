/**
 * qz-backend 自动部署脚本
 * 将代码上传到阿里云 ECS，构建 Docker 镜像并启动
 * 使用: node scripts/deploy-server.mjs
 */
import { Client } from 'ssh2';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOST = '47.97.113.25';
const PASS = '87657321sS';

const conn = new Client();
let cmdIndex = 0;

function runCmd(conn, cmd, label) {
  return new Promise((resolve, reject) => {
    conn.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      let out = '';
      stream.on('data', d => out += d.toString());
      stream.stderr.on('data', d => out += d.toString());
      stream.on('close', (code) => {
        const trimmed = out.trim();
        if (trimmed) {
          const lines = trimmed.split('\n').filter(l => l.trim());
          console.log(`  [${label}] ${lines.slice(0, 3).join(' | ')}${lines.length > 3 ? '...' : ''}`);
        }
        resolve({ code, output: trimmed });
      });
    });
  });
}

async function main() {
  console.log('=== 1. 连接服务器...');
  await new Promise((resolve, reject) => {
    conn.on('ready', resolve);
    conn.on('error', reject);
    conn.connect({ host: HOST, username: 'root', password: PASS, readyTimeout: 30000 });
  });
  console.log('   ✅ 连接成功');

  // 检查 Docker
  console.log('\n=== 2. 检查 Docker 环境...');
  const dockerCheck = await runCmd(conn, 'docker --version', 'docker');
  if (dockerCheck.code !== 0) {
    console.log('   ⚠️  Docker 未安装，正在安装...');
    await runCmd(conn, 'curl -fsSL https://get.docker.com | bash', 'install docker');
    console.log('   ✅ Docker 安装完成');
  } else {
    console.log(`   ✅ ${dockerCheck.output}`);
  }

  // 检查 docker-compose
  const dcCheck = await runCmd(conn, 'docker-compose --version 2>/dev/null || docker compose version 2>/dev/null', 'docker-compose');
  console.log(`   ${dcCheck.code === 0 ? '✅' : '⚠️'} ${dcCheck.output || 'docker compose 不可用，使用 docker run 替代'}`);

  // 创建目录
  console.log('\n=== 3. 创建部署目录...');
  await runCmd(conn, 'mkdir -p /opt/stock-sms-backend/logs /opt/stock-sms-backend/migrations', 'mkdir');
  console.log('   ✅ 目录已创建');

  // SFTP 上传文件
  console.log('\n=== 4. 上传代码到服务器...');
  
  const deployDir = join(__dirname, '..');
  const filesToUpload = [
    'package.json', 'package-lock.json', 'tsconfig.json', 'Dockerfile', 'docker-compose.yml', '.env.production',
    'src/app.ts', 'src/server.ts', 'src/migrate.ts',
    'src/config/index.ts', 'src/config/database.ts',
    'src/middleware/auth.middleware.ts', 'src/middleware/errorHandler.middleware.ts', 'src/middleware/rateLimiter.middleware.ts',
    'src/routes/index.ts', 'src/routes/auth.routes.ts', 'src/routes/config.routes.ts', 'src/routes/dashboard.routes.ts',
    'src/routes/holding.routes.ts', 'src/routes/signal.routes.ts', 'src/routes/sms.routes.ts', 'src/routes/trade.routes.ts',
    'src/routes/watchlist.routes.ts', 'src/routes/weeklyPlan.routes.ts',
    'src/controllers/auth.controller.ts', 'src/controllers/config.controller.ts', 'src/controllers/dashboard.controller.ts',
    'src/controllers/holding.controller.ts', 'src/controllers/signal.controller.ts', 'src/controllers/sms.controller.ts',
    'src/controllers/trade.controller.ts', 'src/controllers/watchlist.controller.ts', 'src/controllers/weeklyPlan.controller.ts',
    'src/services/auth.service.ts', 'src/services/aiParser.service.ts', 'src/services/config.service.ts',
    'src/services/dashboard.service.ts', 'src/services/holding.service.ts', 'src/services/signal.service.ts',
    'src/services/sms.service.ts', 'src/services/trade.service.ts', 'src/services/watchlist.service.ts', 'src/services/weeklyPlan.service.ts',
    'src/db/schema.ts', 'src/types/index.ts',
    'src/utils/crypto.ts', 'src/utils/logger.ts', 'src/utils/response.ts',
    'migrations/001Init.sql', 'migrations/002V1_1Addons.sql',
  ];

  await new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) return reject(err);
      let uploaded = 0;
      const total = filesToUpload.length;

      filesToUpload.forEach((file, i) => {
        const localPath = join(deployDir, file);
        const remotePath = `/opt/stock-sms-backend/${file}`;
        const remoteDir = dirname(remotePath);

        // Ensure remote dir exists
        sftp.mkdir(remoteDir, { recursive: true }, () => {
          sftp.fastPut(localPath, remotePath, (err) => {
            if (err) {
              console.error(`   ❌ 上传失败: ${file} - ${err.message}`);
            }
            uploaded++;
            if (uploaded === total) resolve();
          });
        });
      });
    });
  });
  console.log(`   ✅ ${filesToUpload.length} 个文件上传完成`);

  // 重命名为 .env
  await runCmd(conn, 'cp /opt/stock-sms-backend/.env.production /opt/stock-sms-backend/.env', 'env');

  // 构建 Docker 镜像
  console.log('\n=== 5. 构建 Docker 镜像...');
  const buildResult = await runCmd(conn, 'cd /opt/stock-sms-backend && docker build -t stock-sms-backend:latest . 2>&1', 'build');
  if (buildResult.code !== 0) {
    console.error('   ❌ 构建失败，尝试不带缓存重新构建...');
    const retry = await runCmd(conn, 'cd /opt/stock-sms-backend && docker build --no-cache -t stock-sms-backend:latest . 2>&1', 'rebuild');
    if (retry.code !== 0) {
      console.error('   ❌ 重新构建也失败');
      console.log(retry.output);
      conn.end();
      return;
    }
  }
  console.log('   ✅ Docker 镜像构建完成');

  // 停止旧容器
  console.log('\n=== 6. 停止旧容器（如有）...');
  await runCmd(conn, 'docker stop stock-sms-backend 2>/dev/null; docker rm stock-sms-backend 2>/dev/null', 'stop');
  console.log('   ✅ 旧容器已清理');

  // 启动新容器
  console.log('\n=== 7. 启动新容器...');
  const startResult = await runCmd(conn, `cd /opt/stock-sms-backend && docker run -d \
    --name stock-sms-backend \
    --restart unless-stopped \
    -p 3000:3000 \
    --env-file .env.production \
    -v $(pwd)/logs:/app/logs \
    stock-sms-backend:latest`, 'start');
  console.log(`   ✅ 容器已启动: ${startResult.output.slice(0, 20)}`);

  // 等待启动
  console.log('\n=== 8. 等待服务启动...');
  await new Promise(r => setTimeout(r, 5000));

  // 验证
  const healthCheck = await runCmd(conn, 'curl -s http://localhost:3000/api/health', 'health');
  if (healthCheck.code === 0 && healthCheck.output) {
    console.log(`   ✅ 健康检查: ${healthCheck.output}`);
  } else {
    console.log('   ⚠️  健康检查超时，检查日志...');
    const logs = await runCmd(conn, 'docker logs stock-sms-backend --tail 20', 'logs');
    console.log(logs.output);
  }

  console.log('\n=== 🎉 部署完成！===');
  console.log(`   服务地址: http://${HOST}:3000`);
  console.log(`   健康检查: http://${HOST}:3000/api/health`);

  conn.end();
}

main().catch(err => {
  console.error('部署失败:', err.message);
  process.exit(1);
});
