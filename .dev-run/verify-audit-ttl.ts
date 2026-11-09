/**
 * 审计表 TTL / 归档验收（不提交）
 *
 * 覆盖：
 *   A. 默认保留期从 sys_configs 读到 365（迁移 188）
 *   B. 保留期边界：只删超过保留期的行，10 天前的行在 365 天口径下保留
 *   C. 分批删除：batchSize=2 时 5 行按 2/2/1 三批，每批带耗时
 *   D. 单轮批量上限：maxBatches=1 时只删 2 行，剩 1 行留给下一轮
 *   E. 保留期可配：retentionDays=1 时不删 10 天前的行
 *   F. runner 日志：命中删除时给出条数/保留天数/before→after/耗时/分批明细/cutoff；
 *      无过期数据时给出「无过期数据」分支
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { logger } from '../src/utils/logger.js';
import {
  resolveAuditRetentionDays,
  purgeExpiredAuditLogs,
  DEFAULT_AUDIT_RETENTION_DAYS,
  AUDIT_RETENTION_CONFIG_KEY,
} from '../src/services/aiWorkflowAudit.service.js';
import { runAuditCleanupOnce } from '../src/jobs/tasks/aiWorkflowAuditCleanup.task.js';

const TAG = `ttl_${Date.now()}`;
let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${extra === undefined ? '' : ` → ${JSON.stringify(extra)}`}`);
  }
}

function normalizeRows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}

/** 造 n 行审计数据，created_at 指向 daysAgo 天前 */
async function seedRows(key: string, daysAgo: number, n: number) {
  for (let i = 0; i < n; i++) {
    await getDb().execute(sql`
      insert into ai_workflow_audit_logs
        (uuid, target_type, target_id, target_key, action, operator_id, operator_name, summary, created_at)
      values
        (uuid(), 'WORKFLOW', 1, ${key}, 'SAVE_DRAFT', 9001, 'ttl-test', ${`${TAG}-${i}`},
         date_sub(now(), interval ${daysAgo} day))
    `);
  }
}

async function countByKey(key: string): Promise<number> {
  const rows = normalizeRows(await getDb().execute(sql`
    select count(*) as c from ai_workflow_audit_logs where target_key = ${key}
  `));
  return Number(rows[0]?.c ?? 0);
}

