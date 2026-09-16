/**
 * 数据获取模块 — 数据源等级注册表（统一事实来源）
 *
 * 等级 = 权威性 + 新鲜度的综合排序，沿用项目既有约定：
 *   L1 权威（妙想 mx-*，收盘/复盘权威落库）→ L2 实时免费 → L3 延迟镜像 → L4 合成兜底。
 *
 * 本次落地为「统一来源事实 + 文档」，试点 provider（quote/kline）按注册表标注
 * source/sourceLevel；存量服务内部降级链的顺序调整留待后续批次，避免回归。
 */

import type { DataSourceLevel } from './types.js';

export interface DataSourceMeta {
  /** 数据源唯一 id，如 'sina-hq' | 'eastmoney-push2' */
  id: string;
  level: DataSourceLevel;
  /** 主机/域名 */
  host: string;
  /** 同等级内优先序，数字小优先 */
  priority: number;
  /** 统一默认超时（毫秒），L2/L3 默认 8000 */
  timeoutMs: number;
  /** 默认重试次数（0） */
  retry: number;
  remark: string;
}

export const DATA_SOURCES: DataSourceMeta[] = [
  // ---- L1 权威：妙想，仅收盘/复盘权威落库 ----
  { id: 'mx-data', level: 'L1', host: 'mkapi2.dfcfs.com', priority: 1, timeoutMs: 10000, retry: 0, remark: '妙想权威数据（需 MX_APIKEY）' },
  // ---- L2 实时免费 ----
  { id: 'sina-hq', level: 'L2', host: 'hq.sinajs.cn', priority: 10, timeoutMs: 8000, retry: 0, remark: '新浪实时行情（GBK 解码）' },
  { id: 'eastmoney-push2', level: 'L2', host: 'push2.eastmoney.com', priority: 11, timeoutMs: 8000, retry: 0, remark: '东财 push2 实时/板块/股本' },
  { id: 'tencent-ifzq', level: 'L2', host: 'web.ifzq.gtimg.cn', priority: 12, timeoutMs: 8000, retry: 0, remark: '腾讯日K主源（qfqday 前复权）' },
  { id: 'tencent-qq-proxy', level: 'L2', host: 'proxy.finance.qq.com', priority: 13, timeoutMs: 8000, retry: 0, remark: '腾讯日K备用（同结构同单位）' },
  { id: 'tencent-qt', level: 'L2', host: 'qt.gtimg.cn', priority: 14, timeoutMs: 8000, retry: 0, remark: '腾讯指数/流通股本兜底' },
  { id: 'sina-kline', level: 'L2', host: 'quotes.sina.cn', priority: 15, timeoutMs: 8000, retry: 0, remark: '新浪日K兜底（volume 单位股→÷100）' },
  // ---- L3 延迟镜像：主域被 WAF 拦截时的同构镜像 ----
  { id: 'eastmoney-push2delay', level: 'L3', host: 'push2delay.eastmoney.com', priority: 20, timeoutMs: 8000, retry: 0, remark: '东财 push2 延迟镜像' },
  // ---- L4 合成兜底：无直接接口时的推算 ----
  { id: 'synthetic', level: 'L4', host: '-', priority: 30, timeoutMs: 0, retry: 0, remark: '成分股等权合成 / 昨收推算涨跌幅' },
  // ---- 本地/引擎数据（非外部行情，但统一入注册表便于 source 标注） ----
  { id: 'local-db', level: 'L2', host: 'local', priority: 1, timeoutMs: 0, retry: 0, remark: '本地库查询（代码/名称精确匹配）' },
  { id: 'eastmoney-datacenter', level: 'L2', host: 'datacenter-web.eastmoney.com', priority: 12, timeoutMs: 8000, retry: 0, remark: '东财 datacenter（股东户数/融资融券）' },
  { id: 'eastmoney-f10', level: 'L2', host: 'emweb.securities.eastmoney.com', priority: 16, timeoutMs: 8000, retry: 0, remark: '东财 F10 股东研究（holder 兜底）' },
];

/** 按 id 取数据源元信息，未注册返回 undefined */
export function resolveSource(id: string): DataSourceMeta | undefined {
  return DATA_SOURCES.find((s) => s.id === id);
}