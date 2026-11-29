/**
 * 单源适配器注册表 + 可注册源目录
 *
 * 两个事实源分工：
 *   - SOURCE_CATALOG：服务端「已实现的 adapter 目录」，数据源管理页新增源时只能从这里选，
 *     防止运营以为能在页面上「配置一种新协议」；
 *   - SOURCE_ADAPTERS：runtime 反查表，tool 节点按 source_key 拿到具体 adapter。
 *
 * 新增一种**新协议**仍必须改代码 + 在这里登记，页面只负责启停/超时/重试。
 */

import { quoteSinaAdapter } from './quoteSina.adapter.js';
import { quoteEastmoneyAdapter } from './quoteEastmoney.adapter.js';
import { klineTencentIfzqAdapter, klineTencentProxyAdapter } from './klineTencent.adapter.js';
import { klineSinaAdapter } from './klineSina.adapter.js';
import { sectorMxAdapter } from './sectorMx.adapter.js';
import { sectorEastmoneyAdapter, sectorEastmoneyDelayAdapter } from './sectorEastmoney.adapter.js';
import { overseasIndexSinaAdapter } from './overseasIndexSina.adapter.js';
import type { MarketDataCategory } from './types.js';

export * from './types.js';
export { quoteSinaAdapter, quoteEastmoneyAdapter };
export { klineTencentIfzqAdapter, klineTencentProxyAdapter, klineSinaAdapter };
export { sectorMxAdapter, sectorEastmoneyAdapter, sectorEastmoneyDelayAdapter };
export { overseasIndexSinaAdapter };

/** 可注册源目录（新增源下拉用；与迁移 215 的种子一一对应） */
export interface SourceCatalogItem {
  sourceKey: string;
  sourceName: string;
  category: MarketDataCategory;
  level: 'L1' | 'L2' | 'L3' | 'L4';
  host: string;
  description: string;
}

export const SOURCE_CATALOG: SourceCatalogItem[] = [
  {
    sourceKey: 'sina-hq',
    sourceName: '新浪实时行情',
    category: 'QUOTE',
    level: 'L2',
    host: 'hq.sinajs.cn',
    description: '新浪实时行情（GBK 解码），行情首选源',
  },
  {
    sourceKey: 'sina-global',
    sourceName: '新浪全球指数',
    category: 'QUOTE',
    level: 'L2',
    host: 'hq.sinajs.cn',
    description: '新浪全球指数（韩/日/美/港），外盘指数首选源',
  },
  {
    sourceKey: 'eastmoney-push2',
    sourceName: '东财 push2 实时/板块',
    category: 'QUOTE',
    level: 'L2',
    host: 'push2.eastmoney.com',
    description: '东财 push2，实时行情兜底 / 板块指数日K',
  },
  {
    sourceKey: 'eastmoney-push2delay',
    sourceName: '东财 push2 延迟镜像',
    category: 'SECTOR',
    level: 'L3',
    host: 'push2delay.eastmoney.com',
    description: '东财 push2 主域被 WAF 拦截时的同构延迟镜像',
  },
  {
    sourceKey: 'tencent-ifzq',
    sourceName: '腾讯日K主源',
    category: 'KLINE',
    level: 'L2',
    host: 'web.ifzq.gtimg.cn',
    description: '腾讯日K主源（qfqday 前复权）',
  },
  {
    sourceKey: 'tencent-qq-proxy',
    sourceName: '腾讯日K备用',
    category: 'KLINE',
    level: 'L2',
    host: 'proxy.finance.qq.com',
    description: '腾讯日K备用（同结构同单位）',
  },
  {
    sourceKey: 'sina-kline',
    sourceName: '新浪日K兜底',
    category: 'KLINE',
    level: 'L2',
    host: 'quotes.sina.cn',
    description: '新浪日K兜底（volume 单位股→÷100 归一为手）',
  },
  {
    sourceKey: 'sina-5m',
    sourceName: '新浪5分钟K',
    category: 'KLINE',
    level: 'L2',
    host: 'quotes.sina.cn',
    description: '训练分时回放：5 分钟K（可回溯约 42 个交易日，只能取最近 N 根）',
  },
  {
    sourceKey: 'eastmoney-5m',
    sourceName: '东财5分钟K',
    category: 'KLINE',
    level: 'L2',
    host: 'push2his.eastmoney.com',
    description: '训练分时回放：5 分钟K（按 beg/end 精确取日，窗口约 31 个交易日）',
  },
  {
    sourceKey: 'mx-data',
    sourceName: '妙想权威数据',
    category: 'SECTOR',
    level: 'L1',
    host: 'mkapi2.dfcfs.com',
    description: '妙想板块每日收盘价（需 MX_APIKEY），板块首选源',
  },
];

/** source_key → adapter（tool 节点按 key 反查） */
export const SOURCE_ADAPTERS = {
  'sina-hq': quoteSinaAdapter,
  'sina-global': overseasIndexSinaAdapter,
  'eastmoney-push2': quoteEastmoneyAdapter,
  'tencent-ifzq': klineTencentIfzqAdapter,
  'tencent-qq-proxy': klineTencentProxyAdapter,
  'sina-kline': klineSinaAdapter,
  'mx-data': sectorMxAdapter,
  'eastmoney-push2delay': sectorEastmoneyDelayAdapter,
} as const;

/** 东财 push2 同时承载行情兜底与板块日K，注册表里以行情 adapter 为准；
 *  板块调用点直接用 sectorEastmoneyAdapter，不用这张表。 */
export { sectorEastmoneyAdapter as eastmoneySectorAdapter };

/** 判断某个 source_key 是否已实现（数据源管理页新增校验用） */
export function isKnownSourceKey(sourceKey: string): boolean {
  return SOURCE_CATALOG.some((item) => item.sourceKey === String(sourceKey ?? '').trim());
}
