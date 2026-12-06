/**
 * 做T 有效期口径切换 · 影响面预演（只读，不写任何表）
 *
 * 为什么必须先跑：
 *   本次把「未完成做T」的统计范围收窄到「未过期」，历史上一批挂着的僵尸记录
 *   将不再冲减持股差额。Δ 一旦变化，股池里会有一批股票从「平」直接翻成「欠仓」，
 *   切换当天聊天窗会一次性弹一堆询问，用户分不清哪些是真异常。
 *   本脚本提前把这份清单列出来，人工清理完再切。
 *
 * 口径（见 docs/system/DOT-EXPIRY-RECONCILE-PLAN.md）：
 *   旧：N_old = 全部未完成做T净额（不看有效期）
 *   新：N_new = 只计未过期做T净额
 *   差额 residual = (实际持仓 − 基数) − 做T净额
 *     residual = 0  → 平
 *     residual < 0  → 欠仓（新口径下唯一会触发询问的方向）
 *     residual > 0  → 多仓（新口径放行，不再询问）
 *
 * 输出：
 *   1) 会「新增发问」的股票（旧口径平/多仓 → 新口径欠仓）
 *   2) 会「解除发问」的股票（旧口径欠仓 → 新口径平/多仓）
 *   3) 每只受影响股票的过期记录 id，便于逐条处理
 *
 * 运行：npm run preview:dot-expiry
 */
import { and, eq, isNull } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { stockBaselines, stockPool, users } from '../src/db/schema.js';
import { BASELINE_STATUS } from '../src/constants/buyPlanParams.js';
import { buyPlanBaselineService } from '../src/services/buyPlanBaseline.service.js';
import { latestTradingDay } from '../src/utils/tradingDays.js';

interface Row {
  userId: number;
  userName: string;
  stockCode: string;
  stockName: string;
  baseline: number;
  holding: number;
  adjustOld: number;
  adjustNew: number;
  residualOld: number;
  residualNew: number;
  expiredCount: number;
  expiredIds: number[];
}

