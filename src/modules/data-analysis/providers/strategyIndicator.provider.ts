import { and, asc, desc, eq, inArray, isNull, lt } from 'drizzle-orm';
import { generateUuid } from '../../../utils/uuid.js';
import { getDb } from '../../../config/database.js';
import { strategies, stockMaDiffHistory, stockStrategyDirection } from '../../../db/schema.js';
import { logger } from '../../../utils/logger.js';
import { dataFetch } from '../../data-fetch/index.js';
import { stockPoolService } from '../../../services/stockPool.service.js';
import { calcStockIndicators, calcMa3Ma8, calcMacd, calcObv, calcRsi } from '../../../utils/techIndicators.js';
import { BUILTIN_STRATEGY_KEYS } from '../../../constants/assessmentStrategies.js';
import { BUILTIN_STRATEGY_REGISTRY, type StrategySignalResult } from '../../../constants/strategyContract.js';
import { roundPriceByType } from '../../../utils/securityType.js';

/**
 * 战法维度权威信号（后端计算，禁止 AI 编造数值）
 * 复盘与股票测评共用：同一份信号计算/回写/历史持久化，一处修改处处同步
 */
export type StrategySignals = {
  close: number | null;                  // 最新收盘价
  pullbackWarningPrice: number | null;   // 回跌线-警戒价
  pullbackWithdrawalPrice: number | null; // 回跌线-撤离价
  ma3: number | null;                    // 38战法 MA3
  ma8: number | null;                    // 38战法 MA8
  ma3Ma8State: string | null;            // 多头可持有/空头减仓/粘合
  ma3Ma8Cross: string | null;            // 金叉(买入)/死叉(卖出)/无
  /** 38战法：MA3 相对 MA8 相差百分比（(MA3-MA8)/MA8*100，正=多头） */
  diffPct?: number | null;
  /** 最近一次历史相差百分比（用于对比放大/缩小） */
  prevDiffPct?: number | null;
  /** 较昨日：放大/缩小/持平 */
  diffChange?: '放大' | '缩小' | '持平' | null;
  /** MACD战法：最新 DIF（速度） */
  dif: number | null;
  /** MACD战法：最新 DEA（速度的趋势/平均车速） */
  dea: number | null;
  /** MACD战法：最新 MACD柱（加速度/动能） */
  macdBar: number | null;
  /** MACD战法：零轴档位（零轴上方（D档）/零轴下方（R档）） */
  macdZone: string | null;
  /** MACD战法：最近交叉（近2个有效点金叉/死叉/无） */
  macdCross: string | null;
  /** MACD战法：交叉位置（水上金叉/水下金叉/水上死叉/水下死叉/无） */
  macdCrossZone: string | null;
  /** MACD战法：柱变化（红柱放大/缩短、绿柱缩短/放大、走平） */
  macdBarChange: string | null;
  /** MACD快速战法（6/13/5）：最新 DIF（速度） */
  difFast: number | null;
  /** MACD快速战法（6/13/5）：最新 DEA（速度的趋势/平均车速） */
  deaFast: number | null;
  /** MACD快速战法（6/13/5）：最新 MACD柱（加速度/动能） */
  macdBarFast: number | null;
  /** MACD快速战法（6/13/5）：零轴档位（零轴上方（D档）/零轴下方（R档）） */
  macdFastZone: string | null;
  /** MACD快速战法（6/13/5）：最近交叉（近2个有效点金叉/死叉/无） */
  macdFastCross: string | null;
  /** MACD快速战法（6/13/5）：交叉位置（水上金叉/水下金叉/水上死叉/水下死叉/无） */
  macdFastCrossZone: string | null;
  /** MACD快速战法（6/13/5）：柱变化（红柱放大/缩短、绿柱缩短/放大、走平） */
  macdFastBarChange: string | null;
  /** OBV能量潮战法：最新 OBV 值（手，量能累计） */
  obv: number | null;
  /** OBV能量潮战法：OBV 30日均线值（手） */
  obvMa30: number | null;
  /** OBV能量潮战法：量能状态（均线上方=量能配合/下方=量能不济/粘合） */
  obvState: string | null;
  /** OBV能量潮战法：OBV 与其均线最近交叉（金叉/死叉/无） */
  obvCross: string | null;
  /** RSI强弱战法：最新 RSI(14) 值 */
  rsi: number | null;
  /** RSI强弱战法：区间（超买/超卖/强势区/弱势区/中性） */
  rsiZone: string | null;
  /** RSI强弱战法：较昨日（上升/下降/持平） */
  rsiChange: string | null;
};

