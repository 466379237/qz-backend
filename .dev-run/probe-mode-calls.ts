/** 从历史 ai_mode_runs.request_log 里数真实模型调用次数（多角色逐次记录） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT id, mode_id, created_at, request_log FROM ai_mode_runs
     WHERE mode_id IN (4, 7, 8, 12, 13, 11, 10, 6, 9, 14, 15)
     ORDER BY id DESC LIMIT 400`,
  );
  const stat = new Map<number, { n: number; min: number; max: number; samples: number[] }>();
  for (const r of rows) {
    let log: any = null;
    try { log = typeof r.request_log === 'string' ? JSON.parse(r.request_log) : r.request_log; } catch { continue; }
    // 兼容两种结构：数组（逐次请求）或对象带 steps/messages
    let calls = 0;
    if (Array.isArray(log)) calls = log.length;
    else if (Array.isArray(log?.steps)) calls = log.steps.length;
    else if (Array.isArray(log?.calls)) calls = log.calls.length;
    else if (Array.isArray(log?.messages)) calls = log.messages.length;
    else if (log && typeof log === 'object') calls = 1;
    if (!stat.has(r.mode_id)) stat.set(r.mode_id, { n: 0, min: 999, max: 0, samples: [] });
    const s = stat.get(r.mode_id)!;
    s.n += 1;
    s.min = Math.min(s.min, calls);
    s.max = Math.max(s.max, calls);
    if (s.samples.length < 5) s.samples.push(calls);
  }
  for (const [modeId, s] of [...stat.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(JSON.stringify({ modeId, runs: s.n, min: s.min, max: s.max, samples: s.samples }));
  }
  const [sample]: any = await c.query(
    `SELECT id, mode_id, LEFT(request_log, 600) log FROM ai_mode_runs WHERE mode_id = 8 ORDER BY id DESC LIMIT 1`,
  );
  console.log('--- sample mode8 log ---');
  console.log(sample[0]?.log ?? 'none');
  await c.end();
  process.exit(0);
})();
