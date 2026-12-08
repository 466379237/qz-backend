/**
 * 关注股购入检查的纯策略函数（不碰数据库，便于单测）
 *
 * 背景：检查结果以 JSON 存在 review_records.watchlist_purchase_check，
 * 需要在不重复调用 AI、不重复加积分的前提下支持「只重试失败项」。
 * 把判定抽成纯函数，避免 review.provider 继续膨胀，也方便探针直接断言。
 */

/** 只依赖检查项的最小结构，避免 utils 反向依赖 provider 类型 */
export interface WatchlistCheckItemLike {
  watchlistId: number;
  aiSuggest?: string | null;
  /** 成功项也显式标记；老数据可能没有该字段 */
  aiOutcome?: { status?: string | null } | null;
}

/** 单项是否已有可用 AI 结果：有建议，且没有明确的失败标记 */
export function isCheckItemAnalyzed(item: WatchlistCheckItemLike): boolean {
  if (!String(item.aiSuggest || '').trim()) return false;
  if (!item.aiOutcome) return true;
  return item.aiOutcome.status === 'SUCCESS';
}

/** 是否全部项都已分析完成（空数组视为完成，与现有空候选直接放行一致） */
export function isAllAnalyzed(items: WatchlistCheckItemLike[]): boolean {
  return items.every(isCheckItemAnalyzed);
}

/**
 * 找出需要重跑的项下标。
 * 只重跑失败项：已成功项不重复调用，避免重复计费。
 */
export function selectRetryIndexes(items: WatchlistCheckItemLike[]): number[] {
  const indexes: number[] = [];
  items.forEach((item, index) => {
    if (!isCheckItemAnalyzed(item)) indexes.push(index);
  });
  return indexes;
}

/**
 * 旧记录已置 scoreApplied=true 但没有逐项计分标记时，推断哪些项「当时已计过分」。
 *
 * 旧逻辑在有失败项时也会自动确认并计分，但只有带 aiSuggest 的项实际产生了增量；
 * 因此把这些项视为已计分，重试成功后只给此前失败项补分。
 */
export function inferLegacyScoredIds(
  items: WatchlistCheckItemLike[],
  scoreApplied: boolean | undefined,
): number[] {
  if (!scoreApplied) return [];
  return items
    .filter((item) => Boolean(String(item.aiSuggest || '').trim()))
    .map((item) => Number(item.watchlistId))
    .filter((id) => Number.isFinite(id) && id > 0);
}

const DECISION_DELTA: Record<string, number> = {
  建议购入: 1,
  观望: 0,
  不购入: -1,
};

/**
 * 生成待计分的增量：跳过已计分项，未知建议按 0 处理。
 * 返回项与 applyDecisionScores 的入参一致。
 */
export function buildScoreDeltas(
  items: WatchlistCheckItemLike[],
  scoredIds: Iterable<number>,
): Array<{ watchlistId: number; delta: number }> {
  const scored = new Set<number>();
  for (const id of scoredIds) {
    const numeric = Number(id);
    if (Number.isFinite(numeric)) scored.add(numeric);
  }
  return items
    .filter((item) => !scored.has(Number(item.watchlistId)))
    .map((item) => ({
      watchlistId: Number(item.watchlistId),
      delta: DECISION_DELTA[String(item.aiSuggest || '')] ?? 0,
    }))
    .filter((entry) => Number.isFinite(entry.watchlistId) && entry.watchlistId > 0);
}
