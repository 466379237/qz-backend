import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import axios from 'axios';
import { logger } from '../utils/logger.js';
import type { HotspotPeriod } from './hotspotSnapshot.service.js';

const MX_QUERY_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/query';
const MX_XUANGU_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/stock-screen';

const SECTOR_UNIVERSE = [
  '电子', '计算机', '通信', '传媒', '电力设备', '有色金属', '国防军工', '机械设备',
  '汽车', '家用电器', '食品饮料', '银行', '非银金融', '医药生物', '房地产', '建筑装饰',
  '建筑材料', '钢铁', '煤炭', '石油石化', '基础化工', '环保', '公用事业', '交通运输',
  '商贸零售', '社会服务', '美容护理', '轻工制造', '纺织服饰', '农林牧渔',
  '半导体', '新能源', '白酒', '人工智能', '机器人', '光伏设备', '电池', '证券',
  '软件开发', '消费电子', '游戏', '券商', '保险', '航运', '稀土', '固态电池',
  '光模块', '算力', '芯片', '储能',
];

const BATCH_SIZE = 5;
const TOP_N = 10;
const TOP_SECTORS = 4;
const STOCK_LIMIT = 5;
const ETF_LIMIT = 3;
const SLEEP_MS = 350;
const SERIES_LEN: Record<'week' | 'month', number> = { week: 5, month: 20 };

export type HotspotDataSource = 'live' | 'stale_snapshot';

export interface HotspotRefreshResult {
  dataSource: HotspotDataSource;
  dataFetchedAt: string;
  chartFetchedAt?: string;
  recommendFetchedAt?: string;
  liveError?: string;
}

interface PeriodChart {
  chartType: string;
  dates: string[];
  categories: string[];
  series: Array<{ name: string; changePct: Array<number | null> }>;
  title?: string;
  rankMetric?: string;
  topNames?: string[];
  /** 与 categories / topNames 同序的板块 BK 码，取不到为 null */
  codes?: Array<string | null>;
}

interface ChartBundle {
  fetchedAt?: string;
  source?: string;
  today?: PeriodChart;
  week?: PeriodChart;
  month?: PeriodChart;
}

export interface SectorRecommend {
  sectorName: string;
  /** 东财板块 BK 码，取不到为 null */
  sectorCode: string | null;
  stocks: Array<{ code: string; name: string; changePct: number | null; analysis: string | null }>;
  etfs: Array<{ code: string; name: string; changePct: number | null }>;
}

interface SectorSnapshotItem {
  name: string;
  code: string | null;
  changePct: number;
}

interface RecommendBundle {
  fetchedAt?: string;
  source?: string;
  today?: SectorRecommend[];
  week?: SectorRecommend[];
  month?: SectorRecommend[];
}

/** 大盘指数实时行情（东财 push2 盘中数据） */
export interface MarketIndexQuote {
  name: string;
  /** 最新点位 */
  point: number | null;
  /** 涨跌幅 % */
  changePct: number | null;
  /** 成交额（元），取不到为 null */
  amount: number | null;
}

