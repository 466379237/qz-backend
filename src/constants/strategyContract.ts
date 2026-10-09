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

/** 战法方向（由后端按权威信号确定性推导，AI 不参与） */
export type StrategyDirection = '看涨' | '看跌' | '中性';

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
  /** 方向：看涨/看跌/中性（按权威信号确定性推导）；无内置计算为 null */
  direction: StrategyDirection | null;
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
  /** MACD战法：最新 DIF（速度） */
  dif?: number | null;
  /** MACD战法：最新 DEA（速度的趋势/平均车速） */
  dea?: number | null;
  /** MACD战法：最新 MACD柱（加速度/动能） */
  macdBar?: number | null;
  /** MACD战法：零轴档位（零轴上方（D档）/零轴下方（R档）） */
  macdZone?: string | null;
  /** MACD战法：金叉/死叉/无 */
  macdCross?: string | null;
  /** MACD战法：交叉位置（水上金叉/水下金叉/水上死叉/水下死叉/无） */
  macdCrossZone?: string | null;
  /** MACD战法：柱变化（红柱放大/缩短、绿柱缩短/放大、走平） */
  macdBarChange?: string | null;
  /** MACD快速战法（6/13/5）：最新 DIF（速度） */
  difFast?: number | null;
  /** MACD快速战法（6/13/5）：最新 DEA（速度的趋势/平均车速） */
  deaFast?: number | null;
  /** MACD快速战法（6/13/5）：最新 MACD柱（加速度/动能） */
  macdBarFast?: number | null;
  /** MACD快速战法（6/13/5）：零轴档位（零轴上方（D档）/零轴下方（R档）） */
  macdFastZone?: string | null;
  /** MACD快速战法（6/13/5）：金叉/死叉/无 */
  macdFastCross?: string | null;
  /** MACD快速战法（6/13/5）：交叉位置（水上金叉/水下金叉/水上死叉/水下死叉/无） */
  macdFastCrossZone?: string | null;
  /** MACD快速战法（6/13/5）：柱变化（红柱放大/缩短、绿柱缩短/放大、走平） */
  macdFastBarChange?: string | null;
  /** OBV能量潮战法：最新 OBV 值（手，量能累计） */
  obv?: number | null;
  /** OBV能量潮战法：OBV 30日均线值（手） */
  obvMa30?: number | null;
  /** OBV能量潮战法：量能状态（OBV位于30日均线上方（量能配合）/下方（量能不济）/粘合） */
  obvState?: string | null;
  /** OBV能量潮战法：OBV 与其均线最近交叉（金叉/死叉/无） */
  obvCross?: string | null;
  /** RSI强弱战法：最新 RSI(14) 值 */
  rsi?: number | null;
  /** RSI强弱战法：区间（超买/超卖/强势区/弱势区/中性） */
  rsiZone?: string | null;
  /** RSI强弱战法：较昨日（上升/下降/持平） */
  rsiChange?: string | null;
}

/** 内置战法契约项：声明输入/输出字段 + 从权威信号产出统一契约 */
export interface BuiltinStrategyContract {
  inputFields: StrategyField[];
  outputFields: StrategyField[];
  /** 从权威信号快照产出统一 signal + values + direction（不改算法，只统一出口形状） */
  build(sig: BuiltinSignalInput): { signal: string | null; values: Record<string, number | string | null>; direction: StrategyDirection | null };
}

const f = (name: string, label: string, type: StrategyFieldType, desc?: string): StrategyField =>
  desc ? { name, label, type, desc } : { name, label, type };

/** 判断字符串是否包含任一关键词 */
const includesAny = (s: string | null | undefined, kws: string[]): boolean =>
  !!s && kws.some((kw) => s.includes(kw));

/**
 * MACD 系列契约工厂（macd / macdFast 共享输出字段与 build 逻辑）
 * 仅输入字段 desc（EMA 周期参数不同）与 pick 选择器不同；build 统一由
 * 零轴档位 + 交叉位置 + 柱变化拼接 signal，values 输出 dif/dea/macdBar/zone/cross/crossZone/barChange
 * @param pick 从权威信号（BuiltinSignalInput）中取出本战法对应的信号字段
 */
