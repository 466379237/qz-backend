import { eq, like } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { stockPrices, stockPool } from '../../../db/schema.js';
import { logger } from '../../../utils/logger.js';

/** 股票查询结果项（代码/名称互查） */
export interface StockLookupItem {
  code: string;
  name: string;
}

/** 新浪 suggest 接口：支持代码/名称/拼音搜索，type=11 沪深 A 股 */
const SUGGEST_URL = 'https://suggest3.sinajs.cn/suggest/type=11&key=';

/** 妙想 mx-data 查询地址（与 hotspotFetch.service.ts 保持一致） */
const MX_QUERY_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/query';

/**
 * 判断股票名称是否可用（脏名防线）：
 * 排除 空值 / 等于代码 / 纯数字（把代码当名称） / 交易所前缀+代码（如 sh601100）/ 乱码占位（?、）
 */
export function isValidStockName(name: string, stockCode: string): boolean {
  const s = String(name || '').trim();
  if (!s) return false;
  if (s === stockCode) return false;
  if (/^\d+$/.test(s)) return false;
  if (/^(sh|sz|bj)\d{6}$/i.test(s)) return false;
  return !s.includes('?') && !s.includes('\uFFFD');
}

/** 解析新浪 suggest 返回文本（GBK 编码），仅保留沪深 A 股 */
function parseSuggestResult(text: string): StockLookupItem[] {
  const match = text.match(/"([^"]*)"/);
  if (!match?.[1]) return [];
  const items: StockLookupItem[] = [];
  for (const line of match[1].split('\n')) {
    const parts = line.split(',');
    if (parts.length < 5) continue;
    // 返回格式：[0]命中项（按代码搜索时是带前缀 symbol，如 sh601100；按名称搜索时是中文名）
    //           [1]类型 [2]6 位代码 [4]中文名称
    // 仅保留 A 股（type=11），排除基金/债券/指数等
    if (String(parts[1] || '').trim() !== '11') continue;
    const code = String(parts[2] || '').trim();
    // 名称必须取 [4]（中文名）；[0] 仅在 [4]/[6] 缺失时兜底，且需通过有效性校验
    const name = String(parts[4] || parts[6] || parts[0] || '').trim();
    if (!/^\d{6}$/.test(code)) continue;
    if (!isValidStockName(name, code)) continue;
    items.push({ code, name });
  }
  return items;
}

/**
 * 股票代码/名称互查服务
 * 查询顺序：本地库（代码精确匹配）→ 新浪 suggest（代码/名称均可）→ 本地库（名称模糊匹配兜底）
 */
export class StockLookupService {
  /**
   * 代码/名称互查（输入其一即可），返回候选列表
   * @param keyword 股票代码（6 位数字）或股票名称
   * @param limit 最大返回条数，默认 10
   */
  async search(keyword: string, limit = 10): Promise<StockLookupItem[]> {
    const kw = String(keyword || '').trim();
    if (!kw) return [];

    // 1) 6 位代码：本地库精确匹配优先（名称以库内为准，规避新浪 GBK 乱码）
    if (/^\d{6}$/.test(kw)) {
      const fromDb = await this.findByCodeInDb(kw);
      if (fromDb) return [fromDb];
    }

    // 2) 新浪 suggest 兜底（代码/名称均可）
    const viaSina = await this.searchViaSina(kw);
    if (viaSina.length) return viaSina.slice(0, limit);

    // 3) 本地库名称模糊匹配兜底（外部接口异常时）
    return this.searchByNameInDb(kw, limit);
  }

  /**
   * 权威解析（妙想优先，新浪/本地库兜底）：输入代码或名称，返回候选 code+name
   * 用于「新增股票点确定后回填」场景，替代原来的失焦自动补全
   */
  async resolve(keyword: string, limit = 10): Promise<StockLookupItem[]> {
    const kw = String(keyword || '').trim();
    if (!kw) return [];
    try {
      const result = await this.mxQuery(`${kw}最新价`);
      if (result?.status === 0) {
        const items = this.parseMxEntities(result);
        if (items.length) return items.slice(0, limit);
      } else {
        logger.warn(`妙想查询失败 keyword=${kw}: ${result?.message}`);
      }
    } catch (error: any) {
      // 未配置 MX_APIKEY / 网络异常 / 调用超限 → 走新浪兜底，不阻断功能
      logger.warn(`妙想查询异常 keyword=${kw}: ${error?.message}`);
    }
    return this.search(kw, limit);
  }

  /**
   * 按代码解析权威名称（脏名修复用）：本地库有效名称优先，其次新浪 suggest
   * 两处均拿不到有效名称时返回 null，由调用方保留原值
   */
  async resolveNameByCode(stockCode: string): Promise<string | null> {
    const code = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(code)) return null;

    const fromDb = await this.findByCodeInDb(code);
    if (fromDb && isValidStockName(fromDb.name, code)) return fromDb.name;

