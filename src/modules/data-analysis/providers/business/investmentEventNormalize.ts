import { stockPriceService } from '../../../data-fetch/providers/stockPrice.provider.js';

/**
 * 投资关注事件 AI 评估的纯逻辑（提示词组装 / 结果解析归一化 / 行情补齐 / 摘要）
 *
 * 为什么抽出来：legacy 路径（investmentEvent.service.runAiEval）与工作流节点
 * （ai-workflow/handlers/investmentEvent.handlers.ts）必须共用同一份实现，
 * 否则「新旧路径逐字段一致」无法成立。本模块不含任何 DB 写操作。
 */

/** AI 结构化输出 */
export interface InvestmentEventAiParsed {
  summary: string;
  suggest: string;
  themes: Array<{ name: string; reason?: string }>;
  affectedStocks: Array<{
    code: string;
    name: string;
    impact?: string;
    reason?: string;
    price?: number | null;
    changePct?: number | null;
    dataDate?: string | null;
  }>;
  affectedSectors: Array<{ name: string; reason?: string }>;
}

/** aiModeService.run 的返回子集（legacy 与工作流两条路径都按这个形状喂入） */
export interface InvestmentEventAiRunResult {
  parseResult?: unknown;
  responseLog?: string;
}

/** 构造 AI 用户输入（legacy 与工作流节点共用） */
export function buildInvestmentEventPrompt(event: {
  title: string;
  content?: string | null;
  occurredAt: Date | string;
  level: string;
  status: string;
}): string {
  const occurred = event.occurredAt instanceof Date
    ? event.occurredAt.toISOString()
    : String(event.occurredAt);
  return [
    '【关注事件影响分析】',
    `事件标题：${event.title}`,
    `发生时间：${occurred}`,
    `等级：${event.level}`,
    `当前状态：${event.status}`,
    event.content ? `事件详情：\n${event.content}` : '事件详情：（无补充）',
    '',
    '请分析：',
    '1. 该事件可能影响的 A 股板块/主题（提前预判投资主题）；',
    '2. 可能受影响的个股（代码、名称、影响方向与理由）；',
    '3. 给出综合建议（关注/观望/忽略等）与一两句摘要。',
    '请在回复末尾输出约定 JSON 结构（summary、suggest、themes、affectedStocks、affectedSectors）。',
    '行情字段未知时填 null，禁止编造 price/changePct/dataDate。',
  ].join('\n');
}

/** 从任意文本里提取 6 位 A 股代码 */
export function normalizeInvestmentEventStockCode(code: string): string {
  const m = String(code || '').match(/(?<!\d)(\d{6})(?!\d)/);
  return m?.[1] || '';
}

/** 解析 AI 结果并补充权威行情（行情接口失败时保留模型值/null，不阻断） */
export async function parseAndEnrichInvestmentEventResult(
  result: InvestmentEventAiRunResult,
): Promise<InvestmentEventAiParsed> {
  const raw = extractJsonObject(result.parseResult, result.responseLog);
  const parsed: InvestmentEventAiParsed = {
    summary: pickString(raw, ['summary', 'assessment', '分析', '结论']),
    suggest: pickString(raw, ['suggest', 'advice', '建议']),
    themes: normalizeThemes(raw),
    affectedStocks: normalizeStocks(raw),
    affectedSectors: normalizeSectors(raw),
  };

  if (!parsed.summary && !parsed.suggest) {
    const text = String(result.responseLog || '').trim();
    if (text) parsed.summary = text.slice(0, 500);
  }

  for (let i = 0; i < parsed.affectedStocks.length; i++) {
    const stock = parsed.affectedStocks[i];
    const code = normalizeInvestmentEventStockCode(stock.code);
    if (!code) continue;
    stock.code = code;
    try {
      const quote = await stockPriceService.getRealtimeQuote(code);
      stock.price = quote.price;
      stock.changePct = quote.changePct;
      stock.dataDate = quote.dataDate || null;
      if (quote.name) stock.name = quote.name;
    } catch {
      stock.price = stock.price ?? null;
      stock.changePct = stock.changePct ?? null;
      stock.dataDate = stock.dataDate ?? null;
    }
    parsed.affectedStocks[i] = stock;
  }

  return parsed;
}

/** 事件列表页展示用的摘要（summary 优先，其次 suggest，最后回落原始响应） */
export function buildInvestmentEventAiSuggest(
  parsed: InvestmentEventAiParsed,
  result: InvestmentEventAiRunResult,
): string | null {
  const text = parsed.summary || parsed.suggest;
  if (text) return text.slice(0, 500);
  const fallback = String(result.responseLog || '').trim();
  return fallback ? fallback.slice(0, 500) : null;
}

function extractJsonObject(parseResult: unknown, responseLog?: string): Record<string, any> {
  if (parseResult && typeof parseResult === 'object' && !Array.isArray(parseResult)) {
    return parseResult as Record<string, any>;
  }
  const text = String(responseLog || '').trim();
  if (!text) return {};
  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch { /* continue */ }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    try {
      const block = JSON.parse(fence[1].trim());
      if (block && typeof block === 'object' && !Array.isArray(block)) return block;
    } catch { /* continue */ }
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      const sliced = JSON.parse(text.slice(first, last + 1));
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) return sliced;
    } catch { /* continue */ }
  }
  return {};
}

function pickString(raw: Record<string, any>, keys: string[]): string {
  for (const key of keys) {
    const v = raw[key];
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return '';
}

function normalizeThemes(raw: Record<string, any>) {
  const arr = raw.themes || raw.topics || raw.主题;
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (typeof item === 'string') return { name: item.trim(), reason: '' };
      if (!item || typeof item !== 'object') return null;
      const name = String(item.name || item.theme || item.主题 || '').trim();
      if (!name) return null;
      return {
        name,
        reason: String(item.reason || item.理由 || '').trim() || undefined,
      };
    })
    .filter(Boolean) as Array<{ name: string; reason?: string }>;
}

function normalizeStocks(raw: Record<string, any>) {
  const arr = raw.affectedStocks || raw.stocks || raw.受影响股票;
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const code = normalizeInvestmentEventStockCode(String(item.code || item.stockCode || ''));
      const name = String(item.name || item.stockName || '').trim();
      if (!code && !name) return null;
      return {
        code: code || '',
        name,
        impact: String(item.impact || item.direction || item.影响 || '').trim() || undefined,
        reason: String(item.reason || item.理由 || '').trim() || undefined,
        price: item.price ?? null,
        changePct: item.changePct ?? null,
        dataDate: item.dataDate ? String(item.dataDate) : null,
      };
    })
    .filter(Boolean) as InvestmentEventAiParsed['affectedStocks'];
}

function normalizeSectors(raw: Record<string, any>) {
  const arr = raw.affectedSectors || raw.sectors || raw.板块;
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (typeof item === 'string') return { name: item.trim(), reason: '' };
      if (!item || typeof item !== 'object') return null;
      const name = String(item.name || item.sectorName || item.板块 || '').trim();
      if (!name) return null;
      return {
        name,
        reason: String(item.reason || item.理由 || '').trim() || undefined,
      };
    })
    .filter(Boolean) as Array<{ name: string; reason?: string }>;
}
