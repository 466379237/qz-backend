import { DoTError } from '../utils/doTCommon.js';
import { normalizeDoTDraft } from '../types/doT.js';
import { DOT_BATCH_MAX_RECORDS, DOT_TARGET_MODE } from '../constants/doTParams.js';
import {
  extractStockHints,
  extractDoTAmounts,
  extractDoTPairs,
  extractDoTDeclaredCount,
  todayDateAtZero,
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
  /** 单笔草稿（多笔时为首笔；保留兼容，前端单笔卡片用它） */
  draft: DoTChatDraft | null;
  /** 多笔草稿：「28.55*700、28.21*1300」这类一句话多笔各自成条；单笔时长度为 1 */
  records: DoTChatDraft[];
  /** 文本声明的笔数（「做了3笔」）；未声明为 null，仅供前端展示与反问 */
  declaredCount: number | null;
  /** 单次批量上限（超过要明确提示，由前端禁用确认 / 接口拒绝） */
  limit: number;
  /** 第一个缺失项（stock > direction > 笔数不符 > qty > price，一次只问一个）；完整时为 null */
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
    // 上一轮的多笔草稿：追问只补方向/日期等公共字段时逐笔保留，否则会塌缩成首笔
    const prevRecords = Array.isArray((body as any)?.records)
      ? ((body as any).records as unknown[])
          .map((item) => normalizeDoTDraft(item))
          .filter((item) => Boolean(item.stockCode || item.openPrice || item.openQty))
      : [];

    const hints = extractStockHints(text);
    const amounts = extractDoTAmounts(text);
    const pairs = extractDoTPairs(text);
    const declaredCount = extractDoTDeclaredCount(text);

    // 意图门：明确做T 词，或正在补全上一轮的草稿
    if (!hints.hasDoTIntent && !hasPrevPartial) {
      return {
        matched: false,
        draft: null,
        records: [],
        declaredCount: null,
        limit: DOT_BATCH_MAX_RECORDS,
        missing: null,
        candidates: [],
      };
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
    const baseFields = {
      direction: hints.direction ?? prev.direction,
      stockCode,
      stockName: stockName || prev.stockName || '',
      // 首腿只登记日期：聊天里即使提到时刻也不采用，默认当天，时间部分固定零点
      openTime: prev.openTime || todayDateAtZero(),
      targetMode: DOT_TARGET_MODE.RATE,
      targetRate: prev.targetRate ?? DOT_CHAT_DEFAULT_TARGET_RATE,
      availableCash: prev.availableCash,
    };
    // 每一组「价格*数量」各自成条；没有新配对时，若上一轮已是多笔（如只回答了方向），
    // 按上一轮逐笔保留价格/数量，避免「补一句方向」把 3 笔塌缩成 1 笔
    const records: DoTChatDraft[] = pairs.length
      ? pairs.map((pair) => ({ ...baseFields, openPrice: pair.price, openQty: pair.qty }))
      : prevRecords.length > 1
        ? prevRecords.map((item) => ({
            ...baseFields,
            openPrice: item.openPrice ?? prev.openPrice,
            openQty: item.openQty ?? prev.openQty,
          }))
        : [{ ...baseFields, openPrice: amounts.price ?? prev.openPrice, openQty: amounts.qty ?? prev.openQty }];
    const draft = records[0];

    // 缺什么只问第一个：stock（含歧义反问）> direction > 笔数不符 > qty > price
    let missing = stockAmbiguous
      ? { field: 'stock' as const, question: missingOf({ ...draft, stockCode: '' }, candidates)!.question }
      : missingOf(draft, candidates);
    if (missing && missing.field !== 'stock' && missing.field !== 'direction'
      && declaredCount !== null && declaredCount !== records.length) {
      missing = {
        field: 'price',
        question: `你提到做了 ${declaredCount} 笔，目前只解析到 ${pairs.length} 笔；请把每一笔都按「价格*数量」写，如 28.55*700、28.21*1300`,
      };
    }

    return {
      matched: true,
      draft,
      records,
      declaredCount,
      limit: DOT_BATCH_MAX_RECORDS,
      missing,
      candidates,
    };
  }

  /**
   * 方案预览：强制走 doTRecordService.previewRecord（validateDoTDraft + prepareRecord 内核），
   * 只算不落库；登记日期缺省补当天零时（只校验是否交易日，不再校验具体时刻）。
   */
  async previewDraft(userId: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    // 批量形态：records 数组逐笔走同一算价内核；单笔形态保持原返回结构不变
    if (Array.isArray(payload.records)) {
      // 与单笔一致：缺登记日期的笔补当天零时（前端随后回写，保证确认落库与预览逐位一致）
      const records = payload.records.map((item) => {
        const normalized = normalizeDoTDraft(item);
        return { ...normalized, openTime: normalized.openTime || todayDateAtZero() };
      });
      return doTRecordService.previewRecords(userId, records);
    }
    const normalized = normalizeDoTDraft(body);
    const openTime = normalized.openTime || todayDateAtZero();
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
