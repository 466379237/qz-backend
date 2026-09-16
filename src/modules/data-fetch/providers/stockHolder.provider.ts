import { logger } from '../../../utils/logger.js';

/**
 * 股东户数权威快照（东财 datacenter RPT_HOLDERNUMLATEST 归一化）
 * 仅供审计/测评等权威回填使用，不做持久化
 */
export interface StockHolderInfo {
  /** 本次股东户数 */
  holderNum: number | null;
  /** 上次股东户数 */
  preHolderNum: number | null;
  /** 较上期增减（+/- 绝对数） */
  changeNum: number | null;
  /** 较上期增减百分比（已换算为百分点，负=减少/筹码集中） */
  changeRatio: number | null;
  /** 统计区间涨跌幅（%） */
  intervalChrate: number | null;
  /** 统计截止日 YYYY-MM-DD */
  endDate: string | null;
  /** 户均持股数量 */
  avgHoldNum: number | null;
  /** 户均持股市值（元） */
  avgMarketCap: number | null;
  /** 公告日期 */
  holdNoticeDate: string | null;
}

/** 筹码概览单期数据（F10 gdrs 归一化，新→旧排序） */
export interface StockHolderPeriod {
  /** 统计截止日 YYYY-MM-DD */
  endDate: string | null;
  /** 股东户数 */
  holderNum: number | null;
  /** 环比变化 %（负=减少/筹码集中） */
  changeRatio: number | null;
  /** 户均流通股 */
  avgHoldNum: number | null;
  /** 户均持股金额（元，户均市值，非买入成本） */
  avgHoldAmt: number | null;
  /** 期末股价（元） */
  price: number | null;
  /** 筹码集中度档位（如 非常分散/集中） */
  holdFocus: string | null;
}

/** 筹码概览趋势（多期股东户数 + 派生连增/连减） */
export interface StockHolderTrend {
  /** 多期数据（新→旧，最多 10 期） */
  periods: StockHolderPeriod[];
  /** 最新期（归一化为权威快照结构，复用既有回写口径） */
  latest: StockHolderInfo;
  /** 自最新期起连续同向变化期数（正=户数连增，负=户数连减） */
  consecutiveChange: number;
  /** 连续区间累计环比 % */
  trendRatioSum: number;
}

const EASTMONEY_DATACENTER_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
/** 兜底数据源：东财 F10 股东研究接口（季度披露明细，datacenter 快照表对个别股票覆盖缺失） */
const EASTMONEY_F10_HOLDER_URL = 'https://emweb.securities.eastmoney.com/PC_HSF10/ShareholderResearch/PageAjax';

/** 内存缓存 TTL：股东户数为季度披露数据，6 小时内无需重复请求 */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** 筹码提示词块中趋势序列最多展示期数（防提示词膨胀） */
const CHIP_TREND_DISPLAY_MAX = 6;

/**
 * 股东户数同步服务 - 从东方财富公开 datacenter 接口获取
 * 免鉴权；接口异常或无数据时返回 null（不阻断调用方主流程，遵循降级惯例）
 */
export class StockHolderService {
  /** 简单内存缓存：key=stockCode，value={time, info} */
  private cache = new Map<string, { time: number; info: StockHolderInfo | null }>();

  /** 多期趋势缓存（独立于单期缓存，避免互相挤占）：key=stockCode */
  private trendCache = new Map<string, { time: number; trend: StockHolderTrend | null }>();

