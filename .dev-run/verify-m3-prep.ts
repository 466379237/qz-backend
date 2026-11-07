/**
 * M3 硬前置验收：未知代码前置拒绝（前置 2）+ 战法/均线写入非零样本（前置 3）
 * 数据只写临时用户范围，跑完清理；不提交。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import {
  stockEvalService,
  UnknownSecurityError,
} from '../src/modules/data-analysis/providers/business/stockEval.provider.js';
import { strategyIndicatorService } from '../src/modules/data-analysis/providers/strategyIndicator.provider.js';

const TAG = `m3prep_${Date.now()}`;
let conn: mysql.Connection;

async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const [rows] = await conn.query(sql, params);
  return rows as T[];
}
async function exec(sql: string, params: any[] = []): Promise<mysql.ResultSetHeader> {
  const [res] = await conn.query(sql, params);
  return res as mysql.ResultSetHeader;
}
async function count(sql: string, params: any[] = []): Promise<number> {
  const [row] = await q<any>(sql, params);
  return Number(row.n);
}

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);

  // ============ 前置 2：未知代码前置拒绝 ============
  const userRes = await exec(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`,
    [TAG, TAG],
  );
  const userId = Number(userRes.insertId);

  const runsBefore = await count('SELECT COUNT(*) AS n FROM ai_workflow_runs');
  const modeRunsBefore = await count('SELECT COUNT(*) AS n FROM ai_mode_runs');

  const rejects: any[] = [];
  for (const kw of ['BAD000', '999999']) {
    const before = {
      workflowRuns: await count('SELECT COUNT(*) AS n FROM ai_workflow_runs'),
      modeRuns: await count('SELECT COUNT(*) AS n FROM ai_mode_runs'),
    };
    const startedAt = Date.now();
    try {
      await stockEvalService.assertResolvableSecurity(kw);
      rejects.push({ keyword: kw, rejected: false, error: 'NO_ERROR' });
    } catch (error: any) {
      const after = {
        workflowRuns: await count('SELECT COUNT(*) AS n FROM ai_workflow_runs'),
        modeRuns: await count('SELECT COUNT(*) AS n FROM ai_mode_runs'),
      };
      rejects.push({
        keyword: kw,
        rejected: true,
        isUnknownSecurityError: error instanceof UnknownSecurityError,
        name: error?.name,
        category: error?.category,
        errorCode: error?.errorCode,
        stockKeyword: error?.stockKeyword,
        message: error?.message,
        deltaWorkflowRuns: after.workflowRuns - before.workflowRuns,
        deltaModeRuns: after.modeRuns - before.modeRuns,
        ms: Date.now() - startedAt,
      });
    }
  }

  // 端到端：query() 同样在 prepare 阶段拒绝（legacy 路径 runEval 入口）
  const e2e: any[] = [];
  for (const kw of ['BAD000', '999999']) {
    const beforeMode = await count('SELECT COUNT(*) AS n FROM ai_mode_runs');
    const beforeWf = await count('SELECT COUNT(*) AS n FROM ai_workflow_runs');
    try {
      await stockEvalService.query({ keyword: kw }, userId);
      e2e.push({ keyword: kw, rejected: false });
    } catch (error: any) {
      e2e.push({
        keyword: kw,
        rejected: true,
        name: error?.name,
        category: error?.category,
        errorCode: error?.errorCode,
        stockKeyword: error?.stockKeyword,
        deltaModeRuns: (await count('SELECT COUNT(*) AS n FROM ai_mode_runs')) - beforeMode,
        deltaWorkflowRuns: (await count('SELECT COUNT(*) AS n FROM ai_workflow_runs')) - beforeWf,
      });
    }
  }

  // 合法代码 / 名称正常通过（prepare 不调 LLM）
  const passes: any[] = [];
  for (const kw of ['600519', '000651', '贵州茅台', '510300']) {
    const t = Date.now();
    try {
      const prepared = await stockEvalService.prepareWatchlistPurchaseWorkflowItem(kw, userId);
      passes.push({
        keyword: kw,
        passed: true,
        code: prepared.prepared.market?.identity?.code ?? null,
        name: prepared.prepared.market?.identity?.name ?? null,
        price: prepared.prepared.market?.quote?.price ?? null,
        dataDate: prepared.prepared.market?.quote?.dataDate ?? null,
        promptLen: prepared.prompt.length,
        ms: Date.now() - t,
      });
    } catch (error: any) {
      passes.push({ keyword: kw, passed: false, name: error?.name, errorCode: error?.errorCode, message: error?.message });
    }
  }

  console.log('[前置2] 未知代码拒绝', JSON.stringify({
    rejects,
    e2e,
    passes,
    totalDeltaModeRuns: (await count('SELECT COUNT(*) AS n FROM ai_mode_runs')) - modeRunsBefore,
    totalDeltaWorkflowRuns: (await count('SELECT COUNT(*) AS n FROM ai_workflow_runs')) - runsBefore,
  }));

  // ============ 前置 3：战法/均线写入非零样本 ============
  await exec(
    `INSERT INTO strategies (uuid, user_id, strategy_key, strategy_name, description, enabled, sort, created_at, updated_at)
     VALUES (UUID(), ?, 'ma3ma8', '均线38战法', 'M3 硬前置验收临时战法', 1, 0, NOW(), NOW())`,
    [userId],
  );

  const stratBefore = await count('SELECT COUNT(*) AS n FROM stock_strategy_direction WHERE user_id = ?', [userId]);
  const maBefore = await count('SELECT COUNT(*) AS n FROM stock_ma_diff_history WHERE user_id = ?', [userId]);

  let sideEffect: any = null;
  try {
    const prepared = await stockEvalService.prepareWatchlistPurchaseWorkflowItem('600519', userId);
    const signals = prepared.prepared.strategyBlock?.signals ?? null;
    const metas = prepared.prepared.strategyMetas ?? [];
    const dataDate = prepared.prepared.market?.quote?.dataDate ?? null;
    await stockEvalService.persistWatchlistPurchaseSideEffects(userId, prepared.prepared);

    const stratRows = await q<any>(
      `SELECT stock_code, stock_name, strategy_key, strategy_name, \`signal\`, direction, trade_date
       FROM stock_strategy_direction WHERE user_id = ?`,
      [userId],
    );
    const maRows = await q<any>(
      `SELECT stock_code, stock_name, trade_date, ma3, ma8, diff_pct
       FROM stock_ma_diff_history WHERE user_id = ?`,
      [userId],
    );
    sideEffect = {
      hasSignals: Boolean(signals),
      signalKeys: signals ? Object.keys(signals) : [],
      metaKeys: metas.map((m: any) => m.strategyKey),
      dataDate,
      stratDelta: stratRows.length - stratBefore,
      maDelta: maRows.length - maBefore,
      stratRows,
      maRows,
    };
  } catch (error: any) {
    sideEffect = { error: error?.message };
  }

  // 失败不阻断：超长代码触发 DB 列溢出，best-effort 应吞掉异常
  let nonBlocking: any = null;
  try {
    const prepared = await stockEvalService.prepareWatchlistPurchaseWorkflowItem('600519', userId);
    const signals = prepared.prepared.strategyBlock?.signals;
    const metas = prepared.prepared.strategyMetas ?? [];
    const before = {
      strat: await count('SELECT COUNT(*) AS n FROM stock_strategy_direction WHERE user_id = ?', [userId]),
      ma: await count('SELECT COUNT(*) AS n FROM stock_ma_diff_history WHERE user_id = ?', [userId]),
    };
    let threw = false;
    try {
      await strategyIndicatorService.persistStrategyDirections(userId, 'X'.repeat(200), 'overflow', metas, signals as any, '2026-11-06');
      await strategyIndicatorService.persistMaDiffHistory(userId, 'X'.repeat(200), 'overflow', '2026-11-06', signals as any);
    } catch (error: any) {
      threw = true;
      nonBlocking = { threw, error: error?.message };
    }
    const after = {
      strat: await count('SELECT COUNT(*) AS n FROM stock_strategy_direction WHERE user_id = ?', [userId]),
      ma: await count('SELECT COUNT(*) AS n FROM stock_ma_diff_history WHERE user_id = ?', [userId]),
    };
    nonBlocking = nonBlocking ?? {
      threw,
      deltaStrat: after.strat - before.strat,
      deltaMa: after.ma - before.ma,
      mainFlowContinues: !threw,
    };
  } catch (error: any) {
    nonBlocking = { setupError: error?.message };
  }

  console.log('[前置3] 战法/均线写入', JSON.stringify({ sideEffect, nonBlocking }));

  // ============ 清理并给前后计数 ============
  const cleanup = {
    strat: await exec('DELETE FROM stock_strategy_direction WHERE user_id = ?', [userId]),
    ma: await exec('DELETE FROM stock_ma_diff_history WHERE user_id = ?', [userId]),
    strategies: await exec('DELETE FROM strategies WHERE user_id = ?', [userId]),
    users: await exec('DELETE FROM users WHERE id = ?', [userId]),
  };
  const residue = {
    strat: await count('SELECT COUNT(*) AS n FROM stock_strategy_direction WHERE user_id = ?', [userId]),
    ma: await count('SELECT COUNT(*) AS n FROM stock_ma_diff_history WHERE user_id = ?', [userId]),
    strategies: await count('SELECT COUNT(*) AS n FROM strategies WHERE user_id = ?', [userId]),
    users: await count('SELECT COUNT(*) AS n FROM users WHERE id = ?', [userId]),
  };
  console.log('[清理]', JSON.stringify({
    deleted: {
      strat: cleanup.strat.affectedRows,
      ma: cleanup.ma.affectedRows,
      strategies: cleanup.strategies.affectedRows,
      users: cleanup.users.affectedRows,
    },
    residue,
  }));

  await conn.end();
  process.exit(0);
}

main().catch(async (error) => {
  console.error('verify failed', error);
  try { await conn?.end(); } catch {}
  process.exit(1);
});
