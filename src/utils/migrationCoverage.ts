import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 迁移覆盖率自检
 *
 * 为什么需要：`src/migrate.ts` 是「逐个文件显式注册」的执行器，
 * 只把 SQL 放进 `migrations/` 不会被执行。历史上已出现过
 * `161CreateIntradayTAlerts.sql` 文件在、注册块缺失的漏网情况。
 *
 * 本方法只读、可重复执行：扫描目录里的 .sql，再解析 migrate.ts 源码中的
 * `join(__dirname, '..', 'migrations', 'xxx.sql')` 注册语句，比对两侧差集。
 */

export interface MigrationCoverageResult {
  /** migrations/ 下的 .sql 文件总数 */
  totalFiles: number;
  /** migrate.ts 中识别到的注册块数（去重后） */
  registeredCount: number;
  /** 文件存在但 migrate.ts 未注册 */
  missing: string[];
  /** migrate.ts 注册了但文件不存在 */
  orphaned: string[];
  /** 解析到的 migrate.ts 路径，未找到时为 null */
  sourceFile: string | null;
}

/** 解析 migrate.ts 源码里的注册语句：join(__dirname, '..', 'migrations', 'xxx.sql') */
const REGISTER_PATTERN = /join\(\s*__dirname\s*,\s*'\.\.'\s*,\s*'migrations'\s*,\s*'([^']+\.sql)'\s*\)/g;

export function checkMigrationCoverage(): MigrationCoverageResult {
  const here = dirname(fileURLToPath(import.meta.url));
  const migrationsDir = join(here, '..', '..', 'migrations');

  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  // 源码在 src/ 下跑（tsx）或编译后在 dist/ 下跑（node），两种都兼容
  const candidates = [join(here, '..', 'migrate.ts'), join(here, '..', 'migrate.js')];
  const sourceFile = candidates.find((path) => existsSync(path)) ?? null;
  if (!sourceFile) {
    return { totalFiles: files.length, registeredCount: 0, missing: [], orphaned: [], sourceFile: null };
  }

  const source = readFileSync(sourceFile, 'utf-8');
  const registered = new Set<string>();
  for (const match of source.matchAll(REGISTER_PATTERN)) {
    registered.add(match[1]);
  }

  const fileSet = new Set(files);
  return {
    totalFiles: files.length,
    registeredCount: registered.size,
    missing: files.filter((name) => !registered.has(name)),
    orphaned: [...registered].filter((name) => !fileSet.has(name)).sort(),
    sourceFile,
  };
}

/** 把覆盖率结果格式化为一行摘要 + 缺号列表，供 migrate.ts 与单跑脚本共用 */
export function formatCoverage(result: MigrationCoverageResult): string {
  const parts = [`migrations 文件 ${result.totalFiles} 个 / migrate.ts 注册 ${result.registeredCount} 个`];
  if (result.missing.length > 0) parts.push(`未注册：${result.missing.join(', ')}`);
  if (result.orphaned.length > 0) parts.push(`注册但文件缺失：${result.orphaned.join(', ')}`);
  return parts.join('；');
}