function createMacdContract(opts: {
  difDesc: string;
  deaDesc: string;
  macdBarDesc: string;
  pick: (sig: BuiltinSignalInput) => {
    dif: number | null;
    dea: number | null;
    macdBar: number | null;
    zone: string | null;
    cross: string | null;
    crossZone: string | null;
    barChange: string | null;
  };
}): BuiltinStrategyContract {
  return {
    inputFields: [
      f('close', '现价', 'number', '最新收盘价'),
      f('dif', 'DIF', 'number', opts.difDesc),
      f('dea', 'DEA', 'number', opts.deaDesc),
      f('macdBar', 'MACD柱', 'number', opts.macdBarDesc),
    ],
    outputFields: [
      f('signal', '信号', 'string', '零轴档位+交叉位置+柱变化拼接'),
      f('dif', 'DIF', 'number'),
      f('dea', 'DEA', 'number'),
      f('macdBar', 'MACD柱', 'number'),
      f('zone', '零轴档位', 'string', '零轴上方（D档）/零轴下方（R档）'),
      f('cross', '交叉', 'string', '金叉/死叉/无'),
      f('crossZone', '交叉位置', 'string', '水上金叉（强势买入）/水下金叉（反弹，谨慎）/水上死叉（强势股回调）/水下死叉（弱势看空）/无'),
      f('barChange', '柱变化', 'string', '红柱放大（动能增强）/红柱缩短（动能减弱）/绿柱缩短（动能减弱）/绿柱放大（动能增强）/柱走平'),
    ],
    build(sig) {
      const { dif, dea, macdBar, zone, cross, crossZone, barChange } = opts.pick(sig);
      const signal = [zone, crossZone, barChange].filter(Boolean).join('；') || null;
      const values = {
        close: sig.close,
        dif,
        dea,
        macdBar,
        zone,
        cross,
        crossZone,
        barChange,
      };
      // 方向看零轴（MACD 战法方向判别主轴）：上方(D档)看涨、下方(R档)看跌、零轴附近/无 → 中性
      let direction: StrategyDirection | null = '中性';
      if (zone) {
        if (zone.includes('上方')) direction = '看涨';
        else if (zone.includes('下方')) direction = '看跌';
      }
      return { signal, values, direction };
    },
  };
}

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
      let direction: StrategyDirection | null = null;
      if (close != null && warning != null) {
        if (withdrawal != null && close <= withdrawal) signal = '触发撤离';
        else if (close <= warning) signal = '触发警戒';
        else signal = '高于警戒线';
        // 方向：触发警戒/撤离为看跌（跌破警戒/撤离线），高于警戒线为看涨
        direction = close <= warning ? '看跌' : '看涨';
      }
      return { signal, values, direction };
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
      // 方向：空头/死叉 → 看跌；多头/金叉 → 看涨；其余（粘合/无）→ 中性
      const state = sig.ma3Ma8State;
      const cross = sig.ma3Ma8Cross;
      let direction: StrategyDirection = '中性';
      if (includesAny(state, ['空头']) || includesAny(cross, ['死叉'])) direction = '看跌';
      else if (includesAny(state, ['多头']) || includesAny(cross, ['金叉'])) direction = '看涨';
      return { signal, values, direction };
    },
  },

  // MACD战法：零轴档位（方向看零轴）+ 金叉死叉（油门刹车）+ 柱动能（反转看柱子），标准参数 12/26/9
  macd: createMacdContract({
    difDesc: 'EMA(12)-EMA(26)，速度；>0为D档 <0为R档',
    deaDesc: 'EMA(DIF,9)，速度的趋势（平均车速）',
    macdBarDesc: '(DIF-DEA)*2，加速度（动能增减）',
    pick: (sig) => ({
      dif: sig.dif ?? null,
      dea: sig.dea ?? null,
      macdBar: sig.macdBar ?? null,
      zone: sig.macdZone ?? null,
      cross: sig.macdCross ?? null,
      crossZone: sig.macdCrossZone ?? null,
      barChange: sig.macdBarChange ?? null,
    }),
  }),

  // MACD快速战法：参考 MACD 战法延伸的快周期版本，参数 6/13/5，以 6 天为周期更快反应行情变化
  macdFast: createMacdContract({
    difDesc: 'EMA(6)-EMA(13)，速度；>0为D档 <0为R档',
    deaDesc: 'EMA(DIF,5)，速度的趋势（平均车速）',
    macdBarDesc: '(DIF-DEA)*2，加速度（动能增减）',
    pick: (sig) => ({
      dif: sig.difFast ?? null,
      dea: sig.deaFast ?? null,
      macdBar: sig.macdBarFast ?? null,
      zone: sig.macdFastZone ?? null,
      cross: sig.macdFastCross ?? null,
      crossZone: sig.macdFastCrossZone ?? null,
      barChange: sig.macdFastBarChange ?? null,
    }),
  }),

  // OBV能量潮战法：OBV 对比其 30 日均线判断量价配合（上方=资金流入看涨，下方=资金流出看跌）
  obv: {
    inputFields: [
      f('close', '现价', 'number', '最新收盘价'),
      f('obv', 'OBV', 'number', '能量潮累计值（手），收盘涨加量/跌减量'),
      f('obvMa30', 'OBV30日均线', 'number', 'OBV 的 30 日简单移动平均'),
    ],
    outputFields: [
      f('signal', '信号', 'string', '量能状态+交叉拼接'),
      f('obv', 'OBV', 'number'),
      f('obvMa30', 'OBV30日均线', 'number'),
      f('state', '量能状态', 'string', 'OBV位于30日均线上方（量能配合）/下方（量能不济）/粘合'),
      f('cross', '交叉', 'string', '金叉（OBV上穿均线，量能转强）/死叉（OBV下穿均线，量能转弱）/无'),
    ],
    build(sig) {
      const obv = sig.obv ?? null;
      const obvMa30 = sig.obvMa30 ?? null;
      const signal = [sig.obvState, sig.obvCross].filter(Boolean).join('；') || null;
      const values = {
        close: sig.close,
        obv,
        obvMa30,
        state: sig.obvState ?? null,
        cross: sig.obvCross ?? null,
      };
      // 方向看 OBV 与 30 日均线的上下关系：上方=量能配合看涨，下方=量能不济看跌，粘合/缺失 → 中性
      let direction: StrategyDirection | null = '中性';
      if (obv != null && obvMa30 != null) {
        if (obv > obvMa30) direction = '看涨';
        else if (obv < obvMa30) direction = '看跌';
      }
      return { signal, values, direction };
    },
  },

  // RSI强弱战法：RSI(14) 以 50 分界定多空（>50 看涨、<50 看跌），>70 超买 / <30 超卖写信号
  rsi: {
    inputFields: [
      f('close', '现价', 'number', '最新收盘价'),
      f('rsi', 'RSI(14)', 'number', '14 周期相对强弱指标（Wilder 平滑）'),
    ],
    outputFields: [
      f('signal', '信号', 'string', '区间+较昨日变化拼接'),
      f('rsi', 'RSI(14)', 'number'),
      f('zone', '区间', 'string', '超买（>70）/超卖（<30）/强势区（50~70）/弱势区（30~50）/中性（50附近）'),
      f('change', '较昨日', 'string', '上升/下降/持平'),
    ],
    build(sig) {
      const rsi = sig.rsi ?? null;
      const signal = [sig.rsiZone, sig.rsiChange].filter(Boolean).join('；') || null;
      const values = {
        close: sig.close,
        rsi,
        zone: sig.rsiZone ?? null,
        change: sig.rsiChange ?? null,
      };
      // 方向以 50 为界：>50 看涨、<50 看跌、=50 或缺失 → 中性
      let direction: StrategyDirection | null = '中性';
      if (rsi != null) {
        if (rsi > 50) direction = '看涨';
        else if (rsi < 50) direction = '看跌';
      }
      return { signal, values, direction };
    },
  },
};