  private normalizeRow(row: Record<string, any> | null | undefined): StockHolderInfo {
    const toNum = (v: unknown): number | null => {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const endDateRaw = String(row?.END_DATE || '').trim();
    const endDate = endDateRaw ? endDateRaw.slice(0, 10) : null; // "2026-03-31 00:00:00" -> "2026-03-31"
    return {
      holderNum: toNum(row?.HOLDER_NUM),
      preHolderNum: toNum(row?.PRE_HOLDER_NUM),
      changeNum: toNum(row?.HOLDER_NUM_CHANGE),
      changeRatio: toNum(row?.HOLDER_NUM_RATIO),
      intervalChrate: toNum(row?.INTERVAL_CHRATE),
      endDate,
      avgHoldNum: toNum(row?.AVG_HOLD_NUM),
      avgMarketCap: toNum(row?.AVG_MARKET_CAP),
      holdNoticeDate: (() => {
        const raw = String(row?.HOLD_NOTICE_DATE || '').trim();
        return raw ? raw.slice(0, 10) : null;
      })(),
    };
  }

  /**
   * 兜底数据归一化：F10 gdrs 明细（新→旧排序，index0=最新期）映射为权威快照结构。
   * F10 无公告日期字段，holdNoticeDate 固定 null；区间涨跌幅由两期期末股价估算。
   */
  private normalizeF10HolderRow(cur: Record<string, any>, prev: Record<string, any> | null): StockHolderInfo | null {
    const toNum = (v: unknown): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const holderNum = toNum(cur?.HOLDER_TOTAL_NUM);
    if (holderNum == null) return null;
    const preHolderNum = prev ? toNum(prev?.HOLDER_TOTAL_NUM) : null;
    const changeNum = preHolderNum != null ? holderNum - preHolderNum : null;
    // 户数环比优先取 F10 自带值，缺失时由两期户数自算
    let changeRatio = toNum(cur?.TOTAL_NUM_RATIO);
    if (changeRatio == null && changeNum != null && preHolderNum) {
      changeRatio = Number(((changeNum / preHolderNum) * 100).toFixed(2));
    }
    const curPrice = toNum(cur?.PRICE);
    const prevPrice = prev ? toNum(prev?.PRICE) : null;
    const intervalChrate = curPrice != null && prevPrice != null && prevPrice !== 0
      ? Number((((curPrice - prevPrice) / prevPrice) * 100).toFixed(2))
      : null;
    const endDateRaw = String(cur?.END_DATE || '').trim();
    return {
      holderNum,
      preHolderNum,
      changeNum,
      changeRatio,
      intervalChrate,
      endDate: endDateRaw ? endDateRaw.slice(0, 10) : null,
      avgHoldNum: toNum(cur?.AVG_FREE_SHARES),
      avgMarketCap: toNum(cur?.AVG_HOLD_AMT),
      holdNoticeDate: null,
    };
  }

  /** 拉取东财 F10 股东研究原始 gdrs 数组（新→旧，最多 10 期；6 开头沪市 SH，其余深市 SZ） */
  private async fetchF10Gdrs(code: string): Promise<Record<string, any>[]> {
    const marketPrefix = code.startsWith('6') ? 'SH' : 'SZ';
    const url = `${EASTMONEY_F10_HOLDER_URL}?code=${marketPrefix}${code}`;
    const response = await fetch(url, {
      headers: {
        Referer: 'https://emweb.securities.eastmoney.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    const json = (await response.json()) as any;
    return Array.isArray(json?.gdrs) ? json.gdrs : [];
  }

  /** 兜底拉取：东财 F10 股东研究接口（仅取最新一期，归一化为权威快照结构） */
  private async fetchHolderInfoFromF10(code: string): Promise<StockHolderInfo | null> {
    const gdrs = await this.fetchF10Gdrs(code);
    if (!gdrs.length) return null;
    return this.normalizeF10HolderRow(gdrs[0], gdrs[1] ?? null);
  }

  /** F10 gdrs 单期归一化为筹码概览期结构 */
  private normalizeF10Period(row: Record<string, any>): StockHolderPeriod {
    const toNum = (v: unknown): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const endDateRaw = String(row?.END_DATE || '').trim();
    return {
      endDate: endDateRaw ? endDateRaw.slice(0, 10) : null,
      holderNum: toNum(row?.HOLDER_TOTAL_NUM),
      changeRatio: toNum(row?.TOTAL_NUM_RATIO),
      avgHoldNum: toNum(row?.AVG_FREE_SHARES),
      avgHoldAmt: toNum(row?.AVG_HOLD_AMT),
      price: toNum(row?.PRICE),
      holdFocus: typeof row?.HOLD_FOCUS === 'string' && row.HOLD_FOCUS.trim() ? row.HOLD_FOCUS.trim() : null,
    };
  }

  /**
   * 获取筹码概览趋势（多期股东户数 + 筹码集中度 + 户均持股金额）
   * 优先 F10 多期接口；失败/空时回退单期 getHolderInfo（periods 仅 1 项）；全部失败返回 null
   */
  async getHolderTrend(stockCode: string): Promise<StockHolderTrend | null> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) {
      logger.warn(`筹码趋势请求跳过：无效代码 ${stockCode}`);
      return null;
    }

    const cached = this.trendCache.get(code);
    if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
      return cached.trend;
    }

    const buildFromPeriods = (periods: StockHolderPeriod[]): StockHolderTrend | null => {
      const valid = periods.filter((p) => p.holderNum != null);
      if (!valid.length) return null;
      // 连增/连减：自最新期起连续同向环比的期数（正=连增，负=连减）
      let consecutive = 0;
      let ratioSum = 0;
      for (const p of valid) {
        if (p.changeRatio == null || p.changeRatio === 0) break;
        const dir = p.changeRatio > 0 ? 1 : -1;
        if (consecutive === 0 || Math.sign(consecutive) === dir) {
          consecutive += dir;
          ratioSum += p.changeRatio;
        } else {
          break;
        }
      }
      const [cur, prev] = valid;
      // 环比缺失时由相邻两期户数自算（与 normalizeF10HolderRow 口径一致）
      let latestRatio = cur.changeRatio;
      if (latestRatio == null && cur.holderNum != null && prev?.holderNum) {
        latestRatio = Number((((cur.holderNum - prev.holderNum) / prev.holderNum) * 100).toFixed(2));
      }
      // 统计区间涨跌幅：由相邻两期期末股价估算（支撑「户数减但股价不涨」背离判断）
      const intervalChrate = cur.price != null && prev?.price != null && prev.price !== 0
        ? Number((((cur.price - prev.price) / prev.price) * 100).toFixed(2))
        : null;
      return {
        periods: valid,
        // 最新期归一化为权威快照结构（复用既有回写口径；changeNum 由相邻两期自算）
        latest: {
          holderNum: cur.holderNum,
          preHolderNum: prev?.holderNum ?? null,
          changeNum: cur.holderNum != null && prev?.holderNum != null ? cur.holderNum - prev.holderNum : null,
          changeRatio: latestRatio,
          intervalChrate,
          endDate: cur.endDate,
          avgHoldNum: cur.avgHoldNum,
          avgMarketCap: cur.avgHoldAmt,
          holdNoticeDate: null,
        },
        consecutiveChange: consecutive,
        trendRatioSum: Number(ratioSum.toFixed(2)),
      };
    };

    try {
      const gdrs = await this.fetchF10Gdrs(code);
      if (gdrs.length) {
        const trend = buildFromPeriods(gdrs.map((r) => this.normalizeF10Period(r)));
        if (trend) {
          this.trendCache.set(code, { time: Date.now(), trend });
          logger.info(`获取 ${code} 筹码趋势成功（F10 ${trend.periods.length} 期，截至 ${trend.latest.endDate}）`);
          return trend;
        }
      }
    } catch (e: any) {
      logger.warn(`获取 ${code} 筹码趋势 F10 失败: ${e?.message || e}`);
    }

    // F10 无数据/异常：回退单期快照（datacenter 主源 + F10 兜底），periods 仅 1 项
    try {
      const info = await this.getHolderInfo(code);
      if (info?.holderNum != null) {
        const trend: StockHolderTrend = {
          periods: [{
            endDate: info.endDate,
            holderNum: info.holderNum,
            changeRatio: info.changeRatio,
            avgHoldNum: info.avgHoldNum,
            avgHoldAmt: info.avgMarketCap,
            price: null,
            holdFocus: null,
          }],
          latest: info,
          consecutiveChange: 0,
          trendRatioSum: 0,
        };
        this.trendCache.set(code, { time: Date.now(), trend });
        return trend;
      }
    } catch (e: any) {
      logger.warn(`获取 ${code} 筹码趋势单期兜底失败: ${e?.message || e}`);
    }

    this.trendCache.set(code, { time: Date.now(), trend: null });
    return null;
  }

  /**
   * 生成统一筹码概览提示词块（股票测评/个人复盘共用，一处修改处处同步）
   * @param trend 筹码趋势（null 时输出数据缺失声明）
   */
  buildChipContextBlock(trend: StockHolderTrend | null): string {
    if (!trend || !trend.periods.length) {
      return '【权威筹码概览】暂无该股筹码数据，不得编造，若需提及请说明数据缺失。';
    }
    const latest = trend.periods[0];
    const lines: string[] = [
      '【权威筹码概览快照｜仅供主力/筹码维度参考，禁止编造】',
      [
        `股东户数=${latest.holderNum}`,
        latest.changeRatio != null ? `较上期环比=${latest.changeRatio}%（负=减少/筹码集中）` : '',
        latest.holdFocus ? `筹码集中度=${latest.holdFocus}` : '',
        latest.avgHoldAmt != null ? `户均持股金额=${latest.avgHoldAmt}元（户均市值，非买入成本）` : '',
        latest.avgHoldNum != null ? `户均流通股=${latest.avgHoldNum}股` : '',
        trend.latest.intervalChrate != null ? `统计区间涨跌幅=${trend.latest.intervalChrate}%（相邻两期期末股价）` : '',
        latest.endDate ? `统计截至=${latest.endDate}` : '',
      ].filter(Boolean).join('，'),
    ];
    // 趋势序列（新→旧，最多展示 6 期）
    if (trend.periods.length > 1) {
      const seq = trend.periods
        .slice(0, CHIP_TREND_DISPLAY_MAX)
        .map((p) => `${p.endDate ?? '?'}:${p.holderNum}(${p.changeRatio != null ? `${p.changeRatio}%` : '?'})`)
        .join(' → ');
      lines.push(`股东户数趋势(新→旧)：${seq}`);
      if (trend.consecutiveChange !== 0) {
        const dir = trend.consecutiveChange > 0 ? '连增' : '连减';
        lines.push(`已连续${dir}${Math.abs(trend.consecutiveChange)}期，累计环比${trend.trendRatioSum}%`);
      }
    }
    lines.push(
      '筹码判读规则：股东户数连续减少→筹码集中（主力吸筹/锁仓迹象，偏多）；连续增加→筹码分散（派发/散户接盘，偏空）。',
      '组合信号：户数连减+低位→吸筹；户数连减+高位→锁仓拉升警惕后续派发；户数连增+高位→派发；户数连增+低位→弱势延续；户数减但区间股价不涨→吸筹未完成或数据滞后（背离提示）。',
      '边界：季度披露有滞后，仅用于中期筹码结构判断，不作短线择时依据；大盘股筹码集中度档位天然偏分散，须看户数变化方向而非绝对档位。',
      '请将该维度计入主力分析与综合评估，但最终建议以整体为准。',
    );
    return lines.join('\n');
  }

  /**
   * 获取单只股票股东户数快照；失败/无数据返回 null
   */
  async getHolderInfo(stockCode: string): Promise<StockHolderInfo | null> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) {
      logger.warn(`股东户数请求跳过：无效代码 ${stockCode}`);
      return null;
    }

