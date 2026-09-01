/**
 * 统一信号契约（战法接口唯一形状）
 *
 * 背景：不同战法算法各异、返回值字段名不一（回跌线套餐 vs 38战法），
 * 导致回写与前端展示链路无法统一处理。
 * 约定：所有战法（内置/自建）回写到 strategyAnalysis 数组中的每一项，
 * 一律遵循 StrategySignalResult 结构 —— 算法的值可以不同，接口形状必须统一。
 *
 * 规则：
 * - AI 只写 analysis；signal 与 values 由后端权威计算回写（禁止 AI 编造数值）
 * - 内置战法输出字段 name 沿用现有键（warningPrice/ma3/diffPct…），语义不变
 * - 自建战法无内置算法执行环境：signal=null、values={}
 */

/** 契约字段类型 */
export type StrategyFieldType = 'number' | 'string' | 'bool';

/** 契约字段定义（输入/输出字段通用） */
export interface StrategyField {
  /** 字段名（英文键，输出字段的 name 即 values 的键） */
  name: string;
  /** 显示名（中文） */
  label: string;
  /** 字段类型 */
  type: StrategyFieldType;
  /** 字段说明 */
  desc?: string;
}

/** 统一信号契约：strategyAnalysis 数组元素的标准结构 */
export interface StrategySignalResult {
  /** 维度键 = strategies.strategy_key */
  dimension: string;
  /** AI 白话分析（模型唯一可写字段） */
  analysis: string | null;
  /** 统一信号，如 高于警戒线/触发警戒/触发撤离/多头可持有；无内置计算为 null */
  signal: string | null;
  /** 数值键值对：键 = 输出字段 name，值 = number|string|null */
  values: Record<string, number | string | null>;
}

/** 内置战法信号输入（与 review.service 的 StrategySignals 结构兼容） */
export interface BuiltinSignalInput {
  close: number | null;
  pullbackWarningPrice: number | null;
  pullbackWithdrawalPrice: number | null;
  ma3: number | null;
  ma8: number | null;
  ma3Ma8State: string | null;
  ma3Ma8Cross: string | null;
  diffPct?: number | null;
  /** 较昨日：放大/缩小/持平 */
  diffChange?: '放大' | '缩小' | '持平' | null;
}

/** 内置战法契约项：声明输入/输出字段 + 从权威信号产出统一契约 */
export interface BuiltinStrategyContract {
  inputFields: StrategyField[];
  outputFields: StrategyField[];
  /** 从权威信号快照产出统一 signal + values（不改算法，只统一出口形状） */
  build(sig: BuiltinSignalInput): { signal: string | null; values: Record<string, number | string | null> };
}

const f = (name: string, label: string, type: StrategyFieldType, desc?: string): StrategyField =>
  desc ? { name, label, type, desc } : { name, label, type };

/**
 * 内置战法注册表（key 与 BUILTIN_STRATEGY_KEYS 一一对应）
 * 新增内置战法时在此补充契约与 build 实现
 */
export const BUILTIN_STRATEGY_REGISTRY: Record<string, BuiltinStrategyContract> = {
  // 回跌线套餐：现价 vs 警戒/撤离线三态信号
  pullbackLine: {
    inputFields: [
      f('close', '现价', 'number', '最新收盘价'),
      f('warningPrice', '警戒价', 'number', 'review_holdings 固化值或 stock_pool 实时值'),
      f('withdrawalPrice', '撤离价', 'number', 'review_holdings 固化值或 stock_pool 实时值'),
    ],
    outputFields: [
      f('signal', '信号', 'string', '高于警戒线/触发警戒/触发撤离/数据不足'),
      f('warningPrice', '警戒价', 'number'),
      f('withdrawalPrice', '撤离价', 'number'),
      f('close', '现价', 'number'),
    ],
    build(sig) {
      const close = sig.close;
      const warning = sig.pullbackWarningPrice;
      const withdrawal = sig.pullbackWithdrawalPrice;
      const values = {
        close,
        warningPrice: warning,
        withdrawalPrice: withdrawal,
      };
      // 信号判定与前端展示口径一致：需现价+警戒价；撤离优先级高于警戒
      let signal: string | null = null;
      if (close != null && warning != null) {
        if (withdrawal != null && close <= withdrawal) signal = '触发撤离';
        else if (close <= warning) signal = '触发警戒';
        else signal = '高于警戒线';
      }
      return { signal, values };
    },
  },

  // 均线38战法：MA3/MA8 上下关系 + 交叉信号 + 相差百分比
  ma3ma8: {
    inputFields: [
      f('ma3', '3日平均价', 'number', '近3日收盘均价'),
      f('ma8', '8日平均价', 'number', '近8日收盘均价'),
      f('close', '现价', 'number', '最新收盘价'),
    ],
    outputFields: [
      f('signal', '信号', 'string', 'state 与 cross 拼接'),
      f('ma3', 'MA3', 'number'),
      f('ma8', 'MA8', 'number'),
      f('state', '上下关系', 'string', '多头可持有/空头减仓/粘合'),
      f('cross', '交叉', 'string', '金叉(买入)/死叉(卖出)/无'),
      f('diffPct', '相差%', 'number', '(MA3-MA8)/MA8*100，正=多头'),
      f('diffChange', '较昨日', 'string', '放大/缩小/持平'),
    ],
    build(sig) {
      const signal = [sig.ma3Ma8State, sig.ma3Ma8Cross].filter(Boolean).join('；') || null;
      const values = {
        close: sig.close,
        ma3: sig.ma3,
        ma8: sig.ma8,
        state: sig.ma3Ma8State,
        cross: sig.ma3Ma8Cross,
        diffPct: sig.diffPct ?? null,
        diffChange: sig.diffChange ?? null,
      };
      return { signal, values };
    },
  },
};
