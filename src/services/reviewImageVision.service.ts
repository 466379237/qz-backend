import axios from 'axios';
import { aiModelService } from '../modules/data-analysis/providers/aiModel.provider.js';
import { logger } from '../utils/logger.js';
import { startLlmCall } from './llmCallLog.service.js';
import type {
  ConditionImageRow,
  HoldingImageRow,
  ReviewImageKind,
  RecognizeReviewImageResult,
} from '../types/reviewImageImport.js';

/**
 * 券商表格截图识别。
 *
 * 为什么独立网关：现有 aiMode/aiModel 的消息类型只接受字符串 content，
 * 而视觉模型需要 OpenAI 兼容的 image_url 内容数组。这里只做一次无业务副作用的识别调用，
 * 不经过智能体技能/工作流，避免把图片塞进文本提示词或误触发工具。
 */

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);

const HOLDING_PROMPT = `你是券商持仓表格结构化助手。请逐行识别图片中的持仓表，不要总结、不要合并、不要猜测被省略号遮挡的内容。
只输出 JSON 对象，格式 {"rows":[...]}，rows 与图片数据行一一对应，表头/分组行不计入行数。
每行字段：rowNo(从1开始), stockCode(6位字符串), stockName, quantity(持仓数量数字), availableQty(可用数量数字), costPrice(成本价数字), latestPrice(最新价数字), positionPercent(个股仓位百分数数字，如26.36), pnlRatio(持仓盈亏比例百分数数字，保留负号), pnlAmount(持仓盈亏金额数字，保留负号), truncatedFields(数组)。
注意：截图列顺序是“成本价”在“最新价”之前，严禁互换。数字去掉千分位、% 和货币符号；“--”或无法识别用 null。
名称、代码或关键数字被截断时，把对应字段名加入 truncatedFields；只要原文出现省略号，就把无法完整获得的字段加入数组。不要输出 Markdown。`;

const CONDITION_PROMPT = `你是券商条件单表格结构化助手。请逐行识别图片中的全部条件单，包括监控中、已暂停、已终止等所有状态，不要遗漏，不要合并相同股票。
只输出 JSON 对象，格式 {"rows":[...]}，rows 与图片数据行一一对应，表头/复选框行不计入行数。
每行字段：
rowNo(从1开始), statusText(条件单状态原文), typeText(条件单类型原文), category(只能是 GRID/TP_SL/STOP_LOSS/DIP_BUY/PULLBACK_SELL/OTHER),
stockCode(6位字符串), stockName, conditionText(完整触发条件原文，含省略号), orderText(完整委托方式原文), createdAtText, validUntilText,
side(BUY/SELL/BOTH/空), quantityText(委托数量原文，如“200股(每笔)...”或“1000.00元(...)”), quantityValue(能确定的数字), quantityMode(SHARES/AMOUNT/UNKNOWN),
basePrice(网格基准价或止盈止损基准价), risePct(网格每上涨百分比), fallPct(网格每下跌百分比), priceLower(网格价格下限), priceUpper(网格价格上限), tpPrice(止盈价), slPrice(止损价),
monitorPrice(反弹买入/回落卖出的监控价), pullbackPct(回落百分比), bouncePct(反弹百分比), priceModeText(委托价格方式原文), truncatedFields(数组)。
分类规则：“反弹买入”=DIP_BUY；“止损卖出”=STOP_LOSS；“止盈止损”=TP_SL；“网格买卖”=GRID。
数字去掉千分位和%，保留小数；无法看到或被省略号截断的数字必须为 null，绝对不要根据常见参数补全。只要触发条件或委托文本含省略号，就把受影响字段（如 conditionText/fallPct/priceLower/priceUpper/quantityText）加入 truncatedFields。
不要输出 Markdown。`;

function asNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).replace(/,/g, '').replace(/%/g, '').trim();
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function asString(value: unknown): string {
  return value === null || value === undefined ? '' : String(value).trim();
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(asString).filter(Boolean) : [];
}

function normalizeCode(value: unknown): string {
  const digits = asString(value).replace(/\D/g, '');
  if (!digits || digits.length > 6) return '';
  // 模型可能把前导 0 当数字丢掉；1–6 位允许左补 0，超过 6 位视为无效而非截断猜测
  return digits.padStart(6, '0');
}

/** 从原始文本再兜底提取一次，避免模型把关键数字放错字段 */
function extractNumber(patterns: RegExp[], text: string): number | null {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const n = asNumber(match[1]);
      if (n !== null) return n;
    }
  }
  return null;
}

