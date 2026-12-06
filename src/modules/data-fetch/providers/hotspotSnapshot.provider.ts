import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../../../utils/logger.js';

export type HotspotPeriod = 'today' | 'week' | 'month';

interface ChartBundle {
  fetchedAt?: string;
  source?: string;
  today?: PeriodChart;
  week?: PeriodChart;
  month?: PeriodChart;
}

interface PeriodChart {
  rankMetric?: string;
  topNames?: string[];
  categories?: string[];
  codes?: Array<string | null>;
  series?: Array<{ name: string; changePct: Array<number | null> }>;
  dates?: string[];
  chartType?: string;
  /** 行情数据日期 YYYY-MM-DD */
  dataDate?: string;
}

interface RecommendBundle {
  fetchedAt?: string;
  source?: string;
  today?: SectorRecommend[];
  week?: SectorRecommend[];
  month?: SectorRecommend[];
}

/** 大盘指数实时行情（东财 push2 盘中数据） */
interface MarketIndexQuote {
  name: string;
  /** 最新点位 */
  point: number | null;
  /** 涨跌幅 % */
  changePct: number | null;
  /** 成交额（元），取不到为 null */
  amount: number | null;
}

/**
 * 广度字段（涨跌家数 / 涨跌停）
 * 落盘 JSON 可能整块缺失、也可能只写了部分字段，故统一按可选读；缺失一律按 null 处理（不编造）
 */
type MarketBreadthFields = Partial<
  Record<'up' | 'down' | 'flat' | 'limitUp' | 'limitDown', number | null>
>;

/** 大盘广度快照（东财盘中实时：指数 + 涨跌家数 + 涨停跌停），与 hotspotFetch 落盘结构一致 */
interface MarketBreadthSnapshot {
  fetchedAt?: string;
  source?: string;
  dataDate?: string;
  dataTime?: string;
  indices: MarketIndexQuote[];
  breadth?: MarketBreadthFields;
}

interface SectorRecommend {
  sectorName: string;
  /** 东财板块 BK 码，取不到为 null */
  sectorCode?: string | null;
  stocks: Array<{ code: string; name: string; changePct: number | null; analysis?: string | null }>;
  etfs: Array<{ code: string; name: string; changePct: number | null }>;
}

const PERIOD_LABEL: Record<HotspotPeriod, string> = {
  today: '今天',
  week: '本周',
  month: '本月',
};

/**
 * 热点风向权威快照（由 mx-data / mx-xuangu 拉取后落盘）
 * 智能体管线不执行技能脚本，须把此快照注入 user 消息，禁止模型编造行情。
 */
export class HotspotSnapshotService {
  private resolveDataDir(): string {
    const envDir = process.env.HOTSPOT_DATA_DIR?.trim();
    if (envDir) return envDir;
    const here = dirname(fileURLToPath(import.meta.url));
    return join(here, '..', '..', 'data', 'hotspots');
  }