    // 命中缓存直接返回（含缓存命中的 null 结果，避免同一错误结果反复请求）
    const cached = this.cache.get(code);
    if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
      return cached.info;
    }

    const fallback = async (reason: string): Promise<StockHolderInfo | null> => {
      // 主源无数据/异常时走 F10 兜底，个别股票在 datacenter 快照表中覆盖缺失（如 002202）
      try {
        const info = await this.fetchHolderInfoFromF10(code);
        if (info) {
          this.cache.set(code, { time: Date.now(), info });
          logger.info(`获取 ${code} 股东户数成功（F10 兜底，主源${reason}）: ${info.holderNum} (截至 ${info.endDate})`);
          return info;
        }
      } catch (e: any) {
        logger.warn(`获取 ${code} 股东户数 F10 兜底失败: ${e?.message || e}`);
      }
      // 兜底也无数据则缓存 null，避免高频空请求
      this.cache.set(code, { time: Date.now(), info: null });
      return null;
    };

    try {
      const url =
        `${EASTMONEY_DATACENTER_URL}` +
        `?reportName=RPT_HOLDERNUMLATEST` +
        `&columns=ALL` +
        `&filter=(SECURITY_CODE="${code}")` +
        `&pageNumber=1&pageSize=1`;
      const response = await fetch(url, {
        headers: {
          Referer: 'https://data.eastmoney.com/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      });
      const json = (await response.json()) as any;
      const row = json?.result?.data?.[0];
      if (!row || typeof row !== 'object') {
        return await fallback('无数据');
      }
      const info = this.normalizeRow(row);
      this.cache.set(code, { time: Date.now(), info });
      logger.info(`获取 ${code} 股东户数成功: ${info.holderNum} (截至 ${info.endDate})`);
      return info;
    } catch (error: any) {
      logger.warn(`获取 ${code} 股东户数失败: ${error?.message || error}`);
      return await fallback('异常');
    }
  }
}

export const stockHolderService = new StockHolderService();