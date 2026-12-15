/**
 * 资讯来源可信级别判定（后端按域名判定，AI 不可自行提升级别）
 * A：政府/监管/交易所/法定披露/公司公告类原始来源
 * B：主流财经媒体、券商研究等有一定采编/研究能力的来源
 * C：其余（自媒体、聚合页、无法识别来源），只能作为线索
 */

const A_LEVEL_DOMAINS = [
  'gov.cn',
  'csrc.gov.cn',
  'sse.com.cn',
  'szse.cn',
  'bse.cn',
  'cninfo.com.cn',
  'pbc.gov.cn',
  'stats.gov.cn',
  'ndrc.gov.cn',
  'mof.gov.cn',
  'samr.gov.cn',
  'miit.gov.cn',
];

const B_LEVEL_DOMAINS = [
  'cls.cn',
  'stcn.com',
  'cs.com.cn',
  'cnstock.com',
  'yicai.com',
  'jiemian.com',
  '21jingji.com',
  'nbd.com.cn',
  'finance.eastmoney.com',
  'caixin.com',
  'thepaper.cn',
  'xinhuanet.com',
  'people.com.cn',
];

function hostMatches(host: string, pattern: string): boolean {
  return host === pattern || host.endsWith(`.${pattern}`);
}

export function extractHost(url: unknown): string | null {
  const s = String(url ?? '').trim();
  if (!s) return null;
  try {
    return new URL(s).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

export function resolveNewsSourceLevel(url: unknown): 'A' | 'B' | 'C' {
  const host = extractHost(url);
  if (!host) return 'C';
  if (A_LEVEL_DOMAINS.some((d) => hostMatches(host, d))) return 'A';
  if (B_LEVEL_DOMAINS.some((d) => hostMatches(host, d))) return 'B';
  return 'C';
}