/** 启用战法元数据（strategies 表，AI 战法维度唯一事实来源） */
export type EnabledStrategyMeta = {
  strategyKey: string;
  strategyName: string;
  description: string | null;
};

/** 内置战法维度说明文案（与内置信号计算实现一一对应；自建战法回退用名称+描述） */
const BUILTIN_STRATEGY_DIM_DESC: Record<string, string> = {
  pullbackLine: '回跌线套餐（默认，警戒/撤离线触发状态）',
  ma3ma8: '38战法（MA3/MA8 上下关系与金叉/死叉信号）',
  macd: 'MACD战法（零轴定方向、柱子看动能、金叉死叉定买卖）',
  macdFast: 'MACD快速战法（6/13/5 快周期，更快反应行情变化）',
  obv: 'OBV能量潮战法（量能资金流向，OBV 对比 30 日均线判断量价配合）',
  rsi: 'RSI强弱战法（14周期相对强弱，50分界定多空，>70超买/<30超卖）',
};

/** 紧凑格式化量能数值（手）：<1万 原值、≥1万 x.xx万手、≥1亿 x.xx亿手（仅快照文本展示用） */
function formatHand(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return '?';
  const abs = Math.abs(v);
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)}亿手`;
  if (abs >= 1e4) return `${(v / 1e4).toFixed(2)}万手`;
  return `${v.toFixed(0)}手`;
}

/**
 * 战法指标共享服务
 * 统一承载：启用战法清单、战法维度权威快照、统一信号契约回写、MA3/MA8 相差历史持久化。
 * 复盘流程（review.service）与股票测评流程（stockEval.service）共用，保证战法口径一致。
 */
class StrategyIndicatorService {
  /** 取序列最后一个有效值（从后向前找首个非 null 数值），无则返回 null */
  private lastValid(series: Array<number | null>): { value: number; index: number } | null {
    for (let i = series.length - 1; i >= 0; i--) {
      const v = series[i];
      if (v != null && Number.isFinite(v)) return { value: v, index: i };
    }
    return null;
  }

  /** 38战法：MA3 与 MA8 最近一次交叉判定（金叉=买入、死叉=卖出） */
  private detectMa3Ma8Cross(ma3: Array<number | null>, ma8: Array<number | null>): string | null {
    const validIdx: number[] = [];
    for (let i = 0; i < ma3.length; i++) {
      if (ma3[i] != null && ma8[i] != null) validIdx.push(i);
    }
    if (validIdx.length < 2) return null;
    const cur = validIdx[validIdx.length - 1];
    const prev = validIdx[validIdx.length - 2];
    const prevMa3 = ma3[prev]!;
    const prevMa8 = ma8[prev]!;
    const curMa3 = ma3[cur]!;
    const curMa8 = ma8[cur]!;
    if (prevMa3 <= prevMa8 && curMa3 > curMa8) return '近2个有效点金叉（买入信号）';
    if (prevMa3 >= prevMa8 && curMa3 < curMa8) return '近2个有效点死叉（卖出信号）';
    return null;
  }

  /** MACD战法：DIF 与 DEA 最近一次交叉判定（金叉=踩油门/买入，死叉=踩刹车/卖出） */
  private detectMacdCross(dif: Array<number | null>, dea: Array<number | null>): string | null {
    const validIdx: number[] = [];
    for (let i = 0; i < dif.length; i++) {
      if (dif[i] != null && dea[i] != null) validIdx.push(i);
    }
    if (validIdx.length < 2) return null;
    const cur = validIdx[validIdx.length - 1];
    const prev = validIdx[validIdx.length - 2];
    const prevDif = dif[prev]!;
    const prevDea = dea[prev]!;
    const curDif = dif[cur]!;
    const curDea = dea[cur]!;
    if (prevDif <= prevDea && curDif > curDea) return '近2个有效点金叉';
    if (prevDif >= prevDea && curDif < curDea) return '近2个有效点死叉';
    return null;
  }

  /** MACD战法：柱状图变化判定（加速度动能增减，反转看柱子） */
  private detectMacdBarChange(bar: Array<number | null>): string | null {
    const validIdx: number[] = [];
    for (let i = 0; i < bar.length; i++) {
      if (bar[i] != null && Number.isFinite(bar[i])) validIdx.push(i);
    }
    if (validIdx.length < 2) return null;
    const cur = bar[validIdx[validIdx.length - 1]]!;
    const prev = bar[validIdx[validIdx.length - 2]]!;
    if (cur === prev) return '柱走平';
    if (cur > 0) return cur > prev ? '红柱放大（动能增强）' : '红柱缩短（动能减弱）';
    return cur < prev ? '绿柱放大（动能增强）' : '绿柱缩短（动能减弱）';
  }

  /**
   * 查询用户启用战法清单（strategies 表 enabled=1，按 sort/id 升序）。
   * AI 战法维度唯一事实来源：启用战法决定快照文本、权威回写数组与 AI 提示词维度清单。
   * 查询失败或表异常时回退内置战法（pullbackLine/ma3ma8），保证 AI 主流程不阻断。
   */
  async getEnabledStrategyMetas(userId: number): Promise<EnabledStrategyMeta[]> {
    try {
      const db = getDb();
      const rows = await db
        .select({
          strategyKey: strategies.strategyKey,
          strategyName: strategies.strategyName,
          description: strategies.description,
        })
        .from(strategies)
        .where(and(eq(strategies.userId, userId), eq(strategies.enabled, true), isNull(strategies.deletedAt)))
        .orderBy(asc(strategies.sort), asc(strategies.id));
      if (rows.length === 0) return [];
      return rows.map((r) => ({
        strategyKey: r.strategyKey,
        strategyName: r.strategyName,
        description: r.description || null,
      }));
    } catch (error: any) {
      logger.warn(`查询启用战法失败，回退内置战法: ${error?.message || error}`);
      return BUILTIN_STRATEGY_KEYS.map((k) => ({
        strategyKey: k,
        strategyName: k === 'ma3ma8'
          ? '均线38战法'
          : k === 'macd'
            ? 'MACD战法'
            : k === 'macdFast'
              ? 'MACD快速战法'
              : k === 'obv'
                ? 'OBV能量潮战法'
                : k === 'rsi'
                  ? 'RSI相对强弱战法'
                  : '回跌线套餐',
        description: null,
      }));
    }
  }

  /**
   * 构建【战法维度说明】提示词段：内置战法用固定文案，自建战法用「名称（描述）」。
   * 无启用战法时返回空串（调用方 filter(Boolean) 自动剔除）。
   */
  buildStrategyDimHint(metas: EnabledStrategyMeta[]): string {
    if (!metas.length) return '';
    const parts = metas.map((m) => {
      const builtinDesc = BUILTIN_STRATEGY_DIM_DESC[m.strategyKey];
      return `${m.strategyKey}=${builtinDesc || (m.description ? `${m.strategyName}（${m.description}）` : m.strategyName)}`;
    });
    return `【战法维度说明】strategyAnalysis dimension 含义：${parts.join('；')}。`;
  }

  /**
   * 构建战法维度权威快照（仅战法维度，供 AI 提示词注入 + 统一信号回写）。
   * 拉取日K并确定性计算：回跌线 / 38战法(MA3MA8) / MACD战法 / MACD快速战法；
   * 仅输出启用且有内置计算实现的战法，停用战法不出现。
   * 日K拉取失败或窗口不足返回空串与 null 信号（调用方注入占位，不阻断 AI）。
   * @param stockCode 证券代码
   * @param userId 用户 ID（回退查询 stock_pool 回跌线数值用）
   * @param opts 固化值（如复盘 review_holdings 的警戒价/撤离价），可选
   * @param strategyMetas 启用战法清单
   * @returns { text: 战法快照文本块（含标题），不可用时为 ''；signals: 战法权威数值信号，不可用为 null }
   */
  async buildStrategyAuthorityBlock(
    stockCode: string,
    userId: number,
    opts: { warningPrice?: any; withdrawalPrice?: any } = {},
    strategyMetas: EnabledStrategyMeta[] = [],
    prefetchedKlines?: any[],
  ): Promise<{ text: string; signals: StrategySignals | null }> {
    try {
      // 复用调用方已拉取的日K（如首页自动回补），避免重复请求行情源；未传则走门面拉取（失败/空解包为 []）
      const klines = prefetchedKlines && Array.isArray(prefetchedKlines) && prefetchedKlines.length
        ? prefetchedKlines
        : await (async () => {
            const res = await dataFetch.kline.getDaily({ code: stockCode, limit: 120 });
            return res.success ? res.data : [];
          })();
      if (!Array.isArray(klines) || klines.length < 20) return { text: '', signals: null };
      // MACD 战法（标准 12/26/9）：取 calcStockIndicators 的 macd 组
      const { macd } = calcStockIndicators(klines);
      // MACD快速战法（6/13/5）：独立计算一套快速参数，供 macdFast 战法维度使用（6 天周期更快反应行情变化）
      const macdFast = calcMacd(klines, 6, 13, 5);

      const close = Number(klines[klines.length - 1]?.close);
      const enabledStrategyKeys = new Set(strategyMetas.map((s) => s.strategyKey));

      // 回跌线套餐（默认）：优先固化值（复盘 review_holdings / 测评传入），缺失回退 stock_pool 实时值
      let warningPrice = opts.warningPrice != null ? Number(opts.warningPrice) : Number.NaN;
      let withdrawalPrice = opts.withdrawalPrice != null ? Number(opts.withdrawalPrice) : Number.NaN;
      if (enabledStrategyKeys.has('pullbackLine') && (!Number.isFinite(warningPrice) || !Number.isFinite(withdrawalPrice))) {
        const pool = await stockPoolService.getByStockCode(userId, stockCode);
        if (pool) {
          if (!Number.isFinite(warningPrice)) warningPrice = Number(pool.warningPrice);
          if (!Number.isFinite(withdrawalPrice)) withdrawalPrice = Number(pool.withdrawalPrice);
        }
      }

      // 38战法：MA3/MA8 最新值 + 交叉状态
      const { ma3, ma8 } = calcMa3Ma8(klines);
      const ma3V = this.lastValid(ma3);
      const ma8V = this.lastValid(ma8);
      let ma3Ma8State: string | null = null;
      let ma3Ma8Cross: string | null = null;
      let diffPct: number | null = null;
      if (enabledStrategyKeys.has('ma3ma8') && ma3V && ma8V && Number.isFinite(close)) {
        ma3Ma8State = ma3V.value > ma8V.value
          ? '3日线位于8日线上方（多头，可继续持有）'
          : ma3V.value < ma8V.value
            ? '3日线位于8日线下方（空头，倾向减仓）'
            : '3日线与8日线粘合';
        ma3Ma8Cross = this.detectMa3Ma8Cross(ma3, ma8);
        // MA3 相对 MA8 相差百分比（正=多头/3日线在上方，负=空头）
        diffPct = ma8V.value !== 0 ? ((ma3V.value - ma8V.value) / ma8V.value) * 100 : null;
      }

      // 按启用战法拼装快照文本行（停用战法不出现在快照与 AI 提示词中）
      const strategyLines: string[] = [];
      if (enabledStrategyKeys.has('pullbackLine')) {
        const pullbackParts: string[] = [];
        if (Number.isFinite(close) && Number.isFinite(warningPrice)) {
          pullbackParts.push(`警戒线=${warningPrice.toFixed(2)}，现价${close.toFixed(2)}${close <= warningPrice ? '，触发警戒' : '，高于警戒线'}`);
        }
        if (Number.isFinite(close) && Number.isFinite(withdrawalPrice)) {
          pullbackParts.push(`撤离线=${withdrawalPrice.toFixed(2)}，现价${close.toFixed(2)}${close <= withdrawalPrice ? '，触发撤离' : '，高于撤离线'}`);
        }
        strategyLines.push(`回跌线套餐（默认）: ${pullbackParts.length ? pullbackParts.join('；') : '数据不足（未配置回跌线）'}`);
      }
      if (enabledStrategyKeys.has('ma3ma8') && ma3V && ma8V && Number.isFinite(close)) {
        strategyLines.push(`38战法: MA3=${ma3V.value.toFixed(2)} MA8=${ma8V.value.toFixed(2)}，相差${diffPct != null ? `${diffPct.toFixed(2)}%` : '?'}，${ma3Ma8State}${ma3Ma8Cross ? `；${ma3Ma8Cross}` : ''}`);
      }

      // MACD战法：零轴档位（方向看零轴）+ DIF/DEA 交叉（金叉死叉定油门刹车）+ 柱动能（反转看柱子）
      const dif = this.lastValid(macd.dif);
      const dea = this.lastValid(macd.dea);
      const macdBar = this.lastValid(macd.macd);
      let macdZone: string | null = null;
      let macdCross: string | null = null;
      let macdCrossZone: string | null = null;
      let macdBarChange: string | null = null;
      if (enabledStrategyKeys.has('macd') && dif && dea && Number.isFinite(close)) {
        macdZone = dif.value > 0
          ? '零轴上方（D档，前进）'
          : dif.value < 0
            ? '零轴下方（R档，倒车）'
            : '零轴附近';
        macdCross = this.detectMacdCross(macd.dif, macd.dea);
        // 交叉位置：按交叉类型 + 最新 DIF 正负推导水上/水下（水上金叉才是信号，水下金叉只是反弹）
        if (macdCross) {
          macdCrossZone = macdCross.includes('金叉')
            ? dif.value > 0
              ? '水上金叉（强势买入信号）'
              : '水下金叉（反弹，谨慎）'
            : dif.value > 0
              ? '水上死叉（强势股回调）'
              : '水下死叉（弱势看空）';
        }
        macdBarChange = this.detectMacdBarChange(macd.macd);
        strategyLines.push(
          `MACD战法: DIF=${dif.value.toFixed(3)} DEA=${dea.value.toFixed(3)} MACD柱=${macdBar ? macdBar.value.toFixed(3) : '?'}，${macdZone}${macdCross ? `；${macdCross}` : ''}${macdCrossZone ? `；${macdCrossZone}` : ''}${macdBarChange ? `；${macdBarChange}` : ''}`,
        );
      }

      // MACD快速战法（6/13/5）：与 MACD 战法同框架，仅参数更短（以 6 天为周期），更快反应行情变化
      const difFast = this.lastValid(macdFast.dif);
      const deaFast = this.lastValid(macdFast.dea);
      const macdBarFast = this.lastValid(macdFast.macd);
      let macdFastZone: string | null = null;
      let macdFastCross: string | null = null;
      let macdFastCrossZone: string | null = null;
      let macdFastBarChange: string | null = null;
      if (enabledStrategyKeys.has('macdFast') && difFast && deaFast && Number.isFinite(close)) {
        macdFastZone = difFast.value > 0
          ? '零轴上方（D档，前进）'
          : difFast.value < 0
            ? '零轴下方（R档，倒车）'
            : '零轴附近';
        macdFastCross = this.detectMacdCross(macdFast.dif, macdFast.dea);
        // 交叉位置：按交叉类型 + 最新 DIF 正负推导水上/水下（水上金叉才是信号，水下金叉只是反弹）
        if (macdFastCross) {
          macdFastCrossZone = macdFastCross.includes('金叉')
            ? difFast.value > 0
              ? '水上金叉（强势买入信号）'
              : '水下金叉（反弹，谨慎）'
            : difFast.value > 0
              ? '水上死叉（强势股回调）'
              : '水下死叉（弱势看空）';
        }
        macdFastBarChange = this.detectMacdBarChange(macdFast.macd);
        strategyLines.push(
          `MACD快速战法(6/13/5): DIF=${difFast.value.toFixed(3)} DEA=${deaFast.value.toFixed(3)} MACD柱=${macdBarFast ? macdBarFast.value.toFixed(3) : '?'}，${macdFastZone}${macdFastCross ? `；${macdFastCross}` : ''}${macdFastCrossZone ? `；${macdFastCrossZone}` : ''}${macdFastBarChange ? `；${macdFastBarChange}` : ''}`,
        );
      }

      // OBV能量潮战法：OBV 与其 30 日均线对比（量能配合/不济）+ 上下穿交叉
      const { obv: obvSeries, obvMa: obvMaSeries } = calcObv(klines, 30);
      const obvV = this.lastValid(obvSeries);
      const obvMaV = this.lastValid(obvMaSeries);
      let obvState: string | null = null;
      let obvCross: string | null = null;
      if (enabledStrategyKeys.has('obv') && obvV && obvMaV) {
        obvState = obvV.value > obvMaV.value
          ? 'OBV位于30日均线上方（量能配合，资金流入占优）'
          : obvV.value < obvMaV.value
            ? 'OBV位于30日均线下方（量能不济，资金流出占优）'
            : 'OBV与30日均线粘合';
        // 交叉判定复用两序列通用逻辑（detectMacdCross 对任意双序列成立）
        const rawCross = this.detectMacdCross(obvSeries, obvMaSeries);
        if (rawCross) {
          obvCross = rawCross.includes('金叉')
            ? `${rawCross}（OBV上穿均线，量能转强）`
            : `${rawCross}（OBV下穿均线，量能转弱）`;
        }
        strategyLines.push(
          `OBV能量潮战法: OBV=${formatHand(obvV.value)}，30日均线=${formatHand(obvMaV.value)}，${obvState}${obvCross ? `；${obvCross}` : ''}`,
        );
      }

      // RSI强弱战法：RSI(14) + 区间（50分界/超买超卖）+ 较昨日变化
      const rsiSeries = calcRsi(klines, 14);
      const rsiV = this.lastValid(rsiSeries);
      let rsiZone: string | null = null;
      let rsiChange: string | null = null;
      if (enabledStrategyKeys.has('rsi') && rsiV) {
        const v = rsiV.value;
        rsiZone = v > 70
          ? '超买（>70，警惕回调）'
          : v < 30
            ? '超卖（<30，关注反弹）'
            : v > 50
              ? '强势区（50~70，多头占优）'
              : v < 50
                ? '弱势区（30~50，空头占优）'
                : '中性（50附近）';
        // 较昨日：最新有效值 vs 上一有效值
        let prevVal: number | null = null;
        for (let i = rsiV.index - 1; i >= 0; i--) {
          const p = rsiSeries[i];
          if (p != null && Number.isFinite(p)) {
            prevVal = p;
            break;
          }
        }
        if (prevVal != null) {
          rsiChange = v > prevVal ? '较昨日上升' : v < prevVal ? '较昨日下降' : '持平';
        }
        strategyLines.push(
          `RSI强弱战法: RSI(14)=${v.toFixed(2)}${rsiChange ? `，${rsiChange}` : ''}${rsiZone ? `，${rsiZone}` : ''}`,
        );
      }

      const lines: string[] = [];
      if (strategyLines.length) {
        lines.push('【战法维度权威快照｜必须基于以下信号判断，禁止编造】');
        lines.push(...strategyLines);
      }

      const signals: StrategySignals = {
        close: Number.isFinite(close) ? close : null,
        pullbackWarningPrice: Number.isFinite(warningPrice) ? warningPrice : null,
        pullbackWithdrawalPrice: Number.isFinite(withdrawalPrice) ? withdrawalPrice : null,
        ma3: ma3V ? ma3V.value : null,
        ma8: ma8V ? ma8V.value : null,
        ma3Ma8State,
        ma3Ma8Cross,
        diffPct,
        dif: dif ? dif.value : null,
        dea: dea ? dea.value : null,
        macdBar: macdBar ? macdBar.value : null,
        macdZone,
        macdCross,
        macdCrossZone,
        macdBarChange,
        difFast: difFast ? difFast.value : null,
        deaFast: deaFast ? deaFast.value : null,
        macdBarFast: macdBarFast ? macdBarFast.value : null,
        macdFastZone,
        macdFastCross,
        macdFastCrossZone,
        macdFastBarChange,
        obv: obvV ? obvV.value : null,
        obvMa30: obvMaV ? obvMaV.value : null,
        obvState,
        obvCross,
        rsi: rsiV ? rsiV.value : null,
        rsiZone,
        rsiChange,
      };

      return { text: lines.length ? lines.join('\n') : '', signals };
    } catch (error: any) {
      logger.warn(`构建 ${stockCode} 战法维度快照失败: ${error?.message || error}`);
      return { text: '', signals: null };
    }
  }

  /**
   * 按统一信号契约权威回写 strategyAnalysis：
   * 每项 = { dimension, analysis, signal, direction, values }；内置战法经注册表产出权威 signal+values+direction，
   * 自建战法无内置计算实现，signal=null、direction=null、values={}（AI 仅写 analysis）。
   * @param metas 启用战法清单（AI 战法维度唯一事实来源）
   * @param signals 权威信号（buildStrategyAuthorityBlock 返回值）
   * @param analysisOf 从 AI 结果中取某维度的 analysis 白话（无则 null）
   */
  buildStrategyAnalysis(
    metas: EnabledStrategyMeta[],
    signals: StrategySignals,
    analysisOf: (dim: string) => string | null,
  ): StrategySignalResult[] {
    return metas.map((s) => {
      const builtin = BUILTIN_STRATEGY_REGISTRY[s.strategyKey];
      const analysis = analysisOf(s.strategyKey);
      if (builtin) {
        const { signal, values, direction } = builtin.build(signals);
        return { dimension: s.strategyKey, analysis, signal, direction, values };
      }
      return { dimension: s.strategyKey, analysis, signal: null, direction: null, values: {} };
    });
  }

  /**
   * 幂等 upsert 战法方向明细（每股×每战法最新一条）
   * 测评/复盘在权威信号回写后调用，best-effort 失败不阻塞主流程。
   * @param tradeDate 交易日 YYYY-MM-DD，可空（缺失时自动落库 null）
   */
  async persistStrategyDirections(
    userId: number,
    stockCode: string,
    stockName: string,
    strategyMetas: EnabledStrategyMeta[],
    signals: StrategySignals,
    tradeDate: string | null,
  ): Promise<void> {
    if (!userId || !stockCode || !strategyMetas.length) return;
    try {
      const db = getDb();
      // 逐战法 upsert（唯一键 user+stock+strategyKey）；自建战法无内置实现，signal/direction 为 null
      for (const m of strategyMetas) {
        const builtin = BUILTIN_STRATEGY_REGISTRY[m.strategyKey];
        const built = builtin ? builtin.build(signals) : null;
        await db
          .insert(stockStrategyDirection)
          .values({
            uuid: generateUuid(),
            userId,
            stockCode,
            stockName: stockName || null,
            strategyKey: m.strategyKey,
            strategyName: m.strategyName,
            signal: built?.signal ?? null,
            direction: built?.direction ?? null,
            tradeDate: tradeDate || null,
          })
          .onDuplicateKeyUpdate({
            set: {
              stockName: stockName || null,
              strategyName: m.strategyName,
              signal: built?.signal ?? null,
              direction: built?.direction ?? null,
              tradeDate: tradeDate || null,
            },
          });
      }
    } catch (error: any) {
      logger.warn(`持久化战法方向失败 ${stockCode}: ${error?.message || error}`);
    }
  }

  /**
   * 按代码批量查询战法方向明细（个股详情 / 首页多空聚合复用）
   * 返回每股×每战法最新一条；失败或空入参返回空数组，不阻断调用方。
   */
  async getLatestDirectionsByCodes(
    userId: number,
    codes: string[],
  ): Promise<Array<{ stockCode: string; strategyKey: string; strategyName: string | null; signal: string | null; direction: string | null }>> {
    if (!userId || !Array.isArray(codes) || !codes.length) return [];
    try {
      const db = getDb();
      const rows = await db
        .select({
          stockCode: stockStrategyDirection.stockCode,
          strategyKey: stockStrategyDirection.strategyKey,
          strategyName: stockStrategyDirection.strategyName,
          signal: stockStrategyDirection.signal,
          direction: stockStrategyDirection.direction,
        })
        .from(stockStrategyDirection)
        .where(and(
          eq(stockStrategyDirection.userId, userId),
          inArray(stockStrategyDirection.stockCode, codes),
        ));
      return rows;
    } catch (error: any) {
      logger.warn(`查询战法方向失败: ${error?.message || error}`);
      return [];
    }
  }

  /**
   * 首页多空卡片自动回补：对「缺方向明细」的持仓股，用上一个交易日（最新闭盘K线）确定性推导方向并幂等落库。
   * 仅处理 getLatestDirectionsByCodes 完全无行的持仓股；已有中性/方向明细的保留不动。
   * best-effort：任一股失败不影响其余。
   * @param holdings 持仓股（stockCode + stockName）
   */
  async backfillStrategyDirections(
    userId: number,
    holdings: { stockCode: string; stockName: string }[],
  ): Promise<void> {
    if (!userId || !Array.isArray(holdings) || !holdings.length) return;
    let metas: EnabledStrategyMeta[];
    try {
      metas = await this.getEnabledStrategyMetas(userId);
      if (!metas.length) return; // 无启用战法，无方向可推
    } catch (e: any) {
      logger.warn(`回补前获取启用战法失败: ${e?.message || e}`);
      return;
    }

    const codeList = holdings.map((h) => h.stockCode).filter(Boolean);
    if (!codeList.length) return;

    // 找出当前完全无明细的持仓股，仅对缺数据者回补
    let existing: Array<{ stockCode: string }>;
    try {
      existing = await this.getLatestDirectionsByCodes(userId, codeList);
    } catch {
      existing = [];
    }
    const existingCodes = new Set(existing.map((r) => r.stockCode));
    const missing = holdings.filter((h) => h.stockCode && !existingCodes.has(h.stockCode));
    if (!missing.length) return;

    // 并发上限3，避免高频请求外部行情源被风控
    const CONCURRENCY = 3;
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const idx = cursor++;
        const h = missing[idx];
        if (!h) break;
        const code = h.stockCode;
        try {
          const res = await dataFetch.kline.getDaily({ code, limit: 120 });
          const klines = res.success ? res.data : [];
          // 最新闭盘日即上一个交易日（非交易日/盘中取到的是最近已收盘K线）
          const tradeDate = klines && klines.length ? String(klines[klines.length - 1]?.date || '') || null : null;
          const block = await this.buildStrategyAuthorityBlock(code, userId, {}, metas, klines);
          if (block.signals?.close != null) {
            await this.persistStrategyDirections(userId, code, h.stockName, metas, block.signals, tradeDate);
          }
        } catch (e: any) {
          // best-effort：任一股失败仅记日志，不阻断其余
          logger.warn(`自动回补战法方向失败 ${code}: ${e?.message || e}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, worker));
  }

  /**
   * 持久化 38战法 MA3/MA8 相差值历史（按 用户+股票+交易日 幂等去重）
   * 顺带计算「较昨日放大/缩小」写入 signals（供统一契约回写 diffChange）。
   * best-effort，失败不阻塞主流程。
   */
  async persistMaDiffHistory(
    userId: number,
    stockCode: string,
    stockName: string,
    tradeDate: string, // YYYY-MM-DD
    signals: StrategySignals,
  ): Promise<void> {
    if (!signals.ma3 || !signals.ma8 || signals.diffPct == null || !tradeDate) return;
    try {
      const db = getDb();
      // 查询最近一次早于当前交易日的记录，用于「对比昨天放大/缩小」
      const [latestHistory] = await db
        .select()
        .from(stockMaDiffHistory)
        .where(and(
          eq(stockMaDiffHistory.userId, userId),
          eq(stockMaDiffHistory.stockCode, stockCode),
          lt(stockMaDiffHistory.tradeDate, tradeDate),
        ))
        .orderBy(desc(stockMaDiffHistory.tradeDate))
        .limit(1);

      let diffChange: StrategySignals['diffChange'] = null;
      if (latestHistory?.diffPct != null) {
        const currentAbs = Math.abs(signals.diffPct);
        const prevAbs = Math.abs(Number(latestHistory.diffPct));
        if (currentAbs > prevAbs) diffChange = '放大';
        else if (currentAbs < prevAbs) diffChange = '缩小';
        else diffChange = '持平';
        signals.prevDiffPct = Number(latestHistory.diffPct);
        signals.diffChange = diffChange;
      }

      // 幂等 upsert（同日重复生成只覆盖当日值）；decimal 列需传字符串
      // 注：drizzle 0.38.4 InferInsertModel 类型推断缺陷（可选列缺失），沿用项目既有的 as any 规避写法
      await db
        .insert(stockMaDiffHistory)
        .values({
          uuid: generateUuid(),
          userId,
          stockCode,
          stockName,
          tradeDate,
          ma3: roundPriceByType(signals.ma3, stockCode),
          ma8: roundPriceByType(signals.ma8, stockCode),
          diffPct: signals.diffPct.toFixed(4),
        } as any)
        .onDuplicateKeyUpdate({
          set: {
            ma3: roundPriceByType(signals.ma3, stockCode),
            ma8: roundPriceByType(signals.ma8, stockCode),
            diffPct: signals.diffPct.toFixed(4),
            updatedAt: new Date(),
          } as any,
        });
    } catch (error: any) {
      // 历史持久化为最佳努力，失败不阻塞复盘主流程
      logger.warn(`持久化 ${stockCode} MA3/MA8 相差历史失败: ${error?.message || error}`);
    }
  }
}

export const strategyIndicatorService = new StrategyIndicatorService();
