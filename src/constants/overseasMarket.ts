/**
 * 外盘指数目录（韩国 / 日本 / 美国 / 港股）
 *
 * 为什么集中在这里：
 *   1) 工作流入参、单源适配器归一、接口分组输出三处都要用到同一批 secid 与市场归属，
 *      分散硬编码容易出现「工作流取 6 个、前端只显示 5 个」的漂移；
 *   2) secid 为东财全球指数口径（100.xxx），同时保留新浪全球指数代码（sinaCode），
 *      两个源共用同一份目录，避免「工作流取 6 个、前端只显示 5 个」的漂移；
 *   3) 顺序即前端分组展示顺序，新增指数只改本文件 + 迁移里的工作流入参由 service 动态组装。
 */

/** 市场枚举：韩国 / 日本 / 美国 / 港股 */
export type OverseasMarketKey = 'KR' | 'JP' | 'US' | 'HK';

/** 单个外盘指数定义 */
export interface OverseasIndexDef {
  /** 东财 secid，如 100.KS11（前端展示与接口输出的唯一键） */
  secid: string;
  /** 指数代码（东财 f12），如 KS11 */
  code: string;
  /** 默认展示名（上游返回名称时以上游为准） */
  name: string;
  /** 所属市场 */
  market: OverseasMarketKey;
  /** 新浪全球指数代码（sina-global 源用），如 b_KOSPI / gb_dji */
  sinaCode: string;
}

/** 交易时段（当地时间，HH:mm，左闭右开） */
export interface OverseasMarketSessionDef {
  start: string;
  end: string;
}

/** 单个市场的时区与交易时段（状态由前端按当地时钟实时计算） */
export interface OverseasMarketDef {
  key: OverseasMarketKey;
  name: string;
  /** IANA 时区，如 Asia/Seoul */
  timezone: string;
  /** 当地交易时段；多地午休时拆成两段 */
  sessions: OverseasMarketSessionDef[];
}

/** 市场分组（顺序即页面展示顺序；时段为各交易所常规交易时段） */
export const OVERSEAS_MARKETS: OverseasMarketDef[] = [
  {
    key: 'KR',
    name: '韩国',
    timezone: 'Asia/Seoul',
    // 韩国交易所（KRX）常规时段：09:00-15:30，无午休
    sessions: [{ start: '09:00', end: '15:30' }],
  },
  {
    key: 'JP',
    name: '日本',
    timezone: 'Asia/Tokyo',
    // 东京证券交易所（TSE）：09:00-11:30 / 12:30-15:30（2024-11 起收盘延至 15:30）
    sessions: [
      { start: '09:00', end: '11:30' },
      { start: '12:30', end: '15:30' },
    ],
  },
  {
    key: 'US',
    name: '美国',
    timezone: 'America/New_York',
    // 纽交所/纳斯达克常规时段：09:30-16:00（时区自动处理夏令时）
    sessions: [{ start: '09:30', end: '16:00' }],
  },
  {
    key: 'HK',
    name: '港股',
    timezone: 'Asia/Hong_Kong',
    // 港交所（HKEX）：09:30-12:00 / 13:00-16:00
    sessions: [
      { start: '09:30', end: '12:00' },
      { start: '13:00', end: '16:00' },
    ],
  },
];

/** 外盘指数清单 */
export const OVERSEAS_INDICES: OverseasIndexDef[] = [
  { secid: '100.KS11', code: 'KS11', name: '韩国KOSPI', market: 'KR', sinaCode: 'b_KOSPI' },
  { secid: '100.N225', code: 'N225', name: '日经225', market: 'JP', sinaCode: 'int_nikkei' },
  { secid: '100.DJIA', code: 'DJIA', name: '道琼斯', market: 'US', sinaCode: 'gb_dji' },
  { secid: '100.NDX', code: 'NDX', name: '纳斯达克', market: 'US', sinaCode: 'gb_ndx' },
  { secid: '100.SPX', code: 'SPX', name: '标普500', market: 'US', sinaCode: 'gb_inx' },
  { secid: '100.HSI', code: 'HSI', name: '恒生指数', market: 'HK', sinaCode: 'rt_hkHSI' },
];

/** 工作流 key（迁移 219 种子） */
export const OVERSEAS_MARKET_WORKFLOW_KEY = 'market_overseas_index_v1';
