import { sysConfigService } from './sysConfig.service.js';
import { getBeijingParts } from '../utils/beijingTime.js';
import { logger } from '../utils/logger.js';

/**
 * 复盘行情适合度 → 全系统主题色
 *
 * 为什么单独抽服务：
 *   1) 判定规则（日期兜底 + AI 结论映射）是纯逻辑，抽出来可离线验证，不依赖 DB/网络；
 *   2) 写库复用 sysConfigService，保持与前端主题功能同一份 `ui_theme` 契约；
 *   3) 复盘链路只负责「何时调用」，主题写失败不应影响复盘结果，调用方统一 try/catch。
 *
 * 规则（与前端 ThemeKey 对齐）：
 *   - 北京日期 >= 16 号：无论 AI 结论如何，强制 alert（月末防守期）；
 *   - 1~15 号：SUITABLE → relax / NEUTRAL → normal / UNSUITABLE → alert；
 *   - 结论缺失或非法：不改主题（16 号起仍强制 alert）。
 */

/** 主题配置键（与 qz-web/src/constants/theme.ts 保持一致） */
export const THEME_CONFIG_KEY = 'ui_theme';
/** 主题配置分组（常用设置「外观设置」） */
export const THEME_CONFIG_GROUP = 'appearance';
/** 主题配置名称 */
export const THEME_CONFIG_NAME = '系统主题色';

/** 主题 key */
export type ThemeKey = 'normal' | 'relax' | 'alert';
/** 行情适合度枚举（AI 总览 summary.marketSuitability） */
export type MarketSuitability = 'SUITABLE' | 'NEUTRAL' | 'UNSUITABLE';

/** 月末防守期起始日：16 号（含）至月底强制警戒 */
export const MONTH_END_ALERT_DAY = 16;

/** 适合度别名 → 枚举（兼容模型输出中文/大小写差异） */
const SUITABILITY_ALIASES: Record<string, MarketSuitability> = {
  SUITABLE: 'SUITABLE',
  '适合': 'SUITABLE',
  '适合投资': 'SUITABLE',
  '可投资': 'SUITABLE',
  '积极': 'SUITABLE',
  NEUTRAL: 'NEUTRAL',
  '中性': 'NEUTRAL',
  '观望': 'NEUTRAL',
  '一般': 'NEUTRAL',
  UNSUITABLE: 'UNSUITABLE',
  '不适合': 'UNSUITABLE',
  '不适合投资': 'UNSUITABLE',
  '回避': 'UNSUITABLE',
  '谨慎': 'UNSUITABLE',
};

/** 把 AI 输出归一化为适合度枚举；无法识别返回 null（调用方按“保持当前主题”处理） */
export function normalizeMarketSuitability(raw: unknown): MarketSuitability | null {
  const text = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!text) return null;
  return SUITABILITY_ALIASES[text] ?? null;
}

/**
 * 纯函数：按北京日期与适合度得出目标主题 key
 * @param dayOfMonth 北京日期（1~31）
 * @param suitability 归一化后的适合度，缺失传 null
 * @returns 目标 key；null 表示保持当前主题不变
 */
export function resolveReviewThemeKey(
  dayOfMonth: number,
  suitability: MarketSuitability | null,
): ThemeKey | null {
  const day = Number(dayOfMonth);
  if (!Number.isFinite(day) || day < 1 || day > 31) return null;
  // 日期兜底优先：16 号起至月底一律警戒，忽略 AI 结论
  if (day >= MONTH_END_ALERT_DAY) return 'alert';
  if (suitability === 'SUITABLE') return 'relax';
  if (suitability === 'NEUTRAL') return 'normal';
  if (suitability === 'UNSUITABLE') return 'alert';
  return null;
}

export interface ReviewThemeDecision {
  /** 实际生效的主题 key；null = 保持当前主题 */
  themeKey: ThemeKey | null;
  /** 北京日期（1~31） */
  dayOfMonth: number;
  /** 归一化后的行情适合度；null = AI 未给出有效结论 */
  suitability: MarketSuitability | null;
}

/** 写入/更新 ui_theme；值相同时不写库（幂等，避免无意义更新） */
async function applyThemeKey(themeKey: ThemeKey): Promise<boolean> {
  const existing = await sysConfigService.getByKey(THEME_CONFIG_KEY);
  if (existing) {
    if (String(existing.configValue) === themeKey) return false;
    await sysConfigService.update(Number(existing.id), { configValue: themeKey });
    return true;
  }
  await sysConfigService.create({
    configKey: THEME_CONFIG_KEY,
    configName: THEME_CONFIG_NAME,
    configValue: themeKey,
    configGroup: THEME_CONFIG_GROUP,
    description: '全系统主题色（normal=正常 / relax=轻松 / alert=警戒；由复盘行情适合度与日期规则自动维护）',
  });
  return true;
}

/**
 * 复盘 AI 完成时调用：根据 summary 里的适合度结论 + 北京日期切换系统主题色
 * 注意：本方法可能抛错（DB 异常），复盘链路必须捕获，不能影响复盘完成状态。
 */
async function applyFromSummary(
  summary: Record<string, any> | null | undefined,
  nowMs: number = Date.now(),
): Promise<ReviewThemeDecision> {
  const source = summary && typeof summary === 'object' ? summary : {};
  const { dateKey } = getBeijingParts(nowMs);
  const dayOfMonth = Number(dateKey.slice(8, 10));
  const suitability = normalizeMarketSuitability(
    (source as Record<string, any>).marketSuitability
      ?? (source as Record<string, any>).market_suitability,
  );
  const themeKey = resolveReviewThemeKey(dayOfMonth, suitability);

  if (!themeKey) {
    logger.info(
      `[review-theme] 保持当前主题: day=${dayOfMonth}, suitability=${suitability ?? 'none'}`,
    );
    return { themeKey, dayOfMonth, suitability };
  }

  const changed = await applyThemeKey(themeKey);
  logger.info(
    `[review-theme] 主题色已判定: day=${dayOfMonth}, suitability=${suitability ?? 'none'}, `
    + `theme=${themeKey}, changed=${changed}`,
  );
  return { themeKey, dayOfMonth, suitability };
}

export const reviewThemeService = {
  normalizeMarketSuitability,
  resolveReviewThemeKey,
  applyFromSummary,
};
