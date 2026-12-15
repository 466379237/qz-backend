/**
 * 时区改造只读/临时事务自检。
 * 不调用模型，不写业务表；ORM 编码验证不执行 INSERT。
 */
import process from 'node:process';
import { initDatabase, getDb } from '../src/config/database.js';
import { sql } from 'drizzle-orm';
import {
  BEIJING_TIME_ZONE,
  formatBeijingDateTime,
  formatBeijingIso,
  parseBeijingDateTime,
  serializeBeijingJson,
} from '../src/config/timezone.js';
import { aiWorkflowRuns } from '../src/db/schema.js';

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const fixed = new Date('2026-12-14T14:57:50.000Z');
  assert(formatBeijingDateTime(fixed) === '2026-12-14 22:57:50', `format failed: ${formatBeijingDateTime(fixed)}`);
  assert(formatBeijingIso(fixed) === '2026-12-14T22:57:50.000+08:00', `iso failed: ${formatBeijingIso(fixed)}`);
  assert(parseBeijingDateTime('2026-12-14 22:57:50').toISOString() === '2026-12-14T14:57:50.000Z', 'parse naive Beijing failed');
  assert(parseBeijingDateTime('2026-12-14T14:57:50Z').toISOString() === '2026-12-14T14:57:50.000Z', 'parse Z failed');
  assert(serializeBeijingJson({ at: fixed, text: '2026-12-14T14:57:50Z', date: '2026-12-14' }).at === '2026-12-14T22:57:50.000+08:00', 'json Date failed');

  await initDatabase();
  const db = getDb();
  const sessionRaw: any = await db.execute(sql`SELECT TIMEDIFF(NOW(), UTC_TIMESTAMP()) AS offset_value, @@session.time_zone AS tz, CURDATE() AS today`);
  const sessionRows = Array.isArray(sessionRaw) && Array.isArray(sessionRaw[0]) ? sessionRaw[0] : sessionRaw;
  const session = sessionRows[0];
  assert(String(session.offset_value) === '08:00:00', `DB offset mismatch: ${session.offset_value}`);

  const query = db.select({
    id: aiWorkflowRuns.id,
    runNo: aiWorkflowRuns.runNo,
    startedAt: aiWorkflowRuns.startedAt,
    createdAt: aiWorkflowRuns.createdAt,
  }).from(aiWorkflowRuns).where(sql`${aiWorkflowRuns.id} = 4444`);
  const compiled: any = query.toSQL();
  assert(compiled.sql.includes('ai_workflow_runs'), 'ORM query compile failed');
  const rows: any = await query;
  assert(rows.length === 1, `run 4444 rows=${rows.length}`);
  assert(rows[0].createdAt instanceof Date, `createdAt not Date: ${typeof rows[0].createdAt}`);
  assert(formatBeijingDateTime(rows[0].createdAt) === '2026-12-14 22:57:50', `ORM created mismatch: ${formatBeijingDateTime(rows[0].createdAt)}`);
  assert(formatBeijingDateTime(rows[0].startedAt) === '2026-12-14 22:57:50', `ORM started mismatch: ${formatBeijingDateTime(rows[0].startedAt)}`);

  console.log(JSON.stringify({
    ok: true,
    processTz: process.env.TZ,
    expectedTz: BEIJING_TIME_ZONE,
    dbSession: session,
    fixedInstant: fixed.toISOString(),
    fixedBeijing: formatBeijingDateTime(fixed),
    ormSample: {
      id: rows[0].id,
      runNo: rows[0].runNo,
      createdAtIso: formatBeijingIso(rows[0].createdAt),
      startedAtIso: formatBeijingIso(rows[0].startedAt),
    },
  }, null, 2));
  await db.$client.end();
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
