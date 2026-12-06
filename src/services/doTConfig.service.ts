import { sysConfigService } from './sysConfig.service.js';
import {
  DOT_CONFIG_DEFINITIONS,
  DOT_CONFIG_GROUP,
  DOT_ALERT_DEFAULTS,
  DOT_FEE_DEFAULTS,
  DOT_WATCH_CLOSE_TIME_DEFAULT,
  DOT_WATCH_MAX_DEFAULT,
  DOT_WATCH_WEEK_TRADING_DAYS_DEFAULT,
} from '../constants/doTParams.js';
import type { DoTFeeParams } from '../constants/doTParams.js';
import {
  DOT_EXPIRY_DEFAULT_DAYS,
  DOT_EXPIRY_ENABLED_DEFAULT,
  DOT_EXPIRY_MAX_DAYS,
} from '../utils/doTExpiry.js';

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
  /** 监听名单上限与到期口径（「准备做T」名单，不含做T 记录本身） */
  watch: {
    max: number;
    /** 到期收敛时刻 HH:mm（交易日收盘） */
    closeTime: string;
    /** 「1周」按交易日计数的天数 */
    weekTradingDays: number;
  };
  /** P1 调度器与提醒口径（交易时段轮询、去重/冷却/静音） */
  alert: {
    /** 尾盘决策提示时点 HH:mm（两方向共用） */
    lateTime: string;
    /** 常规行情检查间隔（秒） */
    intervalSec: number;
    /** 同条件提醒冷却（分钟） */
    cooldownMin: number;
    /** 同股同条件每日提醒上限 */
    maxPerCondition: number;
    /** 默认静音时长（分钟） */
    muteMin: number;
  };
  /** 做T 记录有效期口径（到期后不再冲减持股差额，逾期量转为「欠仓」提示清理） */
  expire: {
    /** 总开关：关闭后回退旧口径（所有未完成记录都参与冲减） */
    enabled: boolean;
    /** validDays 缺失 / 非法时的默认有效期（交易日） */
    defaultDays: number;
    /** validDays = 0（长期有效）的兜底上限（交易日） */
    maxDays: number;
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
  const readText = (key: string, fallback: string) => {
    const raw = map.get(key);
    return raw && /^\d{2}:\d{2}$/.test(raw) ? raw : fallback;
  };
  const readBool = (key: string, fallback: boolean) => {
    const raw = map.get(key);
    if (raw === undefined || raw === null || raw === '') return fallback;
    return raw === 'true' || raw === '1';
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
      closeTime: readText('do_t_watch_close_time', DOT_WATCH_CLOSE_TIME_DEFAULT),
      weekTradingDays: readNum('do_t_watch_week_trading_days', DOT_WATCH_WEEK_TRADING_DAYS_DEFAULT),
    },
    alert: {
      lateTime: readText('do_t_late_time', DOT_ALERT_DEFAULTS.lateTime),
      intervalSec: readNum('do_t_alert_interval_sec', DOT_ALERT_DEFAULTS.intervalSec),
      cooldownMin: readNum('do_t_alert_cooldown_min', DOT_ALERT_DEFAULTS.cooldownMin),
      maxPerCondition: readNum('do_t_alert_max_per_condition', DOT_ALERT_DEFAULTS.maxPerCondition),
      muteMin: readNum('do_t_alert_mute_min', DOT_ALERT_DEFAULTS.muteMin),
    },
    expire: {
      enabled: readBool('do_t_expire_enabled', DOT_EXPIRY_ENABLED_DEFAULT),
      defaultDays: Math.max(1, readNum('do_t_expire_default_days', DOT_EXPIRY_DEFAULT_DAYS)),
      maxDays: Math.max(1, readNum('do_t_expire_max_days', DOT_EXPIRY_MAX_DAYS)),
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