/** 大盘广度快照（东财盘中实时：指数 + 涨跌家数 + 涨停跌停） */
export interface MarketBreadthSnapshot {
  fetchedAt?: string;
  source?: string;
  /** 行情日期 YYYY-MM-DD */
  dataDate?: string;
  /** 行情时间 HH:mm:ss */
  dataTime?: string;
  indices: MarketIndexQuote[];
  breadth: {
    up: number | null;
    down: number | null;
    flat: number | null;
    limitUp: number | null;
    limitDown: number | null;
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowFetchedAt(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  // 使用本地时区字符串（与现有快照格式一致）
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function cleanName(name: string): string {
  return String(name)
    .replace(/\(板块\)$/, '')
    .replace(/\(指数\)$/, '')
    .replace(/Ⅱ/g, '')
    .trim() || String(name);
}

/** 归一化为 BK****；无则 null，禁止编造 */
function normalizeBkCode(raw: unknown): string | null {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return null;
  const m = s.match(/BK\d+/);
  return m ? m[0] : null;
}

function parsePct(raw: unknown): number | null {
  try {
    const n = parseFloat(String(raw ?? '').replace(/%/g, '').replace(/,/g, '').trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 从单表 DTO 解析 rawKey → BK 码 */
function resolveCodeFromTableDto(tableDto: any, rawKey: string, cleaned: string): string | null {
  const map = tableDto?.entityName2TagMap || {};
  const fromMap = normalizeBkCode(map[rawKey]?.secuCode || map[rawKey]?.entityId);
  if (fromMap) return fromMap;

  const tagLists = [
    ...listOrEmpty(tableDto?.entityTagDTOList),
    tableDto?.entityTagDTO ? [tableDto.entityTagDTO] : [],
  ].flat();
  for (const tag of tagLists) {
    const full = cleanName(String(tag?.fullName || tag?.matchWord || ''));
    if (full && (full === cleaned || String(tag?.matchWord || '') === cleaned)) {
      const code = normalizeBkCode(tag?.secuCode || tag?.entityId);
      if (code) return code;
    }
  }
  return null;
}

/**
 * 热点风向实时拉取（移植 mx-data / mx-xuangu 脚本口径）
 * 仅刷新请求周期，合并写入 data/hotspots 快照。
 */
export class HotspotFetchService {
  resolveDataDir(): string {
    const envDir = process.env.HOTSPOT_DATA_DIR?.trim();
    if (envDir) return envDir;
    const here = dirname(fileURLToPath(import.meta.url));
    return join(here, '..', '..', 'data', 'hotspots');
  }

  private getApiKey(): string {
    return String(process.env.MX_APIKEY || '').trim();
  }

  private readJson<T>(fileName: string): T | null {
    const path = join(this.resolveDataDir(), fileName);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as T;
    } catch (e: any) {
      logger.warn(`热点快照读取失败: ${path} ${e?.message || e}`);
      return null;
    }
  }

  private writeJson(fileName: string, data: unknown) {
    const dir = this.resolveDataDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fileName), JSON.stringify(data, null, 2), 'utf-8');
  }

  /** 磁盘是否已有该周期可用快照 */
  hasPeriodSnapshot(period: HotspotPeriod): boolean {
    const chart = this.readJson<ChartBundle>('chart.json');
    const recommend = this.readJson<RecommendBundle>('recommend.json');
    const hasChart = !!(chart?.[period]?.topNames?.length || chart?.[period]?.categories?.length);
    const hasRec = !!(recommend?.[period]?.length);
    return hasChart || hasRec;
  }

  /** 今日板块/推荐快照是否新鲜（chart.today 存在且 chart.fetchedAt 为今日日期） */
  isTodaySnapshotFresh(): boolean {
    const chart = this.readJson<ChartBundle>('chart.json');
    if (!chart?.today) return false;
    const today = nowFetchedAt().slice(0, 10);
    return String(chart.fetchedAt || '').startsWith(today);
  }

  private async mxQuery(toolQuery: string, apiKey: string): Promise<any> {
    const resp = await axios.post(
      MX_QUERY_URL,
      { toolQuery },
      {
        headers: { 'Content-Type': 'application/json', apikey: apiKey },
        timeout: 90000,
      },
    );
    return resp.data;
  }

  private iterTables(result: any): any[] {
    const inner = result?.data?.data?.searchDataResultDTO || {};
    return listOrEmpty(inner.dataTableDTOList);
  }

  private extractSnapshotItems(result: any): SectorSnapshotItem[] {
    let bestItems: SectorSnapshotItem[] = [];
    let bestScore = -1;
    const topEntities = listOrEmpty(
      result?.data?.data?.searchDataResultDTO?.entityTagDTOList,
    );

    for (const tableDto of this.iterTables(result)) {
      const table = tableDto?.table || {};
      const heads = (table.headName || []).map(String);
      const items: SectorSnapshotItem[] = [];
      for (const [key, values] of Object.entries(table)) {
        if (key === 'headName') continue;
        const vals = Array.isArray(values) ? values : [values];
        const num = parsePct(vals[0]);
        if (num == null) continue;
        const name = cleanName(key);
        let code = resolveCodeFromTableDto(tableDto, key, name);
        if (!code) {
          for (const tag of topEntities) {
            const full = cleanName(String(tag?.fullName || tag?.matchWord || ''));
            if (full === name) {
              code = normalizeBkCode(tag?.secuCode || tag?.entityId);
              if (code) break;
            }
          }
        }
        items.push({ name, code, changePct: num });
      }
      if (!items.length) continue;
      const hasIntraday = heads.length > 0 && (heads[0].includes(' ') || heads.length === 1);
      const score = items.length * 10 + (hasIntraday ? 20 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestItems = items;
      }
    }
    return bestItems;
  }

  private extractSeriesMap(result: any): {
    dates: string[];
    seriesMap: Record<string, Array<number | null>>;
    codeMap: Record<string, string | null>;
    title: string;
  } {
    let bestDates: string[] = [];
    let bestMap: Record<string, Array<number | null>> = {};
    let bestCodeMap: Record<string, string | null> = {};
    let bestTitle = '';
    let bestLen = -1;
    const topEntities = listOrEmpty(
      result?.data?.data?.searchDataResultDTO?.entityTagDTOList,
    );

    for (const tableDto of this.iterTables(result)) {
      const table = tableDto?.table || {};
      const heads = (table.headName || []).map(String);
      if (heads.length <= bestLen) continue;
      const seriesMap: Record<string, Array<number | null>> = {};
      const codeMap: Record<string, string | null> = {};
      for (const [key, values] of Object.entries(table)) {
        if (key === 'headName') continue;
        const vals = Array.isArray(values) ? values : [values];
        const name = cleanName(key);
        // 接口多为新→旧，转为旧→新
        seriesMap[name] = [...vals].reverse().map(parsePct);
        let code = resolveCodeFromTableDto(tableDto, key, name);
        if (!code) {
          for (const tag of topEntities) {
            const full = cleanName(String(tag?.fullName || tag?.matchWord || ''));
            if (full === name) {
              code = normalizeBkCode(tag?.secuCode || tag?.entityId);
              if (code) break;
            }
          }
        }
        codeMap[name] = code;
      }
      if (!Object.keys(seriesMap).length) continue;
      bestLen = heads.length;
      bestDates = [...heads].reverse();
      bestMap = seriesMap;
      bestCodeMap = codeMap;
      bestTitle = tableDto?.title || '';
    }
    return { dates: bestDates, seriesMap: bestMap, codeMap: bestCodeMap, title: bestTitle };
  }

  private async rankToday(apiKey: string): Promise<SectorSnapshotItem[]> {
    const merged = new Map<string, SectorSnapshotItem>();
    for (const batch of chunks(SECTOR_UNIVERSE, BATCH_SIZE)) {
      const query = `${batch.join('、')}板块最新涨跌幅`;
      logger.info(`[hotspotFetch:today] ${query}`);
      const result = await this.mxQuery(query, apiKey);
      for (const item of this.extractSnapshotItems(result)) {
        const prev = merged.get(item.name);
        if (!prev) {
          merged.set(item.name, item);
        } else {
          merged.set(item.name, {
            ...item,
            code: item.code || prev.code,
          });
        }
      }
      await sleep(SLEEP_MS);
    }
    return [...merged.values()].sort((a, b) => b.changePct - a.changePct).slice(0, TOP_N);
  }

  private async fetchUniverseSeries(period: 'week' | 'month', apiKey: string) {
    const n = SERIES_LEN[period];
    let dateAxis: string[] | null = null;
    const seriesMap: Record<string, Array<number | null>> = {};
    const codeMap: Record<string, string | null> = {};
    let title = '';

    for (const batch of chunks(SECTOR_UNIVERSE, BATCH_SIZE)) {
      const query = `${batch.join('、')}板块近${n}个交易日每日涨跌幅`;
      logger.info(`[hotspotFetch:${period}] ${query}`);
      const result = await this.mxQuery(query, apiKey);
      const extracted = this.extractSeriesMap(result);
      await sleep(SLEEP_MS);
      if (extracted.title) title = extracted.title;
      if (extracted.dates.length && !dateAxis) dateAxis = extracted.dates;
      for (const [name, vals] of Object.entries(extracted.seriesMap)) {
        let aligned = vals;
        if (dateAxis && vals.length !== dateAxis.length) {
          if (vals.length > dateAxis.length) {
            aligned = vals.slice(-dateAxis.length);
          } else {
            aligned = [...Array(dateAxis.length - vals.length).fill(null), ...vals];
          }
        }
        seriesMap[name] = aligned;
        const code = extracted.codeMap[name] ?? null;
        if (code || codeMap[name] == null) {
          codeMap[name] = code ?? codeMap[name] ?? null;
        }
      }
    }
    return { dates: dateAxis || [], seriesMap, codeMap, title };
  }

  private async buildToday(apiKey: string): Promise<PeriodChart> {
    const top = await this.rankToday(apiKey);
    const names = top.map((x) => x.name);
    return {
      chartType: 'bar',
      dates: [],
      categories: names,
      series: [{ name: '涨跌幅', changePct: top.map((x) => x.changePct) }],
      title: '涨幅前10板块当日截面',
      rankMetric: '今日涨跌幅',
      topNames: names,
      codes: top.map((x) => x.code),
    };
  }

  private async buildPeriodFromPool(period: 'week' | 'month', apiKey: string): Promise<PeriodChart> {
    const { dates, seriesMap, codeMap, title } = await this.fetchUniverseSeries(period, apiKey);
    const scored = Object.entries(seriesMap).map(([name, changePct]) => ({
      name,
      code: codeMap[name] ?? null,
      score: changePct.reduce<number>((sum, v) => sum + (v == null ? 0 : v), 0),
      changePct,
    }));
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, TOP_N);
    const names = top.map((x) => x.name);
    return {
      chartType: 'line',
      dates,
      categories: [],
      series: top.map((x) => ({ name: x.name, changePct: x.changePct })),
      title,
      rankMetric: period === 'week' ? '近一周累计涨跌幅' : '近一个月累计涨跌幅',
      topNames: names,
      codes: top.map((x) => x.code),
    };
  }

  private async xuanguStocks(sector: string, apiKey: string) {
    const queries = [
      `${sector}板块涨幅大于0的股票`,
      `${sector}板块成分股`,
      `${sector}行业涨幅大于0的股票`,
    ];
    for (const q of queries) {
      try {
        const resp = await axios.post(
          MX_XUANGU_URL,
          { keyword: q },
          {
            headers: { 'Content-Type': 'application/json', apikey: apiKey },
            timeout: 90000,
          },
        );
        const data = resp.data;
        if (data?.status !== 0) continue;
        const rows =
          data?.data?.data?.allResults?.result?.dataList || [];
        if (!rows.length) continue;
        const stocks = rows
          .map((row: any) => ({
            code: String(row?.SECURITY_CODE || '').trim(),
            name: String(row?.SECURITY_SHORT_NAME || '').trim(),
            changePct: parsePct(row?.CHG),
            analysis: null as string | null,
          }))
          .filter((s: { code: string; name: string }) => s.code && s.name);
        stocks.sort(
          (a: { changePct: number | null }, b: { changePct: number | null }) =>
            Number(b.changePct != null) - Number(a.changePct != null) ||
            (b.changePct ?? -999) - (a.changePct ?? -999),
        );
        return stocks.slice(0, STOCK_LIMIT);
      } catch (e: any) {
        logger.warn(`[hotspotFetch:xuangu] ${sector} ${q}: ${e?.message || e}`);
      }
    }
    return [];
  }

  private async mxdataEtfs(sector: string, apiKey: string) {
    const queries = [
      `${sector}ETF代码名称涨跌幅`,
      `${sector}相关ETF代码名称最新涨跌幅`,
      `${sector}主题ETF代码名称涨跌幅`,
    ];
    for (const q of queries) {
      try {
        const data = await this.mxQuery(q, apiKey);
        if (data?.status !== 0) continue;
        const inner = data?.data?.data?.searchDataResultDTO || {};
        const entities = listOrEmpty(inner.entityTagDTOList);
        const dtoList = listOrEmpty(inner.dataTableDTOList);

        const etfEnts: Array<{ code: string; name: string }> = [];
        for (const ent of entities) {
          const typeName = String(ent?.entityTypeName || '');
          const className = String(ent?.className || '');
          const full = String(ent?.fullName || '');
          const code = String(ent?.secuCode || '').trim();
          if (!code) continue;
          const blob = typeName + className + full;
          if (!blob.includes('ETF') && !blob.includes('交易型') && !typeName.includes('基金')) {
            continue;
          }
          let short = full;
          if (full.includes('ETF')) {
            const m = full.match(/([\u4e00-\u9fffA-Za-z0-9]+ETF)/);
            short = m ? m[1] : full.slice(0, 20);
          }
          etfEnts.push({ code, name: short });
        }

        const changeMap = new Map<string, number>();
        for (const dto of dtoList) {
          const table = dto?.table || {};
          const codeFromDto = String(dto?.code || '');
          const codeM2 = codeFromDto.match(/(\d{6})/);
          for (const [key, vals] of Object.entries(table)) {
            if (key === 'headName') continue;
            const arr = Array.isArray(vals) ? vals : [vals];
            if (!arr.length) continue;
            const num = parsePct(arr[0]);
            if (num == null) continue;
            const codeM = String(key).match(/(\d{6})/);
            if (codeM) changeMap.set(codeM[1], num);
            if (codeM2) changeMap.set(codeM2[1], num);
          }
        }

        const etfs: Array<{ code: string; name: string; changePct: number | null }> = [];
        const seen = new Set<string>();
        for (const ent of etfEnts) {
          if (seen.has(ent.code)) continue;
          seen.add(ent.code);
          etfs.push({
            code: ent.code,
            name: ent.name,
            changePct: changeMap.has(ent.code) ? changeMap.get(ent.code)! : null,
          });
        }

        if (etfs.length < ETF_LIMIT) {
          for (const dto of dtoList) {
            const entity = String(dto?.entityName || dto?.title || '');
            const codeRaw = String(dto?.code || '');
            const m = (codeRaw || entity).match(/(\d{6})/);
            if (!m) continue;
            const code = m[1];
            if (seen.has(code)) continue;
            if (!entity.toUpperCase().includes('ETF') && !String(dto?.title || '').toUpperCase().includes('ETF')) {
              continue;
            }
            const nameM = entity.match(/([\u4e00-\u9fffA-Za-z0-9]+ETF)/);
            let chg: number | null = null;
            const table = dto?.table || {};
            for (const [key, vals] of Object.entries(table)) {
              if (key === 'headName') continue;
              const arr = Array.isArray(vals) ? vals : [vals];
              if (arr.length) {
                chg = parsePct(arr[0]);
                if (chg != null) break;
              }
            }
            seen.add(code);
            etfs.push({ code, name: nameM ? nameM[1] : entity.slice(0, 24), changePct: chg });
          }
        }

        if (etfs.length) {
          etfs.sort(
            (a, b) =>
              Number(b.changePct != null) - Number(a.changePct != null) ||
              (b.changePct ?? -999) - (a.changePct ?? -999),
          );
          return etfs.slice(0, ETF_LIMIT);
        }
      } catch (e: any) {
        logger.warn(`[hotspotFetch:etf] ${sector} ${q}: ${e?.message || e}`);
      }
    }
    return [];
  }

  private async buildPeriodRecommends(
    sectors: Array<{ name: string; code: string | null }>,
    apiKey: string,
  ): Promise<SectorRecommend[]> {
    const items: SectorRecommend[] = [];
    for (const sector of sectors.slice(0, TOP_SECTORS)) {
      logger.info(`[hotspotFetch:recommend] ${sector.name} ${sector.code || ''}`);
      const stocks = await this.xuanguStocks(sector.name, apiKey);
      await sleep(SLEEP_MS);
      const etfs = await this.mxdataEtfs(sector.name, apiKey);
      await sleep(SLEEP_MS);
      items.push({
        sectorName: sector.name,
        sectorCode: sector.code,
        stocks,
        etfs,
      });
    }
    return items;
  }

  /**
   * 按周期实时拉取并落盘；失败抛错由调用方决定是否降级。
   */
  async refreshPeriodLive(period: HotspotPeriod): Promise<{
    chartFetchedAt: string;
    recommendFetchedAt: string;
  }> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error('未配置 MX_APIKEY，无法实时拉取热点行情');
    }

    const chartFetchedAt = nowFetchedAt();
    const periodChart =
      period === 'today'
        ? await this.buildToday(apiKey)
        : await this.buildPeriodFromPool(period, apiKey);

    const topNames = periodChart.topNames || periodChart.categories || [];
    if (!topNames.length) {
      throw new Error(`周期 ${period} 实时拉取结果为空，拒绝覆盖已有快照`);
    }

    const existingChart = this.readJson<ChartBundle>('chart.json') || {};
    const chartBundle: ChartBundle = {
      ...existingChart,
      fetchedAt: chartFetchedAt,
      source: 'mx-data',
      [period]: periodChart,
    };
    this.writeJson('chart.json', chartBundle);

    const codes = periodChart.codes || topNames.map(() => null);
    const sectorRefs = topNames.map((name, i) => ({ name, code: codes[i] ?? null }));
    const recommends = await this.buildPeriodRecommends(sectorRefs, apiKey);
    const recommendFetchedAt = nowFetchedAt();
    const existingRec = this.readJson<RecommendBundle>('recommend.json') || {};
    const recBundle: RecommendBundle = {
      ...existingRec,
      fetchedAt: recommendFetchedAt,
      source: 'mx-xuangu+mx-data',
      [period]: recommends,
    };
    this.writeJson('recommend.json', recBundle);

    return { chartFetchedAt, recommendFetchedAt };
  }