  private readJson<T>(fileName: string): T | null {
    const path = join(this.resolveDataDir(), fileName);
    if (!existsSync(path)) {
      logger.warn(`热点快照缺失: ${path}`);
      return null;
    }
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as T;
    } catch (e: any) {
      logger.warn(`热点快照读取失败: ${path} ${e?.message || e}`);
      return null;
    }
  }

  /** 从用户输入粗解析周期 */
  detectPeriod(input: string): HotspotPeriod {
    const t = String(input || '');
    if (/本月|month/i.test(t)) return 'month';
    if (/本周|week/i.test(t)) return 'week';
    return 'today';
  }

  /**
   * 格式化为可注入 LLM 的权威数据文本
   * @returns null 表示无可用快照
   */
  formatAuthorityBlock(
    period: HotspotPeriod,
    options?: { dataSource?: 'live' | 'stale_snapshot'; liveError?: string },
  ): string | null {
    const chart = this.readJson<ChartBundle>('chart.json');
    const recommend = this.readJson<RecommendBundle>('recommend.json');
    if (!chart && !recommend) return null;

    const periodLabel = PERIOD_LABEL[period];
    const lines: string[] = [
      '【权威行情数据】',
      `周期：${periodLabel}（${period}）`,
    ];
    if (options?.dataSource === 'stale_snapshot') {
      lines.push(
        `数据状态：实时拉取失败，以下为上次落盘快照（勿当作刚拉取的最新行情）。失败原因：${options.liveError || '未知'}`,
      );
    } else if (options?.dataSource === 'live') {
      lines.push('数据状态：本次 AI 查询前已实时拉取妙想最新数据并落盘。');
    }
    lines.push(
      '说明：以下数字来自妙想 mx-data / mx-xuangu 权威快照；禁止编造或改写数值；缺项写 null 并说明「快照无此项」。',
    );

    if (chart) {
      lines.push(`板块榜快照时间：${chart.fetchedAt || '未知'}；来源：${chart.source || 'mx-data'}`);
      const p = chart[period];
      if (p) {
        if (p.dataDate) lines.push(`数据日期：${p.dataDate}`);
        lines.push(`排名口径：${p.rankMetric || '—'}`);
        const names = p.topNames || [];
        lines.push(`涨幅前${names.length || 0}板块（条数=${names.length}）：`);
        if (p.chartType === 'bar' && p.categories?.length && p.series?.[0]?.changePct) {
          p.categories.forEach((name, i) => {
            const pct = p.series![0].changePct[i];
            const code = p.codes?.[i] || null;
            const codeLabel = code ? ` ${code}` : '';
            lines.push(`  ${i + 1}. ${name}${codeLabel} ${pct == null ? 'null' : `${pct}%`}`);
          });
        } else if (names.length) {
          names.forEach((name, i) => {
            const series = (p.series || []).find((s) => s.name === name);
            const last = series?.changePct?.length
              ? series.changePct[series.changePct.length - 1]
              : null;
            const cum = (series?.changePct || []).reduce<number>(
              (sum, v) => sum + (v == null ? 0 : v),
              0,
            );
            const code = p.codes?.[i] || null;
            const codeLabel = code ? ` ${code}` : '';
            if (period === 'today') {
              lines.push(`  ${i + 1}. ${name}${codeLabel} ${last == null ? 'null' : `${last}%`}`);
            } else {
              lines.push(
                `  ${i + 1}. ${name}${codeLabel} 累计约 ${Number.isFinite(cum) ? `${cum.toFixed(2)}%` : 'null'}（末日 ${last == null ? 'null' : `${last}%`}）`,
              );
            }
          });
          if (p.dates?.length) {
            lines.push(`序列日期（条数=${p.dates.length}）：${p.dates.join('、')}`);
          }
        } else {
          lines.push('  （该周期板块榜为空）');
        }
      } else {
        lines.push('  （无该周期板块榜）');
      }
    }

    if (recommend) {
      lines.push(
        `推荐快照时间：${recommend.fetchedAt || '未知'}；来源：${recommend.source || 'mx-xuangu+mx-data'}`,
      );
      const items = recommend[period] || [];
      lines.push(`前4板块推荐（板块条数=${items.length}）：`);
      items.forEach((item, idx) => {
        const codeLabel = item.sectorCode ? ` ${item.sectorCode}` : '';
        lines.push(`  ${idx + 1}. 板块 ${item.sectorName}${codeLabel}`);
        lines.push(`     推荐股票（条数=${item.stocks?.length || 0}）：`);
        (item.stocks || []).forEach((s) => {
          const analysis =
            s.analysis == null || !String(s.analysis).trim()
              ? 'null'
              : String(s.analysis).trim().replace(/\s+/g, ' ');
          lines.push(
            `       - ${s.code} ${s.name} ${s.changePct == null ? 'null' : `${s.changePct}%`} 分析=${analysis}`,
          );
        });
        lines.push(`     相关ETF（条数=${item.etfs?.length || 0}）：`);
        if (!item.etfs?.length) {
          lines.push('       - （快照无ETF）');
        } else {
          item.etfs.forEach((e) => {
            lines.push(
              `       - ${e.code} ${e.name} ${e.changePct == null ? 'null' : `${e.changePct}%`}`,
            );
          });
        }
      });
    }

    const marketBlock = this.formatMarketBreadthBlock();
    if (marketBlock) {
      lines.push(marketBlock);
    }

    lines.push('【权威行情数据结束】');
    return lines.join('\n');
  }

  /** 读取大盘广度快照（market.json），无文件或解析失败返回 null */
  private readMarketBreadth(): MarketBreadthSnapshot | null {
    return this.readJson<MarketBreadthSnapshot>('market.json');
  }

  /** 格式化大盘广度区块；无快照返回 null（调用方不追加，绝不写编造值） */
  formatMarketBreadthBlock(): string | null {
    const market = this.readMarketBreadth();
    if (!market) return null;

    const b: MarketBreadthFields = market.breadth || {};
    const hasBreadth = b.up != null || b.down != null || b.flat != null;
    const hasLimit = b.limitUp != null || b.limitDown != null;
    const hasIndex = Array.isArray(market.indices) && market.indices.length > 0;
    if (!hasBreadth && !hasLimit && !hasIndex) return null;

    const lines: string[] = [
      '【大盘广度】',
      `快照时间：${market.fetchedAt || '未知'}；来源：${market.source || 'eastmoney'}${
        market.dataTime ? `；行情时间：${market.dataTime}` : ''
      }`,
    ];

    if (hasBreadth) {
      const fmt = (v: number | null | undefined) => (v == null ? 'null' : String(v));
      lines.push(`涨跌家数：上涨 ${fmt(b.up)} / 下跌 ${fmt(b.down)} / 平盘 ${fmt(b.flat)}`);
    }
    if (hasLimit) {
      const fmt = (v: number | null | undefined) => (v == null ? 'null' : String(v));
      lines.push(`涨停/跌停：涨停 ${fmt(b.limitUp)} / 跌停 ${fmt(b.limitDown)}`);
    }
    if (hasIndex) {
      const parts = market.indices.map((idx) => {
        const pct = idx.changePct == null ? 'null' : `${idx.changePct}%`;
        const point = idx.point == null ? '' : `（${idx.point}）`;
        const amt = idx.amount == null ? '' : ` 成交额${this.formatAmount(idx.amount)}`;
        return `${idx.name} ${pct}${point}${amt}`;
      });
      lines.push(`主要指数：${parts.join('、')}`);
    }

    lines.push('说明：上述广度数据来自东财盘中实时快照；禁止编造或改写，缺项写 null。');
    lines.push('【大盘广度结束】');
    return lines.join('\n');
  }

  /** 成交额（元）格式化为可读字符串（亿/万） */
  private formatAmount(amount: number): string {
    if (!Number.isFinite(amount) || amount <= 0) return '';
    if (amount >= 1e8) return `${(amount / 1e8).toFixed(0)}亿`;
    if (amount >= 1e4) return `${(amount / 1e4).toFixed(0)}万`;
    return `${amount}`;
  }

  /** 把权威块拼到用户输入前；无快照则注入禁止编造提示 */
  enrichUserInput(
    input: string,
    period?: HotspotPeriod,
    options?: { dataSource?: 'live' | 'stale_snapshot'; liveError?: string },
  ): string {
    const p = period || this.detectPeriod(input);
    const block = this.formatAuthorityBlock(p, options);
    if (!block) {
      return [
        input,
        '',
        '【权威行情数据】',
        '当前服务端无热点快照文件（data/hotspots/chart.json / recommend.json）。',
        '请先完成实时拉取或更新快照；在此之前不得编造板块涨跌幅与推荐标的。',
        '【权威行情数据结束】',
      ].join('\n');
    }
    return `${block}\n\n${input}`;
  }

  /** 是否为热点风向 智能体（按名称识别） */
  isHotspotMode(modeName: string | null | undefined): boolean {
    return String(modeName || '').trim() === '热点风向查询';
  }

  /**
   * 供其它端口（如渠道商持仓检查）复用的板块热度权威块
   * 始终返回字符串：有快照则返回权威板块榜，无快照则返回禁止编造回退提示（永不返回 null）
   * @param period 默认 today；`formatAuthorityBlock` 无快照时返回 null，此处统一收敛为回退文案
   */
  buildSectorHeatBlock(period: HotspotPeriod = 'today'): string {
    const block = this.formatAuthorityBlock(period, {});
    if (block) return block;
    return [
      '【权威行情数据】',
      `周期：${PERIOD_LABEL[period]}（${period}）`,
      '当前服务端无热点快照文件（data/hotspots/chart.json / recommend.json）。',
      '板块热度与轮动维度一律标注「暂无法获取」，禁止编造板块涨跌幅与推荐标的。',
      '【权威行情数据结束】',
    ].join('\n');
  }

  /**
   * 今日板块涨幅榜精简文本（仅 排名+板块名+涨跌幅，供复盘总览/逐股注入，控制 token 开销）
   * 与 formatAuthorityBlock 同一 chart.json 数据源，口径一致；无快照或无榜单返回 null（调用方不注入）。
   */
  buildTodaySectorRankCompact(): string | null {
    const chart = this.readJson<ChartBundle>('chart.json');
    const p = chart?.today;
    if (!p) return null;

    const lines: string[] = [];
    if (p.chartType === 'bar' && p.categories?.length && p.series?.[0]?.changePct) {
      p.categories.forEach((name, i) => {
        const pct = p.series![0].changePct[i];
        lines.push(`  ${i + 1}. ${name} ${pct == null ? 'null' : `${pct}%`}`);
      });
    } else if (p.topNames?.length) {
      p.topNames.forEach((name, i) => {
        const series = (p.series || []).find((s) => s.name === name);
        const last = series?.changePct?.length
          ? series.changePct[series.changePct.length - 1]
          : null;
        lines.push(`  ${i + 1}. ${name} ${last == null ? 'null' : `${last}%`}`);
      });
    }
    if (!lines.length) return null;

    return [
      '【今日板块涨幅榜｜权威快照，禁止编造】',
      ...(chart?.fetchedAt ? [`快照时间：${chart.fetchedAt}`] : []),
      ...lines,
    ].join('\n');
  }
}

export const hotspotSnapshotService = new HotspotSnapshotService();