async function main(): Promise<void> {
  await initDatabase();
  const db = getDb();
  const tradeDate = latestTradingDay();
  console.log(`\n做T 有效期口径预演 · 基准交易日 ${tradeDate}\n`);

  // users 表没有软删除列，直接全量取
  const userRows = await db
    .select({ id: users.id, username: users.username })
    .from(users);

  const rows: Row[] = [];
  let scannedStocks = 0;
  let openRecords = 0;
  let expiredRecords = 0;
  for (const user of userRows) {
    const poolRows = await db
      .select({ code: stockPool.stockCode, name: stockPool.stockName, qty: stockPool.quantity })
      .from(stockPool)
      .where(and(eq(stockPool.userId, Number(user.id)), isNull(stockPool.deletedAt)));

    for (const pool of poolRows) {
      const code = String(pool.code);
      const baseline = await buyPlanBaselineService.getBaseline(Number(user.id), code).catch(() => null);
      if (!baseline || String(baseline.status) !== BASELINE_STATUS.SET) continue;

      const baseQty = Number(baseline.baselineShareBalance) || 0;
      const holdingQty = Number(pool.qty) || 0;
      if (baseQty <= 0) continue;

      // includeExpired=true 取「旧口径」全量；false 走新口径（受 do_t_expire_enabled 开关影响）
      const adjustOld = await buyPlanBaselineService
        .computeOpenTAdjust(Number(user.id), code, tradeDate, { includeExpired: true })
        .catch(() => 0);
      const adjustNew = await buyPlanBaselineService
        .computeOpenTAdjust(Number(user.id), code, tradeDate)
        .catch(() => 0);

      const stat = await buyPlanBaselineService
        .countExpiredOpenT(Number(user.id), code, tradeDate)
        .catch(() => ({ openCount: 0, expiredCount: 0, expiredIds: [] as number[] }));

      scannedStocks += 1;
      openRecords += stat.openCount;
      expiredRecords += stat.expiredCount;

      if (adjustOld === adjustNew) continue; // 不受本次口径影响的股票直接跳过

      const deltaOld = holdingQty - baseQty;
      const deltaNew = holdingQty - baseQty;
      rows.push({
        userId: Number(user.id),
        userName: String(user.username ?? user.id),
        stockCode: code,
        stockName: String(pool.name ?? code),
        baseline: baseQty,
        holding: holdingQty,
        adjustOld,
        adjustNew,
        residualOld: deltaOld - adjustOld,
        residualNew: deltaNew - adjustNew,
        expiredCount: stat.expiredCount,
        expiredIds: stat.expiredIds,
      });
    }
  }

  console.log(`扫描范围：${userRows.length} 个用户 / ${scannedStocks} 只有基数的股票`);
  console.log(`未完成做T：${openRecords} 笔，其中已超期 ${expiredRecords} 笔\n`);

  if (rows.length === 0) {
    console.log('结论：没有受影响的股票，新旧口径结果一致，可以安全切换。');
    if (openRecords === 0) {
      console.log('说明：当前库里没有任何未完成做T记录，本次改动暂无实际影响。');
    } else if (expiredRecords === 0) {
      console.log('说明：未完成记录都还在有效期内，本次改动暂无实际影响。');
    }
    console.log();
    return;
  }

  // 旧口径不发问（residual >= 0）→ 新口径发问（residual < 0）
  const newlyAsked = rows.filter((r) => r.residualOld >= 0 && r.residualNew < 0);
  // 旧口径发问 → 新口径不发问
  const released = rows.filter((r) => r.residualOld < 0 && r.residualNew >= 0);
  const unchanged = rows.filter((r) => !newlyAsked.includes(r) && !released.includes(r));

  const pad = (v: string | number, n: number) => String(v).padEnd(n, ' ');
  const header = `${pad('股票', 14)}${pad('基数', 8)}${pad('持仓', 8)}${pad('旧净额', 9)}${pad('新净额', 9)}${pad('旧差额', 9)}${pad('新差额', 9)}${pad('过期', 6)}过期记录id`;
  const line = (r: Row) => `${pad(`${r.stockName}${r.stockCode}`, 14)}${pad(r.baseline, 8)}${pad(r.holding, 8)}`
    + `${pad(r.adjustOld, 9)}${pad(r.adjustNew, 9)}${pad(r.residualOld, 9)}${pad(r.residualNew, 9)}`
    + `${pad(r.expiredCount, 6)}${r.expiredIds.join(',') || '-'}`;

  console.log(`一、会新增发问的股票（${newlyAsked.length} 只）—— 优先处理，否则切换后会被逐个追问：`);
  if (newlyAsked.length === 0) console.log('  无');
  else {
    console.log(header);
    newlyAsked.forEach((r) => console.log(line(r)));
  }

  console.log(`\n二、会解除发问的股票（${released.length} 只）：`);
  if (released.length === 0) console.log('  无');
  else {
    console.log(header);
    released.forEach((r) => console.log(line(r)));
  }

  if (unchanged.length > 0) {
    console.log(`\n三、净额变化但发问结论不变（${unchanged.length} 只）：`);
    console.log(header);
    unchanged.forEach((r) => console.log(line(r)));
  }

  console.log('\n说明：');
  console.log('  · 「旧净额」= 全部未完成做T净额；「新净额」= 只计未过期做T净额');
  console.log('  · 差额 = (实际持仓 − 基数) − 做T净额；< 0 欠仓（会发问），>= 0 放行');
  console.log('  · 过期记录的处理：真买回 → 补第二腿转 FILLED；放弃 → 转基数或标记 ABANDONED');
  console.log('  · 本脚本全程只读，不会改动任何数据\n');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('预演失败:', error);
    process.exit(1);
  });
