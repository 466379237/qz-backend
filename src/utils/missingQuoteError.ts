/**
 * 无行情证券确认错误
 *
 * 背景：上传快照 / 创建复盘都会按腾讯日K取官方收盘价，任一只取不到即整体中止。
 * 新股（申购代码）、新债（申购/中签未上市）在 K 线源里天然没有数据，
 * 因此改为抛出本错误：由控制器返回 code 4093 + 缺失清单，前端弹框询问是否新股/新债，
 * 用户确认后带 newListingCodes 重试。
 */

export interface MissingQuoteItem {
  stockCode: string;
  stockName: string;
  securityType: 'STOCK' | 'ETF' | 'CB';
  quantity: number;
  latestPrice: number;
  costPrice: number;
}

export interface MissingQuoteData {
  tradeDate: string;
  missingQuotes: MissingQuoteItem[];
}

export class MissingQuoteError extends Error {
  /** 业务错误码：无行情证券需用户确认是否新股/新债 */
  readonly code = 4093;
  readonly data: MissingQuoteData;

  constructor(tradeDate: string, items: MissingQuoteItem[]) {
    const names = items.map((i) => `${i.stockCode}（${i.stockName}）`).join('、');
    super(
      `无法获取 ${names} 在 ${tradeDate} 的官方收盘价，可能为新股/新债（尚未上市）。请确认后重试。`,
    );
    this.name = 'MissingQuoteError';
    this.data = { tradeDate, missingQuotes: items };
  }
}
