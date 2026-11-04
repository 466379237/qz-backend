import { DoTError } from '../utils/doTCommon.js';
import { normalizeDoTDraft } from '../types/doT.js';
import { DOT_TARGET_MODE } from '../constants/doTParams.js';
import {
  extractStockHints,
  extractDoTAmounts,
  todayTimeAt,
  nowLocalDateTime,
} from '../utils/stockTextExtract.js';
import { stockCandidatesService } from './stockCandidates.service.js';
import { stockLookupService } from '../modules/data-fetch/providers/stockLookup.provider.js';
import { doTRecordService } from './doTRecord.service.js';
import type { StockCandidate } from './stockCandidates.service.js';

/**
 * 做T 聊天登记解析服务（P1）
 *
 * 定位：把「闻泰做T卖了300股 12.26元」这类一句话指令解析成做T 草稿。
 * 原则（与 chat-panel-redesign.md 一致）：
 *   - 规则解析确定性优先，AI 只在卡片确认后组织语言，不参与解析；
 *   - 标的解析顺序：文本 6 位代码 → 持仓/自选/监听名单名称（全名+前两字）→ stockLookupService → 无；
 *   - 多只命中时不注入任何数据、返回 candidates 反问；解析不到也反问；
 *   - 落库不在这里：前端确认后走 POST /do-t/records（同一接口同一算价）。
 */

/** 默认目标档位：标准 0.5%（与表单一致按小数传，表单 UI 的 0.5% 即 0.005；卡片可改，改动属 P2） */
const DOT_CHAT_DEFAULT_TARGET_RATE = 0.005;

/** 解析产出的草稿（字段与 doT 表单草稿对齐，缺失项为 null） */
export interface DoTChatDraft {
  direction: string | null;
  stockCode: string;
  stockName: string;
  openPrice: number | null;
  openQty: number | null;
  /** 'YYYY-MM-DD HH:mm:ss'；缺省由 preview/confirm 补当前时间 */
  openTime: string | null;
  targetMode: string;
  targetRate: number | null;
  availableCash: number | null;
}

/** 解析结果 */
export interface DoTChatParseResult {
  /** 是否命中做T 意图（false 时前端走闲聊 SSE） */
  matched: boolean;
  /** 当前累计草稿（含历史追问合并的结果；matched=false 时为 null） */
  draft: DoTChatDraft | null;
  /** 第一个缺失项（stock > direction > qty > price，一次只问一个）；完整时为 null */
  missing: { field: 'stock' | 'direction' | 'qty' | 'price'; question: string } | null;
  /** 标的歧义候选（多只命中时非空，前端渲染成可选 chip） */
  candidates: StockCandidate[];
}

/** 追问文案（一次只问一个，最多 3 轮由前端控制） */
function missingOf(draft: DoTChatDraft, candidates: StockCandidate[]): DoTChatParseResult['missing'] {
  if (!draft.stockCode) {
    if (candidates.length) {
      const names = candidates.map((c) => `${c.name}(${c.code})`).join('、');
      return { field: 'stock', question: `你提到的股票有多个匹配（${names}），请回复是哪一只` };
    }
    return { field: 'stock', question: '没有识别到股票，请告诉我股票名称或代码' };
  }
  if (!draft.direction) {
    return { field: 'direction', question: '是先卖后买（反T）还是先买后卖（正T）？' };
  }
  if (!draft.openQty) {
    return { field: 'qty', question: `请补充${draft.direction === 'SELL_FIRST' ? '卖出' : '买入'}数量（股）` };
  }
  if (!draft.openPrice) {
    return { field: 'price', question: `请补充${draft.direction === 'SELL_FIRST' ? '卖出' : '买入'}价格（元）` };
  }
  return null;
}

/** 按代码补名称（尽力而为：外部解析；失败不阻断流程，落库时以持仓名为准） */
async function resolveNameByCode(stockCode: string): Promise<string> {
  try {
    return (await stockLookupService.resolveNameByCode(stockCode)) || '';
  } catch {
    return '';
  }
}

