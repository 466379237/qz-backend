/**
 * 刷新热点快照（含 BK code + 推荐股串行 AI 分析），并同步前端固化 TS
 * 用法：npx tsx scripts/refresh-hotspots-with-codes.mjs [today|week|month|all]
 * 环境：MX_APIKEY；AI 分析走常用设置 hotspot_ai_mode_id / hotspot_ai_model_id
 */
import 'dotenv/config';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { hotspotFetchService } from '../src/services/hotspotFetch.service.ts';
import { hotspotService } from '../src/services/hotspot.service.ts';
import { initDatabase } from '../src/config/database.ts';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', 'data', 'hotspots');
const webChart = join(here, '..', '..', 'qz-web', 'src', 'views', 'investment', 'hotspotsChartData.ts');
const webRec = join(here, '..', '..', 'qz-web', 'src', 'views', 'investment', 'hotspotsRecommendData.ts');

const arg = (process.argv[2] || 'today').toLowerCase();
const periods = arg === 'all' ? ['today', 'week', 'month'] : [arg];

function nowFetchedAt() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function syncFrontendTs() {
  const chartPath = join(dataDir, 'chart.json');
  const recPath = join(dataDir, 'recommend.json');
  if (!existsSync(chartPath) || !existsSync(recPath)) {
    throw new Error('缺少 chart.json / recommend.json');
  }
  const chart = JSON.parse(readFileSync(chartPath, 'utf-8'));
  const recommend = JSON.parse(readFileSync(recPath, 'utf-8'));

  for (const p of ['today', 'week', 'month']) {
    if (chart[p]) {
      const names = chart[p].topNames || chart[p].categories || [];
      if (!Array.isArray(chart[p].codes) || chart[p].codes.length !== names.length) {
        chart[p].codes = names.map((_, i) => chart[p].codes?.[i] ?? null);
      }
    }
    if (Array.isArray(recommend[p])) {
      recommend[p] = hotspotFetchService.normalizePeriodRecommends(recommend[p]);
    }
  }

  const chartHeader = `/**
 * 热点风向板块涨跌曲线数据
 * 由 mx-data skill 按涨幅动态取前10后固化（密钥不下发前端）
 * 拉取时间：${chart.fetchedAt || nowFetchedAt()}
 */

export type HotspotPeriod = 'today' | 'week' | 'month'

export type HotspotChartType = 'line' | 'bar'

export interface SectorSeries {
  /** 板块名称 */
  name: string
  /** 与 dates / categories 对齐的涨跌幅（%） */
  changePct: Array<number | null>
}

export interface PeriodChartData {
  /** line=日频折线；bar=今日截面柱状 */
  chartType: HotspotChartType
  dates: string[]
  /** 柱状图类目轴（板块名）；折线时为空 */
  categories: string[]
  series: SectorSeries[]
  title: string
  /** 排名口径说明 */
  rankMetric: string
  /** 涨幅前N板块名称（已按涨幅降序） */
  topNames: string[]
  /** 与 topNames / categories 同序的板块 BK 码，取不到为 null */
  codes: Array<string | null>
}

export interface HotspotsChartBundle {
  fetchedAt: string
  source: string
  today: PeriodChartData
  week: PeriodChartData
  month: PeriodChartData
}

export const hotspotsChartData: HotspotsChartBundle =
`;

  const chartFooter = `

export function getPeriodChartData(period: HotspotPeriod): PeriodChartData {
  return hotspotsChartData[period]
}
`;

  const recHeader = `/**
 * 热点风向 — 前4板块推荐股票与 ETF
 * 由 mx-xuangu / mx-data 拉取后固化（密钥不下发前端）
 * 拉取时间：${recommend.fetchedAt || nowFetchedAt()}
 */

import type { HotspotPeriod } from './hotspotsChartData'

export interface RecommendStock {
  code: string
  name: string
  changePct: number | null
  /** AI 短评；未分析或失败为 null */
  analysis: string | null
}

export interface RecommendEtf {
  code: string
  name: string
  changePct: number | null
}

export interface SectorRecommend {
  sectorName: string
  /** 东财板块 BK 码，取不到为 null */
  sectorCode: string | null
  stocks: RecommendStock[]
  etfs: RecommendEtf[]
}

export interface HotspotsRecommendBundle {
  fetchedAt: string
  source: string
  today: SectorRecommend[]
  week: SectorRecommend[]
  month: SectorRecommend[]
}

export const hotspotsRecommendData: HotspotsRecommendBundle =
`;

  const recFooter = `

export function getPeriodRecommends(period: HotspotPeriod): SectorRecommend[] {
  return hotspotsRecommendData[period]
}
`;

  writeFileSync(webChart, chartHeader + JSON.stringify(chart, null, 2) + chartFooter, 'utf-8');
  writeFileSync(webRec, recHeader + JSON.stringify(recommend, null, 2) + recFooter, 'utf-8');
  console.log('已同步前端 TS:', webChart, webRec);
}

async function main() {
  if (!process.env.MX_APIKEY?.trim()) {
    throw new Error('未配置 MX_APIKEY');
  }
  await initDatabase();

  for (const period of periods) {
    if (!['today', 'week', 'month'].includes(period)) {
      throw new Error(`非法周期: ${period}`);
    }
    console.log(`开始刷新行情 ${period} ...`);
    const result = await hotspotFetchService.refreshPeriodLive(period);
    console.log(`完成行情 ${period}`, result);

    console.log(`开始串行 AI 分析推荐股 ${period} ...`);
    try {
      const enrich = await hotspotService.enrichRecommendAnalysis(period);
      console.log(`完成分析 ${period}`, enrich);
    } catch (e) {
      console.warn(`分析 ${period} 失败（行情已落盘）:`, e?.message || e);
    }
  }

  const chart = JSON.parse(readFileSync(join(dataDir, 'chart.json'), 'utf-8'));
  for (const p of ['today', 'week', 'month']) {
    const names = chart[p]?.topNames || [];
    const codes = chart[p]?.codes || [];
    const idx = names.indexOf('机器人');
    if (idx >= 0) {
      console.log(`[核对] ${p} 机器人 => ${codes[idx]}`);
    }
  }

  syncFrontendTs();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