function normalizeHolding(row: Record<string, unknown>, index: number): HoldingImageRow {
  const conditionText = '';
  void conditionText;
  return {
    rowNo: Number(asNumber(row.rowNo)) || index + 1,
    stockCode: normalizeCode(row.stockCode),
    stockName: asString(row.stockName),
    quantity: asNumber(row.quantity),
    availableQty: asNumber(row.availableQty),
    costPrice: asNumber(row.costPrice),
    latestPrice: asNumber(row.latestPrice),
    positionPercent: asNumber(row.positionPercent),
    pnlRatio: asNumber(row.pnlRatio),
    pnlAmount: asNumber(row.pnlAmount),
    truncatedFields: asStringArray(row.truncatedFields),
  };
}

export function normalizeConditionRow(row: Record<string, unknown>, index: number): ConditionImageRow {
  const conditionText = asString(row.conditionText);
  const orderText = asString(row.orderText);
  const typeText = asString(row.typeText);
  const statusText = asString(row.statusText);
  const joined = `${typeText} ${conditionText}`;
  let category = asString(row.category) as ConditionImageRow['category'];
  if (!['GRID', 'TP_SL', 'STOP_LOSS', 'DIP_BUY', 'PULLBACK_SELL', 'OTHER'].includes(category)) {
    if (/反弹买入/.test(joined)) category = 'DIP_BUY';
    else if (/网格/.test(joined)) category = 'GRID';
    else if (/止损卖出/.test(joined)) category = 'STOP_LOSS';
    else if (/止盈止损/.test(joined)) category = 'TP_SL';
    else if (/回落卖出/.test(joined)) category = 'PULLBACK_SELL';
    else category = 'OTHER';
  }

  const basePrice = asNumber(row.basePrice) ?? extractNumber([
    /以\s*([\d.]+)\s*元为基准价/,
    /基准价\s*([\d.]+)/,
  ], conditionText);
  const slPrice = asNumber(row.slPrice) ?? extractNumber([
    /止损报价\s*([\d.]+)/,
    /止损价(?:格)?\s*([\d.]+)/,
  ], conditionText);
  const tpPrice = asNumber(row.tpPrice) ?? extractNumber([
    /止盈价\s*([\d.]+)/,
  ], conditionText);
  const monitorPrice = asNumber(row.monitorPrice) ?? extractNumber([
    /低于\s*\(含\)\s*([\d.]+)/,
    /监控价(?:≥|<=|≤)?\s*([\d.]+)/,
  ], conditionText);
  const bouncePct = asNumber(row.bouncePct) ?? extractNumber([
    /反弹\s*([\d.]+)\s*%/,
  ], conditionText);
  const pullbackPct = asNumber(row.pullbackPct) ?? extractNumber([
    /回落(?:-)?([\d.]+)\s*%/,
  ], conditionText);
  const risePct = asNumber(row.risePct) ?? extractNumber([
    /每上涨\s*([\d.]+)\s*%/,
  ], conditionText);
  const fallPct = asNumber(row.fallPct) ?? extractNumber([
    /每下跌\s*([\d.]+)\s*%/,
    /每跌\s*([\d.]+)\s*%/,
  ], conditionText);
  const priceLower = asNumber(row.priceLower) ?? extractNumber([
    /(?:价格)?下限\s*([\d.]+)/,
  ], conditionText);
  const priceUpper = asNumber(row.priceUpper) ?? extractNumber([
    /(?:价格)?上限\s*([\d.]+)/,
  ], conditionText);

  const quantityText = asString(row.quantityText) || orderText;
  const isAmount = asString(row.quantityMode) === 'AMOUNT' || /元\s*\(/.test(quantityText) || /元[）)]/.test(quantityText);
  const quantityValue = asNumber(row.quantityValue) ?? extractNumber([
    /(?:卖出|买入)\s*([\d,]+(?:\.\d+)?)\s*(?:股|份|元)/,
  ], orderText);
  const side = asString(row.side) as ConditionImageRow['side'];
  const truncatedFields = asStringArray(row.truncatedFields);
  if (conditionText.includes('...') || conditionText.includes('…')) {
    if (!truncatedFields.includes('conditionText')) truncatedFields.push('conditionText');
    if (category === 'GRID' && fallPct === null && !truncatedFields.includes('fallPct')) {
      truncatedFields.push('fallPct');
    }
  }
  if (orderText.includes('...') || orderText.includes('…')) {
    if (!truncatedFields.includes('quantityText')) truncatedFields.push('quantityText');
  }

  const createdAtText = asString(row.createdAtText);
  const sourceOrderKey = [
    normalizeCode(row.stockCode),
    category,
    createdAtText,
    basePrice ?? monitorPrice ?? slPrice ?? '',
    quantityValue ?? '',
    statusText,
  ].join('|');

  return {
    rowNo: Number(asNumber(row.rowNo)) || index + 1,
    sourceOrderKey,
    statusText,
    typeText,
    category,
    stockCode: normalizeCode(row.stockCode),
    stockName: asString(row.stockName),
    conditionText,
    orderText,
    createdAtText,
    validUntilText: asString(row.validUntilText),
    side: ['BUY', 'SELL', 'BOTH'].includes(side) ? side : (/买入/.test(orderText) ? 'BUY' : /卖出/.test(orderText) ? 'SELL' : ''),
    quantityText,
    quantityValue,
    quantityMode: isAmount ? 'AMOUNT' : (quantityValue === null ? 'UNKNOWN' : 'SHARES'),
    basePrice,
    risePct,
    fallPct,
    priceLower,
    priceUpper,
    tpPrice,
    slPrice,
    monitorPrice,
    pullbackPct,
    bouncePct,
    priceModeText: asString(row.priceModeText),
    truncatedFields,
  };
}