    const viaSina = await this.searchViaSina(code);
    const hit = viaSina.find((it) => it.code === code && isValidStockName(it.name, code));
    return hit?.name || null;
  }

  /** 妙想 mx-data 自然语言查询（apikey 走环境变量 MX_APIKEY），60s 超时 */
  private async mxQuery(toolQuery: string): Promise<any> {
    const apiKey = String(process.env.MX_APIKEY || '').trim();
    if (!apiKey) throw new Error('MX_APIKEY 未配置');
    const resp = await fetch(MX_QUERY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: apiKey },
      body: JSON.stringify({ toolQuery }),
      signal: AbortSignal.timeout(60000),
    });
    if (!resp.ok) throw new Error(`妙想接口 HTTP ${resp.status}`);
    return resp.json();
  }

  /** 从妙想返回中提取 A 股证券主体（secuCode 6 位数字 + fullName），按代码去重 */
  private parseMxEntities(result: any): StockLookupItem[] {
    const search = result?.data?.data?.searchDataResultDTO || {};
    const dtos = Array.isArray(search.dataTableDTOList) ? search.dataTableDTOList : [];
    const tags = [
      ...(Array.isArray(search.entityTagDTOList) ? search.entityTagDTOList : []),
      ...dtos.flatMap((dto: any) => [
        ...(Array.isArray(dto?.entityTagDTOList) ? dto.entityTagDTOList : []),
        ...(dto?.entityTagDTO ? [dto.entityTagDTO] : []),
      ]),
    ];
    const items: StockLookupItem[] = [];
    const seen = new Set<string>();
    for (const tag of tags) {
      // 仅保留 6 位数字代码（过滤 BK 板块码等），名称取 fullName
      const code = String(tag?.secuCode || '').trim();
      const name = String(tag?.fullName || tag?.shortName || '').trim();
      if (!/^\d{6}$/.test(code) || !name || seen.has(code)) continue;
      seen.add(code);
      items.push({ code, name });
    }
    return items;
  }

  /** 本地库按代码精确匹配：优先 stock_prices（行情表），其次 stock_pool（股池） */
  private async findByCodeInDb(code: string): Promise<StockLookupItem | null> {
    const db = getDb();
    try {
      const priceRows = await db
        .select({ code: stockPrices.stockCode, name: stockPrices.stockName })
        .from(stockPrices)
        .where(eq(stockPrices.stockCode, code))
        .limit(1);
      if (priceRows[0]?.name) return { code: priceRows[0].code, name: priceRows[0].name };

      const poolRows = await db
        .select({ code: stockPool.stockCode, name: stockPool.stockName })
        .from(stockPool)
        .where(eq(stockPool.stockCode, code))
        .limit(1);
      if (poolRows[0]?.name) return { code: poolRows[0].code, name: poolRows[0].name };
    } catch (error: any) {
      logger.error(`本地库股票代码查询失败 ${code}:`, error.message);
    }
    return null;
  }

  /** 新浪 suggest 搜索（代码/名称/拼音均支持） */
  private async searchViaSina(keyword: string): Promise<StockLookupItem[]> {
    try {
      const resp = await fetch(`${SUGGEST_URL}${encodeURIComponent(keyword)}`, {
        headers: {
          Referer: 'https://finance.sina.com.cn',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      });
      // 新浪返回 GBK 编码，需按 gbk 解码避免中文乱码
      const text = new TextDecoder('gbk').decode(await resp.arrayBuffer());
      const items = parseSuggestResult(text);
      if (items.length) {
        logger.info(`新浪股票查询成功 keyword=${keyword}, 命中 ${items.length} 条`);
      }
      return items;
    } catch (error: any) {
      logger.error(`新浪股票查询失败 keyword=${keyword}:`, error.message);
      return [];
    }
  }

  /** 本地库名称模糊匹配兜底 */
  private async searchByNameInDb(keyword: string, limit: number): Promise<StockLookupItem[]> {
    const db = getDb();
    const pattern = `%${keyword}%`;
    try {
      const priceRows = await db
        .select({ code: stockPrices.stockCode, name: stockPrices.stockName })
        .from(stockPrices)
        .where(like(stockPrices.stockName, pattern))
        .limit(limit);
      const poolRows = await db
        .select({ code: stockPool.stockCode, name: stockPool.stockName })
        .from(stockPool)
        .where(like(stockPool.stockName, pattern))
        .limit(limit);

      const items: StockLookupItem[] = [];
      const seen = new Set<string>();
      for (const row of [...priceRows, ...poolRows]) {
        if (!row.code || !row.name || seen.has(row.code)) continue;
        seen.add(row.code);
        items.push({ code: row.code, name: row.name });
        if (items.length >= limit) break;
      }
      return items;
    } catch (error: any) {
      logger.error(`本地库股票名称查询失败 ${keyword}:`, error.message);
      return [];
    }
  }
}

export const stockLookupService = new StockLookupService();
