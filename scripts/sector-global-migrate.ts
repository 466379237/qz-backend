/**
 * 一次性迁移脚本（幂等可重跑）：sectors 页面基础数据全局化
 *
 * 背景：投资板块页（/investment/sectors）的板块列表 + 38评分改为所有用户共享的全局基础数据
 * （统一挂 SYSTEM_USER_ID=0 全局库），已选投资板块仍按用户隔离。
 *
 * 迁移内容：
 * 1. 板块合并：把各用户未删除的概念板块按「BK码优先/名称兜底」去重合并进 userId=0 全局库
 * 2. 评分重映射：各用户的 sector_ma38_score 记录按 (0, 全局板块id, trade_date) upsert 到全局库，
 *    按 updated_at 升序处理保证重叠时保留最新（onDuplicateKeyUpdate 覆盖）
 * 3. 已选板块重映射：monthly_sector_selections.conceptId 指向用户库旧板块的改指全局板块
 *
 * 幂等性：全局库已存在同键板块则跳过；评分 upsert 天然幂等；重映射只改指向。
 * 用法：npx tsx scripts/sector-global-migrate.ts
 */
import { initDatabase, getDb } from '../src/config/database.ts';
import { conceptBoards, sectorMa38Score, monthlySectorSelections } from '../src/db/schema.ts';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { SYSTEM_USER_ID } from '../src/modules/data-analysis/providers/business/boardMa38Score.provider.ts';
import { generateUuid } from '../src/utils/uuid.ts';

/** 板块去重键：与概念板块 upsert 口径一致（BK 码优先、名称兜底） */
function boardKey(code: string | null, name: string): string {
  const c = (code || '').trim().toUpperCase();
  return c ? `BK:${c}` : `NAME:${name.trim()}`;
}

async function main() {
  await initDatabase();
  const db = getDb();

  // ── 1. 读全局库现有板块（幂等基线：key -> 全局板块id）──
  const existingGlobals = await db
    .select({ id: conceptBoards.id, name: conceptBoards.name, boardCode: conceptBoards.boardCode })
    .from(conceptBoards)
    .where(and(eq(conceptBoards.userId, SYSTEM_USER_ID), isNull(conceptBoards.deletedAt)));
  const keyToGlobalId = new Map<string, number>();
  for (const b of existingGlobals) keyToGlobalId.set(boardKey(b.boardCode, b.name), b.id);
  console.log(`全局库现有板块: ${keyToGlobalId.size} 个`);

  // ── 2. 各用户未删除板块合并进全局库（已存在同键则跳过）──
  const userBoards = await db
    .select()
    .from(conceptBoards)
    .where(and(ne(conceptBoards.userId, SYSTEM_USER_ID), isNull(conceptBoards.deletedAt)));
  const pending: Array<{ name: string; boardCode: string | null; stockCount: number | null }> = [];
  const seenKeys = new Set<string>(); // 用户库内同 BK 码多行去重（保留首行）
  for (const b of userBoards) {
    const key = boardKey(b.boardCode, b.name);
    if (keyToGlobalId.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    pending.push({ name: b.name, boardCode: b.boardCode, stockCount: b.stockCount });
  }
  if (pending.length) {
    await db
      .insert(conceptBoards)
      .values(pending.map((p) => ({ ...p, userId: SYSTEM_USER_ID, uuid: generateUuid() })));
    // 重查全局库构建完整映射（避免依赖 insert 返回 id 的驱动差异）
    const globals = await db
      .select({ id: conceptBoards.id, name: conceptBoards.name, boardCode: conceptBoards.boardCode })
      .from(conceptBoards)
      .where(and(eq(conceptBoards.userId, SYSTEM_USER_ID), isNull(conceptBoards.deletedAt)));
    keyToGlobalId.clear();
    for (const b of globals) keyToGlobalId.set(boardKey(b.boardCode, b.name), b.id);
  }
  console.log(`板块合并: 新建 ${pending.length} 个，合并后全局库共 ${keyToGlobalId.size} 个`);

  // 用户板块id -> 全局板块id 映射
  const userBoardIdToGlobalId = new Map<number, number>();
  for (const b of userBoards) {
    const gid = keyToGlobalId.get(boardKey(b.boardCode, b.name));
    if (gid) userBoardIdToGlobalId.set(b.id, gid);
  }

  // ── 3. 评分重映射：按 updated_at 升序 upsert，重叠时后写的（更新的）覆盖 ──
  const scores = await db
    .select()
    .from(sectorMa38Score)
    .where(ne(sectorMa38Score.userId, SYSTEM_USER_ID))
    .orderBy(asc(sectorMa38Score.updatedAt));
  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  for (const s of scores) {
    const gid = userBoardIdToGlobalId.get(s.conceptId);
    if (!gid) {
      skipped += 1; // 原板块已软删或无映射：评分随板块废弃
      continue;
    }
    const r = await db
      .insert(sectorMa38Score)
      .values({
        uuid: generateUuid(),
        userId: SYSTEM_USER_ID,
        conceptId: gid,
        conceptName: s.conceptName,
        conceptCode: s.conceptCode,
        tradeDate: s.tradeDate,
        goldenCross: s.goldenCross,
        trend: s.trend,
        trendScope: s.trendScope,
        newHighLow: s.newHighLow,
        highLow: s.highLow,
        totalScore: s.totalScore,
        klineJson: s.klineJson,
        dataStatus: s.dataStatus,
        dataSource: s.dataSource,
        closePrice: s.closePrice,
        ma3: s.ma3,
        ma8: s.ma8,
        diffPct: s.diffPct,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })
      .onDuplicateKeyUpdate({
        set: {
          conceptName: s.conceptName,
          conceptCode: s.conceptCode,
          goldenCross: s.goldenCross,
          trend: s.trend,
          trendScope: s.trendScope,
          newHighLow: s.newHighLow,
          highLow: s.highLow,
          totalScore: s.totalScore,
          klineJson: s.klineJson,
          dataStatus: s.dataStatus,
          dataSource: s.dataSource,
          closePrice: s.closePrice,
          ma3: s.ma3,
          ma8: s.ma8,
          diffPct: s.diffPct,
          updatedAt: s.updatedAt,
        },
      });
    // mysql2 insert 返回 affectedRows：1=新插入，2=覆盖更新
    if (Number(r[0]?.affectedRows) === 1) inserted += 1;
    else updated += 1;
  }
  console.log(`评分迁移: 新插入 ${inserted} 条，覆盖更新 ${updated} 条，跳过(板块已删) ${skipped} 条`);

  // ── 4. 已选投资板块重映射：conceptId 指向用户库旧板块的改指全局板块（用户级选择保留）──
  const sels = await db.select().from(monthlySectorSelections);
  let remapped = 0;
  for (const sel of sels) {
    const gid = userBoardIdToGlobalId.get(sel.conceptId);
    if (gid && gid !== sel.conceptId) {
      await db
        .update(monthlySectorSelections)
        .set({ conceptId: gid })
        .where(eq(monthlySectorSelections.id, sel.id));
      remapped += 1;
    }
  }
  console.log(`已选板块重映射: ${remapped}/${sels.length} 条`);

  console.log('迁移完成。');
  process.exit(0);
}

void main();