export class DoTChatService {
  /**
   * 解析一条消息（+ 可选的上次草稿合并）
   * 未命中做T 意图且无进行中的草稿时返回 matched:false，不做任何名单查询。
   */
  async parseDraft(userId: number, body: { text?: unknown; draft?: unknown }): Promise<DoTChatParseResult> {
    const text = String((body as any)?.text ?? '').trim();
    // 空文本 + 带草稿 = 用户在卡片上补选/补充（如点选歧义候选），允许继续追问链
    if (!text && !(body as any)?.draft) throw new DoTError(1001, '请输入要解析的内容');
    if (text.length > 2000) throw new DoTError(1001, '内容太长了，请分开发送');

    // 上一轮草稿（追问回答的合并基准；normalize 会把非法值清掉）
    const prev = normalizeDoTDraft((body as any)?.draft);
    const hasPrevPartial = Boolean(prev.stockCode || prev.direction || prev.openPrice || prev.openQty);

    const hints = extractStockHints(text);
    const amounts = extractDoTAmounts(text);

    // 意图门：明确做T 词，或正在补全上一轮的草稿
    if (!hints.hasDoTIntent && !hasPrevPartial) {
      return { matched: false, draft: null, missing: null, candidates: [] };
    }

    // ---- 标的解析（文本优先，文本无线索才沿用上一轮草稿）----
    let stockCode = '';
    let stockName = '';
    let candidates: StockCandidate[] = [];
    let stockAmbiguous = false;

    if (hints.codes.length === 1) {
      stockCode = hints.codes[0];
      stockName = prev.stockCode === stockCode ? prev.stockName : await resolveNameByCode(stockCode);
    } else if (hints.codes.length > 1) {
      // 一条消息出现多个代码：不猜，全部列出让用户选
      stockAmbiguous = true;
      candidates = await this.namesForCodes(hints.codes.slice(0, 3));
    } else if (hints.nameChunks.length) {
      const local = await stockCandidatesService.listForUser(userId);
      const matchedLocal = stockCandidatesService.matchByName(local, hints.nameChunks);
      if (matchedLocal.length === 1) {
        ({ code: stockCode, name: stockName } = matchedLocal[0]);
      } else if (matchedLocal.length > 1) {
        stockAmbiguous = true;
        candidates = matchedLocal.slice(0, 5);
      } else {
        // 名单没有 → 外部搜索（最多看前 2 个名称块，避免多次外呼）
        for (const chunk of hints.nameChunks.slice(0, 2)) {
          const items = await stockCandidatesService.searchByName(chunk);
          if (items.length === 1) {
            ({ code: stockCode, name: stockName } = items[0]);
            break;
          }
          if (items.length > 1) {
            stockAmbiguous = true;
            candidates = items.slice(0, 5);
            break;
          }
        }
      }
    }
    if (!stockCode && !stockAmbiguous && prev.stockCode) {
      stockCode = prev.stockCode;
      stockName = prev.stockName;
    }

    // ---- 意图字段（文本新值 > 上一轮草稿）----
    const draft: DoTChatDraft = {
      direction: hints.direction ?? prev.direction,
      stockCode,
      stockName: stockName || prev.stockName || '',
      openPrice: amounts.price ?? prev.openPrice,
      openQty: amounts.qty ?? prev.openQty,
      openTime: amounts.timeText ? todayTimeAt(amounts.timeText) : prev.openTime,
      targetMode: DOT_TARGET_MODE.RATE,
      targetRate: prev.targetRate ?? DOT_CHAT_DEFAULT_TARGET_RATE,
      availableCash: prev.availableCash,
    };

    // 缺什么只问第一个：stock（含歧义反问）> direction > qty > price
    const missing = stockAmbiguous
      ? { field: 'stock' as const, question: missingOf({ ...draft, stockCode: '' }, candidates)!.question }
      : missingOf(draft, candidates);

    return { matched: true, draft, missing, candidates };
  }

  /**
   * 方案预览：强制走 doTRecordService.previewRecord（validateDoTDraft + prepareRecord 内核），
   * 只算不落库；成交时间缺省补当前时间（非交易时段会被内核拒绝并给中文原因）。
   */
  async previewDraft(userId: number, body: unknown) {
    const normalized = normalizeDoTDraft(body);
    const openTime = normalized.openTime || nowLocalDateTime();
    return doTRecordService.previewRecord(userId, { ...normalized, openTime });
  }

  /** 多代码候选：尽力补名称，失败用代码占位 */
  private async namesForCodes(codes: string[]): Promise<StockCandidate[]> {
    const items: StockCandidate[] = [];
    for (const code of codes) {
      const name = await resolveNameByCode(code);
      items.push({ code, name: name || `代码 ${code}` });
    }
    return items;
  }
}

export const doTChatService = new DoTChatService();