  /** 读取推荐快照整包 */
  readRecommendBundle(): RecommendBundle | null {
    return this.readJson<RecommendBundle>('recommend.json');
  }

  /** 读取图表快照整包 */
  readChartBundle(): ChartBundle | null {
    return this.readJson<ChartBundle>('chart.json');
  }

  /** 读取大盘广度快照 */
  readMarketBreadth(): MarketBreadthSnapshot | null {
    return this.readJson<MarketBreadthSnapshot>('market.json');
  }

  /** 回写推荐快照整包（用于 AI 分析字段落盘） */
  writeRecommendBundle(bundle: RecommendBundle) {
    this.writeJson('recommend.json', bundle);
  }

  /**
   * 大盘广度实时拉取（东财 push2 盘中数据，无需 MX_APIKEY）
   * - ulist：上证/深证/创业板 点位、涨跌幅、成交额 + 各市场涨跌家数
   * - 涨停池/跌停池：当日涨停/跌停数量
   * 任一步失败仅对应字段为 null，不阻断；全部为空时抛错由调用方降级旧快照。
   */
  async refreshMarketBreadth(): Promise<{ fetchedAt: string }> {
    const fetchedAt = nowFetchedAt();
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

    let indices: MarketIndexQuote[] = [];
    let up: number | null = null;
    let down: number | null = null;
    let flat: number | null = null;

    // ① 指数 + 各市场涨跌家数
    try {
      const url =
        'https://push2.eastmoney.com/api/qt/ulist.np/get' +
        '?ut=fa5fd1943c7b386f172d6893dbfba10b&fltt=2&invt=2' +
        '&fields=f2,f3,f6,f12,f14,f104,f105,f106&secids=1.000001,0.399001,0.399006';
      const resp = await fetch(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
      const json = (await resp.json()) as any;
      const diff = Array.isArray(json?.data?.diff) ? json.data.diff : [];
      indices = diff
        .map((item: any) => ({
          name: String(item?.f14 || '').trim(),
          point: this.toNum(item?.f2),
          changePct: this.toNum(item?.f3),
          amount: this.toNum(item?.f6),
        }))
        .filter((x: MarketIndexQuote) => x.name && x.point != null && x.point > 0);

      // 两市涨跌家数 = 上证指数(沪) + 深证成指(深)；创业板指属深市，不叠加
      const byName = (n: string) =>
        diff.find((it: any) => String(it?.f14 || '').trim() === n);
      const sh = byName('上证指数');
      const sz = byName('深证成指');
      up = this.addOrNull(this.toNum(sh?.f104), this.toNum(sz?.f104));
      down = this.addOrNull(this.toNum(sh?.f105), this.toNum(sz?.f105));
      flat = this.addOrNull(this.toNum(sh?.f106), this.toNum(sz?.f106));
    } catch (e: any) {
      logger.warn(`[hotspotFetch:market] 东财指数/涨跌家数拉取失败: ${e?.message || e}`);
    }

    // ② 涨停/跌停池（best-effort，失败置 null）
    let limitUp: number | null = null;
    let limitDown: number | null = null;
    try {
      limitUp = await this.fetchLimitPoolCount('zt', dateStr);
    } catch (e: any) {
      logger.warn(`[hotspotFetch:market] 涨停池拉取失败: ${e?.message || e}`);
    }
    try {
      limitDown = await this.fetchLimitPoolCount('dt', dateStr);
    } catch (e: any) {
      logger.warn(`[hotspotFetch:market] 跌停池拉取失败: ${e?.message || e}`);
    }

    if (
      !indices.length &&
      up == null &&
      down == null &&
      limitUp == null &&
      limitDown == null
    ) {
      throw new Error('大盘广度拉取结果为空');
    }

    const snapshot: MarketBreadthSnapshot = {
      fetchedAt,
      source: 'eastmoney',
      dataDate: dateStr,
      dataTime: timeStr,
      indices,
      breadth: { up, down, flat, limitUp, limitDown },
    };
    this.writeJson('market.json', snapshot);
    return { fetchedAt };
  }

  /** 东财涨停(zt)/跌停(dt)池当日数量 */
  private async fetchLimitPoolCount(type: 'zt' | 'dt', dateStr: string): Promise<number> {
    const poolType = type === 'zt' ? 'ZT' : 'DT';
    const url =
      `https://push2ex.eastmoney.com/getTopic${poolType}Pool` +
      `?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=500` +
      `&sort=fbt%3Aasc&date=${dateStr.replace(/-/g, '')}`;
    const resp = await fetch(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
    const json = (await resp.json()) as any;
    const pool = json?.data?.pool;
    if (!Array.isArray(pool)) {
      throw new Error(`${type === 'zt' ? '涨停' : '跌停'}池无数据`);
    }
    return pool.length;
  }

  /** 数字归一化：非有限值返回 null；0 视有效（涨跌幅为 0 有意义） */
  private toNum(raw: unknown): number | null {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  /** 两个可为空数值相加，均为空返回 null */
  private addOrNull(a: number | null, b: number | null): number | null {
    if (a == null && b == null) return null;
    return (a || 0) + (b || 0);
  }

  /** 回写推荐快照整包（用于 AI 分析字段落盘） */
  writeRecommendBundle(bundle: RecommendBundle) {
    this.writeJson('recommend.json', bundle);
  }

  /** 规范化某周期推荐：补齐 stocks[].analysis */
  normalizePeriodRecommends(items: SectorRecommend[] | undefined | null): SectorRecommend[] {
    return (items || []).map((item) => ({
      sectorName: item.sectorName,
      sectorCode: item.sectorCode ?? null,
      stocks: (item.stocks || []).map((s) => ({
        code: s.code,
        name: s.name,
        changePct: s.changePct ?? null,
        analysis: s.analysis ?? null,
      })),
      etfs: (item.etfs || []).map((e) => ({
        code: e.code,
        name: e.name,
        changePct: e.changePct ?? null,
      })),
    }));
  }

  /**
   * AI 查询前刷新：成功返回 live；失败且有旧快照则 stale_snapshot；否则抛错。
   */
  async refreshForAiQuery(period: HotspotPeriod): Promise<HotspotRefreshResult> {
    try {
      const live = await this.refreshPeriodLive(period);
      return {
        dataSource: 'live',
        dataFetchedAt: live.recommendFetchedAt || live.chartFetchedAt,
        chartFetchedAt: live.chartFetchedAt,
        recommendFetchedAt: live.recommendFetchedAt,
      };
    } catch (e: any) {
      const msg = e?.message || String(e);
      logger.warn(`热点实时拉取失败，尝试降级快照: ${msg}`);
      if (!this.hasPeriodSnapshot(period)) {
        throw new Error(`实时拉取热点失败且无可用快照：${msg}`);
      }
      const chart = this.readJson<ChartBundle>('chart.json');
      const recommend = this.readJson<RecommendBundle>('recommend.json');
      const dataFetchedAt = recommend?.fetchedAt || chart?.fetchedAt || '未知';
      return {
        dataSource: 'stale_snapshot',
        dataFetchedAt,
        chartFetchedAt: chart?.fetchedAt,
        recommendFetchedAt: recommend?.fetchedAt,
        liveError: msg,
      };
    }
  }
}

function listOrEmpty(v: unknown): any[] {
  return Array.isArray(v) ? v : [];
}

export const hotspotFetchService = new HotspotFetchService();
