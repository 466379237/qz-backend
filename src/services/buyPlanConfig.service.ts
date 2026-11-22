import { sysConfigService } from './sysConfig.service.js';
import { BUY_PLAN_CONFIG_GROUP, BUY_PLAN_CONFIG_DEFAULTS } from '../constants/buyPlanParams.js';

/**
 * 买入计划 / 违纪检测配置读取（DB 值优先，缺失回退常量默认值）
 *
 * 与 doTConfig.service.ts 同一口径：
 *   - 不进程内缓存，每次读 sys_configs（与埋点总开关 analytics_enabled 的处置一致）；
 *   - 默认值只存在于 constants/buyPlanParams.ts，避免「迁移 SQL 一套、代码一套」。
 */
export interface BuyPlanConfig {
  enabled: boolean;
  autoCheck: boolean;
  validTradingDays: number;
  qtyTolerance: number;
}

export async function loadBuyPlanConfig(): Promise<BuyPlanConfig> {
  const rows = await sysConfigService.getList(BUY_PLAN_CONFIG_GROUP);
  const map = new Map<string, string>(rows.map((row) => [row.configKey, row.configValue]));

  const readBool = (key: string, fallback: boolean) => {
    const raw = map.get(key);
    if (raw === undefined || raw === '') return fallback;
    return raw === '1' || raw.toLowerCase() === 'true';
  };
  const readInt = (key: string, fallback: number) => {
    const n = Number(map.get(key));
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
  };

  return {
    enabled: readBool('review_buy_plan_enabled', BUY_PLAN_CONFIG_DEFAULTS.enabled),
    autoCheck: readBool('discipline_auto_check_enabled', BUY_PLAN_CONFIG_DEFAULTS.autoCheck),
    validTradingDays: Math.max(1, readInt('buy_plan_valid_trading_days', BUY_PLAN_CONFIG_DEFAULTS.validTradingDays)),
    qtyTolerance: readInt('discipline_qty_tolerance', BUY_PLAN_CONFIG_DEFAULTS.qtyTolerance),
  };
}
