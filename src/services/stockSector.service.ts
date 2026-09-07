import { logger } from '../utils/logger.js';

/** 每股最多保留板块数（东财 slist 含行业+概念，尾部多为指数/风格类，取前 30 足够） */
const MAX_SECTORS = 30;
/** industry 列 varchar(512)，拼接串截断上限留余量 */
const MAX_JOINED_LENGTH = 500;

/**
 * 个股板块归属服务 — 东财 push2 slist 接口（行业+概念板块，天然多值）
 * 无需 MX_APIKEY；失败返回空数组不抛出，由调用方决定是否阻断
 */
export class StockSectorService {
  /**
   * 拉取个股所属板块名列表（按东财返回序，去空去重，最多 30 个）
   * @param stockCode 6 位证券代码；6 开头为沪市(secid=1.)，其余深市(secid=0.)
   */
  async fetchSectorNames(stockCode: string): Promise<string[]> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) return [];
    const secid = `${code.startsWith('6') ? '1' : '0'}.${code}`;
    const url =
      'https://push2.eastmoney.com/api/qt/slist/get' +
      `?spt=3&secid=${secid}&fields=f12,f14&pn=1&pz=50&po=1&np=1&fltt=2&invt=2` +
      '&ut=bd1d9ddb04089700cf9c27f6f7426281';
    try {
      const resp = await fetch(url, {
        headers: {
          Referer: 'https://quote.eastmoney.com/',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) throw new Error(`东财板块接口 HTTP ${resp.status}`);
      const json = (await resp.json()) as any;
      const diff = Array.isArray(json?.data?.diff) ? json.data.diff : [];
      const names: string[] = [];
      const seen = new Set<string>();
      for (const item of diff) {
        const name = String(item?.f14 || '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
        if (names.length >= MAX_SECTORS) break;
      }
      return names;
    } catch (error: any) {
      logger.warn(`[stockSector] 拉取 ${code} 所属板块失败: ${error?.message || error}`);
      return [];
    }
  }

  /** 板块名数组 → 逗号分隔串（截断至 500 字符，避免超列宽） */
  joinSectorNames(names: string[]): string {
    let joined = '';
    for (const name of names) {
      const next = joined ? `${joined},${name}` : name;
      if (next.length > MAX_JOINED_LENGTH) break;
      joined = next;
    }
    return joined;
  }
}

export const stockSectorService = new StockSectorService();