function extractJson(content: string): any {
  const text = String(content || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('模型未返回有效 JSON，请重试或更换视觉模型');
  }
}

export class ReviewImageVisionService {
  /** 校验并读取一张图片；只在内存中转交视觉接口 */
  async recognize(
    files: File[],
    kind: ReviewImageKind,
    options: { modelId?: number; modelName?: string } = {},
  ): Promise<RecognizeReviewImageResult> {
    if (!files.length) throw new Error('请至少上传一张截图');
    if (files.length > 4) throw new Error('一次最多识别 4 张截图');

    let model: any;
    if (options.modelId) model = await aiModelService.getById(options.modelId);
    else model = await aiModelService.getDefaultEnabled();
    if (!model) throw new Error('未找到启用的 AI 模型，请先在 AI 设置中配置');
    if (!model.apiUrl || !model.apiKey) throw new Error('图片识别模型的 API 地址或密钥未配置');

    const allRows: any[] = [];
    const fileErrors: RecognizeReviewImageResult['fileErrors'] = [];
    const warnings: string[] = [];
    let successFiles = 0;

    for (const file of files) {
      let llmLog: ReturnType<typeof startLlmCall> | null = null;
      try {
        if (!ALLOWED_MIME.has(file.type)) throw new Error('仅支持 PNG / JPEG / WebP 图片');
        if (file.size <= 0) throw new Error('图片为空');
        if (file.size > MAX_IMAGE_BYTES) throw new Error('图片超过 10MB，请压缩或拆分后上传');
        const buffer = Buffer.from(await file.arrayBuffer());
        const isPng = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
        const isWebp = buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
        if (!isPng && !isJpeg && !isWebp) throw new Error('文件内容不是有效图片');
        const mime = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : 'image/webp';
        const base64 = buffer.toString('base64');
        const prompt = kind === 'holdings' ? HOLDING_PROMPT : CONDITION_PROMPT;
        llmLog = startLlmCall({
          scene: 'VISION',
          model: options.modelName?.trim() || model.model,
          apiUrl: model.apiUrl,
          request: { prompt, imageBytes: buffer.length, note: '[image omitted]' },
        });
        const response = await axios.post(
          model.apiUrl,
          {
            model: options.modelName?.trim() || model.model,
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } },
              ],
            }],
            temperature: 0,
            max_tokens: kind === 'conditions' ? 12000 : 8000,
          },
          {
            headers: {
              Authorization: `Bearer ${model.apiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 120000,
            maxBodyLength: Infinity,
          },
        );
        const content = response.data?.choices?.[0]?.message?.content;
        const parsed = extractJson(typeof content === 'string' ? content : JSON.stringify(content));
        const rows = Array.isArray(parsed.rows) ? parsed.rows : [];
        if (!rows.length) throw new Error('未识别到表格数据行，请确认图片完整且清晰');
        llmLog.success({ httpStatus: response.status, response: content });
        allRows.push(...rows);
        successFiles += 1;
      } catch (error: any) {
        llmLog?.failure(error);
        const status = error.response?.status;
        const detail = error.response?.data?.error?.message
          || error.response?.data?.message
          || error.message
          || '识别失败';
        logger.warn(`复盘截图识别失败: file=${file.name}, status=${status || '-'}, error=${detail}`);
        fileErrors.push({
          fileName: file.name || '未命名图片',
          message: status === 402 ? '视觉模型账户余额不足，请充值或更换模型' : detail,
        });
      }
    }

    if (!successFiles && fileErrors.length) {
      throw new Error(fileErrors.map((item) => `${item.fileName}：${item.message}`).join('；'));
    }

    const normalized = allRows.map((row, index) => (
      kind === 'holdings' ? normalizeHolding(row, index) : normalizeConditionRow(row, index)
    ));
    if (fileErrors.length) warnings.push(`${fileErrors.length} 张图片识别失败，其余图片结果已保留`);
    warnings.push('请逐行对照原图核对；含省略号/待补全的字段不得作为完整数据直接覆盖');

    return {
      kind,
      model: options.modelName?.trim() || model.model,
      holdings: kind === 'holdings' ? normalized as HoldingImageRow[] : [],
      conditionOrders: kind === 'conditions' ? normalized as ConditionImageRow[] : [],
      warnings,
      fileErrors,
    };
  }
}

export const reviewImageVisionService = new ReviewImageVisionService();
