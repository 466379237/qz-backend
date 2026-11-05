import {
  STOCK_EVAL_SECTOR_LINKED_VALUES,
  STOCK_EVAL_STABILIZED_VALUES,
  STOCK_EVAL_SUGGEST_VALUES,
  STOCK_EVAL_VOLUME_CHANGE_VALUES,
} from '../../../../constants/stockEval.js';

/**
 * 股票测评输出枚举归一（单一事实源，legacy 与工作流共用）
 *
 * 背景：模型经常把枚举字段写成整句（如 suggest=「关注下一期股东户数…」），
 * legacy 路径在 normalizeParsed 里做关键词归一；B5 工作流路径若不做同口径归一，
 * outputContractValidate 会直接以「字段不在枚举内」判失败，导致灰度命中即失败。
 * 因此把归一提为纯函数，两条路径都引用同一份实现。
 */

export function normalizeSuggestValue(value: string): string {
  const s = String(value || '').trim();
  if (!s) return '';
  if ((STOCK_EVAL_SUGGEST_VALUES as readonly string[]).includes(s)) return s;
  if (/不建议|回避|卖出|减持/.test(s)) return '不建议';
  if (/观望|中性|持有观察|谨慎/.test(s)) return '观望';
  if (/关注|建议关注|买入|看好|增持/.test(s)) return '关注';
  return s;
}

export function normalizeVolumeChangeValue(value: string): string {
  const s = String(value || '').trim();
  if (!s) return '';
  if ((STOCK_EVAL_VOLUME_CHANGE_VALUES as readonly string[]).includes(s)) return s;
  if (/放量|明显放量|放量上涨|放量下跌/.test(s)) return '放量';
  if (/缩量|明显缩量|地量/.test(s)) return '缩量';
  if (/平量|持平|相当|变化不大/.test(s)) return '平量';
  return s;
}

export function normalizeSectorLinkedValue(value: string): string {
  const s = String(value || '').trim();
  if (!s) return '';
  if ((STOCK_EVAL_SECTOR_LINKED_VALUES as readonly string[]).includes(s)) return s;
  if (/弱联动|部分联动|相关性弱|弱相关/.test(s)) return '弱联动';
  if (/^(是|有|联动|强联动|高度联动)/.test(s) || /联动明显|同步/.test(s)) return '是';
  if (/^(否|无|不联动|背离)/.test(s) || /走势背离|独立行情/.test(s)) return '否';
  return s;
}

export function normalizePriceStabilizedValue(value: string): string {
  const s = String(value || '').trim();
  if (!s) return '';
  if ((STOCK_EVAL_STABILIZED_VALUES as readonly string[]).includes(s)) return s;
  if (/不适用|未下跌|上涨中|横盘未跌/.test(s)) return '不适用';
  if (/^(是|已企稳|企稳)/.test(s) || /止跌|筑底|稳住/.test(s)) return '是';
  if (/^(否|未企稳|继续下跌)/.test(s) || /仍在下跌|破位/.test(s)) return '否';
  return s;
}

/**
 * 对单股结果对象做枚举字段归一（原地修改）
 * 只处理已存在的字段，不凭空补值；suggest 缺失时回落到 advice（与 legacy 口径一致）。
 */
export function normalizeStockEvalEnums(target: Record<string, any> | null | undefined): void {
  if (!target || typeof target !== 'object') return;
  const suggestSource = target.suggest ?? target.recommendation ?? target['建议'];
  const suggest = normalizeSuggestValue(String(suggestSource ?? target.advice ?? ''));
  if (suggest) target.suggest = suggest;

  const volumeChange = normalizeVolumeChangeValue(String(target.volumeChange ?? target.volChange ?? ''));
  if (volumeChange) target.volumeChange = volumeChange;

  const sectorLinked = normalizeSectorLinkedValue(String(target.sectorLinked ?? target.boardLinked ?? ''));
  if (sectorLinked) target.sectorLinked = sectorLinked;

  const stabilized = normalizePriceStabilizedValue(String(target.priceStabilized ?? target.stabilized ?? ''));
  if (stabilized) target.priceStabilized = stabilized;
}
