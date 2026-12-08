/** 个人复盘截图识别：仅描述识别接口契约，不涉及业务落库 */

export type ReviewImageKind = 'holdings' | 'conditions';

export interface RecognizeReviewImageDto {
  kind: ReviewImageKind;
  /** 可选：在 AI 设置中指定模型；不传使用默认启用模型 */
  modelId?: number;
  /** 可选：使用同一 API 配置时覆盖模型名（如 deepseek-f） */
  modelName?: string;
}

export interface HoldingImageRow {
  rowNo: number;
  stockCode: string;
  stockName: string;
  quantity: number | null;
  availableQty: number | null;
  costPrice: number | null;
  latestPrice: number | null;
  positionPercent: number | null;
  pnlRatio: number | null;
  pnlAmount: number | null;
  truncatedFields: string[];
}

export interface ConditionImageRow {
  rowNo: number;
  sourceOrderKey: string;
  statusText: string;
  typeText: string;
  category: 'GRID' | 'TP_SL' | 'STOP_LOSS' | 'DIP_BUY' | 'PULLBACK_SELL' | 'OTHER';
  stockCode: string;
  stockName: string;
  conditionText: string;
  orderText: string;
  createdAtText: string;
  validUntilText: string;
  side: 'BUY' | 'SELL' | 'BOTH' | '';
  quantityText: string;
  quantityValue: number | null;
  quantityMode: 'SHARES' | 'AMOUNT' | 'UNKNOWN';
  basePrice: number | null;
  risePct: number | null;
  fallPct: number | null;
  priceLower: number | null;
  priceUpper: number | null;
  tpPrice: number | null;
  slPrice: number | null;
  monitorPrice: number | null;
  pullbackPct: number | null;
  bouncePct: number | null;
  priceModeText: string;
  truncatedFields: string[];
}

export interface ReviewImageFileError {
  fileName: string;
  message: string;
}

export interface RecognizeReviewImageResult {
  kind: ReviewImageKind;
  model: string;
  holdings: HoldingImageRow[];
  conditionOrders: ConditionImageRow[];
  warnings: string[];
  fileErrors: ReviewImageFileError[];
}
