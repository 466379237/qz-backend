/**
 * 四角色观点差异度评估（纯函数，无 IO）
 *
 * 为什么需要：A（单请求四角色）把四个角色塞进一次请求后，模型极易「一个观点换个说法」，
 * 四个角色互相替对方辩解，汇总价值被稀释。调用方在 single_pass 成功后用它判断
 * 「这四段观点是否只是同一个结论的复述」，同质化则回退两段式（B），
 * 让每个角色重新独立产出观点。
 *
 * 判定口径（可解释、可复现，不依赖模型自评）：
 *   1) 文本归一：去空白与标点、英文小写，只保留汉字/字母/数字；
 *   2) 相似度：字符二元组（bigram）Jaccard 相似度，取值 0~1；
 *   3) 单股同质化：该股至少 2 个非空角色观点，且两两相似度均值 ≥ 阈值（默认 0.85）；
 *   4) 整批同质化：同质化股票数 / 有多角色观点的股票数 ≥ 0.6。
 * 只做「是否回退」的保守判断：宁可多跑一次两段式，也不接受四段复述当四角色。
 */

export interface RoleViewDiversityOptions {
  /** 单股平均相似度阈值（0~1），默认 0.85 */
  similarityThreshold?: number;
  /** 整批同质化占比阈值（0~1），默认 0.6 */
  homogeneousRatioThreshold?: number;
}

export interface RoleViewDiversityResult {
  /** 参与比较的角色 key（按调用方传入顺序） */
  roleKeys: string[];
  /** 含至少 2 个非空观点的股票数 */
  comparableStockCount: number;
  /** 被判为同质化的股票数 */
  homogeneousStockCount: number;
  /** 全部可比股票的平均相似度（0~1；无可比数据时为 0） */
  avgSimilarity: number;
  /** 不同观点文本数 / 观点总数（1 表示完全分散，接近 1/角色数 表示复述） */
  distinctRatio: number;
  /** 是否判定为同质化（true=建议回退两段式） */
  homogeneous: boolean;
  /** 判定说明（用于 request_log 与日志） */
  reason: string | null;
}

/** 文本归一：去空白/标点，英文小写；只保留中日韩汉字、字母、数字 */
export function normalizeRoleViewText(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
}

/** 字符二元组集合；长度不足 2 时退化为单字符集合 */
function bigramSet(text: string): Set<string> {
  const set = new Set<string>();
  if (!text) return set;
  if (text.length < 2) {
    set.add(text);
    return set;
  }
  for (let i = 0; i + 1 < text.length; i++) set.add(text.slice(i, i + 2));
  return set;
}

/** 字符二元组 Jaccard 相似度（0~1） */
export function roleViewSimilarity(a: unknown, b: unknown): number {
  const left = bigramSet(normalizeRoleViewText(a));
  const right = bigramSet(normalizeRoleViewText(b));
  if (!left.size || !right.size) return 0;
  let intersect = 0;
  for (const token of left) {
    if (right.has(token)) intersect += 1;
  }
  const union = left.size + right.size - intersect;
  return union > 0 ? intersect / union : 0;
}

/**
 * 评估一批股票的四角色观点差异度
 * @param stocks 解析结果里的 stocks[]（每项可含 roleViews 对象）
 * @param roleKeys 期望的角色 key（按配置顺序）
 */
export function assessRoleViewDiversity(
  stocks: Array<Record<string, any>>,
  roleKeys: string[],
  options: RoleViewDiversityOptions = {},
): RoleViewDiversityResult {
  const threshold = options.similarityThreshold ?? 0.85;
  const ratioThreshold = options.homogeneousRatioThreshold ?? 0.6;
  const keys = roleKeys.filter((k) => !!String(k ?? '').trim());

  let comparableStockCount = 0;
  let homogeneousStockCount = 0;
  let similaritySum = 0;
  let similarityPairs = 0;
  let viewTotal = 0;
  const distinctViews = new Set<string>();

  for (const stock of Array.isArray(stocks) ? stocks : []) {
    const views = stock?.roleViews && typeof stock.roleViews === 'object' ? stock.roleViews : null;
    if (!views) continue;
    const texts = keys
      .map((key) => String(views[key] ?? '').trim())
      .filter(Boolean);
    if (!texts.length) continue;
    viewTotal += texts.length;
    for (const text of texts) distinctViews.add(normalizeRoleViewText(text));
    if (texts.length < 2) continue;

    comparableStockCount += 1;
    let stockSimilaritySum = 0;
    let stockPairs = 0;
    for (let i = 0; i < texts.length; i++) {
      for (let j = i + 1; j < texts.length; j++) {
        const similarity = roleViewSimilarity(texts[i], texts[j]);
        stockSimilaritySum += similarity;
        similarityPairs += 1;
        stockPairs += 1;
      }
    }
    if (stockPairs > 0) {
      const stockAvg = stockSimilaritySum / stockPairs;
      similaritySum += stockAvg;
      if (stockAvg >= threshold) homogeneousStockCount += 1;
    }
  }

  const avgSimilarity = comparableStockCount > 0 ? similaritySum / comparableStockCount : 0;
  const distinctRatio = viewTotal > 0 ? distinctViews.size / viewTotal : 0;
  const homogeneousRatio = comparableStockCount > 0 ? homogeneousStockCount / comparableStockCount : 0;
  const homogeneous = comparableStockCount > 0 && homogeneousRatio >= ratioThreshold;

  return {
    roleKeys: keys,
    comparableStockCount,
    homogeneousStockCount,
    avgSimilarity: Math.round(avgSimilarity * 1000) / 1000,
    distinctRatio: Math.round(distinctRatio * 1000) / 1000,
    homogeneous,
    reason: homogeneous
      ? `角色观点同质化：${homogeneousStockCount}/${comparableStockCount} 只股票的四视角平均相似度 ≥ ${threshold}`
      : null,
  };
}
