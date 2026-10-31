import { sysConfigService } from './sysConfig.service.js';
import {
  DOT_CONFIG_DEFINITIONS,
  DOT_CONFIG_GROUP,
  DOT_FEE_DEFAULTS,
  DOT_WATCH_MAX_DEFAULT,
} from '../constants/doTParams.js';
import type { DoTFeeParams } from '../constants/doTParams.js';

/**
 * 日内做T 配置读取（DB 值优先，缺失回退常量默认值）
 * 规则引擎与接口共用同一份口径，禁止在服务里硬编码第二套费率。
 */

export interface DoTConfig {
  fee: DoTFeeParams;
  threshold: {
    targetRateDefault: number;
    cashReserveRatio: number;
    maxPositionRatio: number;
  };
  /** 监听名单上限（「准备做T」名单，不含做T 记录本身） */
  watch: {
    max: number;
  };
}

export async function loadDoTConfig(): Promise<DoTConfig> {
  const rows = await sysConfigService.getList(DOT_CONFIG_GROUP);
  const map = new Map<string, string>(rows.map((row) => [row.configKey, row.configValue]));
  const readNum = (key: string, fallback: number) => {
    const raw = map.get(key);
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    fee: {
      commissionRate: readNum('do_t_commission_rate', DOT_FEE_DEFAULTS.commissionRate),
      minCommission: readNum('do_t_min_commission', DOT_FEE_DEFAULTS.minCommission),
      stampTaxRate: readNum('do_t_stamp_tax_rate', DOT_FEE_DEFAULTS.stampTaxRate),
      transferFeeRate: readNum('do_t_transfer_fee_rate', DOT_FEE_DEFAULTS.transferFeeRate),
      otherFeeRate: readNum('do_t_other_fee_rate', DOT_FEE_DEFAULTS.otherFeeRate),
    },
    threshold: {
      targetRateDefault: readNum('do_t_target_rate_default', 0.005),
      cashReserveRatio: readNum('do_t_cash_reserve_ratio', 0.1),
      maxPositionRatio: readNum('do_t_max_position_ratio', 0.4),
    },
    watch: {
      max: readNum('do_t_watch_max', DOT_WATCH_MAX_DEFAULT),
    },
  };
}

/** 配置回显（区分 DB 值与默认值，供 GET /do-t/settings） */
export async function getDoTSettings() {
  const rows = await sysConfigService.getList(DOT_CONFIG_GROUP);
  const map = new Map<string, string>(rows.map((row) => [row.configKey, row.configValue]));
  return {
    group: DOT_CONFIG_GROUP,
    items: DOT_CONFIG_DEFINITIONS.map((item) => ({
      key: item.key,
      name: item.name,
      description: item.description,
      defaultValue: item.defaultValue,
      value: map.get(item.key) ?? item.defaultValue,
      source: map.has(item.key) ? 'db' : 'default',
    })),
  };
}
