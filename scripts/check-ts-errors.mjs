/**
 * 在本地运行 tsc 检查并列出所有错误
 */
import { execSync } from 'child_process';
try {
  const out = execSync('npx tsc --noEmit 2>&1', { encoding: 'utf8', cwd: process.cwd() });
  console.log(out);
} catch (e) {
  console.log(e.stdout);
}