async function main() {
  await initDatabase();

  // ---------- A. 默认保留期来自迁移 188 ----------
  console.log('\n[A] 默认保留期');
  const retention = await resolveAuditRetentionDays();
  check(retention === DEFAULT_AUDIT_RETENTION_DAYS, `配置 ${AUDIT_RETENTION_CONFIG_KEY} 解析为 ${DEFAULT_AUDIT_RETENTION_DAYS}`, retention);
  check(retention === 365, '默认保留期为 365 天', retention);

  // ---------- B. 保留期边界 ----------
  console.log('\n[B] 保留期边界（365 天口径）');
  const keyB = `${TAG}_b`;
  await seedRows(keyB, 400, 2);
  await seedRows(keyB, 10, 2);
  const rB = await purgeExpiredAuditLogs({ retentionDays: 365 });
  const remainingB = await countByKey(keyB);
  check(rB.retentionDays === 365, 'purge 使用传入的 retentionDays=365');
  check(rB.deleted >= 2, '本轮删除了过期的 2 行', { deleted: rB.deleted });
  check(remainingB === 2, '10 天前的 2 行被保留', { remaining: remainingB });
  check(Array.isArray(rB.batches) && rB.batches.length >= 1, '返回每批耗时明细', rB.batches);
  check(typeof rB.durationMs === 'number' && rB.durationMs >= 0, '返回本轮总耗时', rB.durationMs);
  check(rB.after === rB.before - rB.deleted, 'before - deleted = after 自洽', {
    before: rB.before, deleted: rB.deleted, after: rB.after,
  });

  // ---------- C. 分批删除 ----------
  console.log('\n[C] 分批删除（batchSize=2，5 行）');
  const keyC = `${TAG}_c`;
  await seedRows(keyC, 400, 5);
  const rC = await purgeExpiredAuditLogs({ retentionDays: 365, batchSize: 2, maxBatches: 10 });
  const sizes = rC.batches.map((b) => b.size);
  check(rC.deleted === 5, '一次跑完删除 5 行', { deleted: rC.deleted });
  check(JSON.stringify(sizes) === JSON.stringify([2, 2, 1]), '按 2/2/1 分三批删除', sizes);
  check(rC.batches.every((b) => typeof b.durationMs === 'number' && b.durationMs >= 0), '每批都有耗时', rC.batches);
  check((await countByKey(keyC)) === 0, '造的数据已全部清理');

  // ---------- D. 单轮批量上限 ----------
  console.log('\n[D] 单轮批量上限（maxBatches=1）');
  const keyD = `${TAG}_d`;
  await seedRows(keyD, 400, 5);
  const rD1 = await purgeExpiredAuditLogs({ retentionDays: 365, batchSize: 2, maxBatches: 1 });
  const leftD1 = await countByKey(keyD);
  check(rD1.deleted === 2, '单轮上限生效：只删 2 行', { deleted: rD1.deleted });
  check(leftD1 === 3, '剩余 3 行留给下一轮', { left: leftD1 });
  const rD2 = await purgeExpiredAuditLogs({ retentionDays: 365, batchSize: 2, maxBatches: 10 });
  check((await countByKey(keyD)) === 0 && rD2.deleted === 3, '下一轮把剩余 3 行删完', { deleted: rD2.deleted });

  // ---------- E. 保留期可配 ----------
  console.log('\n[E] 保留期可配（10 天前的行）');
  const keyE = `${TAG}_e`;
  await seedRows(keyE, 10, 1);
  await purgeExpiredAuditLogs({ retentionDays: 30 });
  check((await countByKey(keyE)) === 1, '30 天口径下，10 天前的行被保留');
  const rE = await purgeExpiredAuditLogs({ retentionDays: 5 });
  check(rE.retentionDays === 5 && (await countByKey(keyE)) === 0, '5 天口径下同一行被删除', rE.retentionDays);

  // ---------- F. runner 日志 ----------
  console.log('\n[F] runner 日志');
  const captured: string[] = [];
  const origInfo = logger.info.bind(logger);
  (logger as any).info = (msg: any) => {
    captured.push(String(msg));
    origInfo(msg);
  };
  const keyF = `${TAG}_f`;
  await seedRows(keyF, 400, 1);
  const ran = await runAuditCleanupOnce();
  const hitLog = captured.find((m) => m.includes('审计清理完成') && m.includes('删除')) ?? '';
  check(ran === true, 'runAuditCleanupOnce 正常执行');
  check(hitLog.includes('删除 1 行'), '日志含删除条数', hitLog);
  check(hitLog.includes('保留 365 天'), '日志含保留天数', hitLog);
  check(hitLog.includes('耗时'), '日志含耗时', hitLog);
  check(hitLog.includes('分批 [') && hitLog.includes('ms]'), '日志含分批明细', hitLog);
  check(hitLog.includes('cutoff='), '日志含 cutoff', hitLog);

  captured.length = 0;
  await runAuditCleanupOnce();
  const emptyLog = captured.find((m) => m.includes('审计清理完成')) ?? '';
  check(emptyLog.includes('无过期数据'), '无过期数据时走独立日志分支', emptyLog);

  // 互斥：running 期间重复调用返回 false 不好造；跳过（由 running 标志保证）
  (logger as any).info = origInfo;

  // ---------- 清理 ----------
  await getDb().execute(sql`delete from ai_workflow_audit_logs where target_key like ${`${TAG}%`}`);

  console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
  try {
    await getDb().$client.end();
  } catch {
    // ignore
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('验收脚本异常:', err);
  try {
    await getDb().$client.end();
  } catch {
    // ignore
  }
  process.exit(1);
});
