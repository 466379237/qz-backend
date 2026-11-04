/**
 * 从自然语言文本中提取股票线索（确定性规则，供闲聊上下文与做T聊天解析共用）
 *
 * 为什么做成独立工具：闲聊上下文注入与 /do-t/chat/parse 都需要「用户这次到底在说哪只股票」，
 * 两处口径必须一致（文本识别 > 会话绑定标的）；提取只负责找线索，不负责网络解析，
 * 名称→代码的解析由调用方走 stockLookupService。
 */

/** 6 位股票代码（前后不能是数字，避免把 20261103、12.26 之类的数字串误切） */
const CODE_PATTERN = /(?<!\d)(\d{6})(?!\d)/g;

/** 做T 意图词（含常见变体：做T / 做个T / 做t / 反T / 正T / T+0） */
const DOT_INTENT_PATTERN = /做\s*[个这]?\s*[Tt](?![A-Za-z0-9])|[Tt]\s*\+\s*0|反\s*[Tt]|正\s*[Tt]/;

/**
 * 方向关键词（长词在前，保证「卖出」不会被拆成「卖」）
 * 包含裸动词：用户常写「都是卖」「全是买」「都卖」「就卖」，不加裸动词会整句判不出方向。
 */
const SELL_WORDS = ['先卖', '卖出', '卖了', '卖掉', '抛了', '高抛', '出了', '出掉', '卖', '抛'];
const BUY_WORDS = ['先买', '买入', '买了', '接了', '低吸', '吸了', '加仓', '买', '接'];

/** 紧贴在方向词前时否定方向的字/词（不卖、没买、回买价、反手卖） */
const NEGATION_CHARS = new Set(['不', '没', '未', '别', '勿', '非', '回', '反']);
const NEGATION_WORDS = /(没有|不要|不能|不想|不再|未曾|并未)$/;

/** 该位置的方向词是否被否定/属于回买回卖等非方向表述 */
function isNegatedDirection(text: string, index: number): boolean {
  const prevChar = index > 0 ? text[index - 1] : '';
  if (prevChar && NEGATION_CHARS.has(prevChar)) return true;
  return NEGATION_WORDS.test(text.slice(Math.max(0, index - 2), index));
}

/** 某类方向词在句中最早的有效出现位置（无则 Infinity） */
function firstDirectionIndex(text: string, words: string[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const word of words) {
    let from = 0;
    while (from <= text.length) {
      const index = text.indexOf(word, from);
      if (index < 0) break;
      if (!isNegatedDirection(text, index)) {
        if (index < best) best = index;
        break;
      }
      from = index + 1;
    }
  }
  return best;
}

/**
 * 判定做T 方向：取句中「最先出现」的方向词，谁先出现谁决定方向
 * 不用「卖出类优先」的固定优先级，否则「先买后卖」会被误判成反T；
 * 也不要求方向词带「了/出」等收尾，句末只剩「卖」也能正常识别。
 */
function detectDirection(text: string): 'SELL_FIRST' | 'BUY_FIRST' | null {
  const sellIndex = firstDirectionIndex(text, SELL_WORDS);
  const buyIndex = firstDirectionIndex(text, BUY_WORDS);
  if (sellIndex === Number.POSITIVE_INFINITY && buyIndex === Number.POSITIVE_INFINITY) return null;
  return sellIndex <= buyIndex ? 'SELL_FIRST' : 'BUY_FIRST';
}

/** 剥离模式：从文本中剔除非名称内容，剩下的中文块就是股票名候选 */
const STRIP_PATTERNS: RegExp[] = [
  /做\s*[个这]?\s*[Tt](?![A-Za-z0-9])/g, // 做T / 做个T
  /[Tt]\s*\+\s*0/g, // T+0
  /[反正]\s*[Tt]/g, // 反T / 正T
  /(卖了|卖出|卖掉|抛了|高抛|出了|出掉|先卖|买入了|买入|买了|接了|低吸|吸了|先买|加仓|做t|登记|记录|一笔|一次|回买|回卖|卖|买)/g,
  /\d+(\.\d+)?\s*(元|块|股|手)/g, // 12.26元 / 300股 / 3手
  /\d+(\.\d+)?/g, // 剩余裸数字（价格漏写单位）
  /\d{1,2}\s*[:：点]\s*\d{0,2}/g, // 10:05 / 10点05
  /(今天|昨天|上午|下午|开盘|收盘|现在|刚才|刚刚|日内|当日)/g,
];

/** 提取结果 */
export interface StockTextHints {
  /** 文本中出现的 6 位代码（可能多个，取第一个有效位） */
  codes: string[];
  /** 剥离指令词/数字后剩余的中文块（股票名候选，长度 2~8） */
  nameChunks: string[];
  /** 是否命中做T 意图词 */
  hasDoTIntent: boolean;
  /** 命中的做T 方向（无方向词为 null） */
  direction: 'SELL_FIRST' | 'BUY_FIRST' | null;
}

/** 判断文本里是否包含连续中文块 */
function extractNameChunks(text: string): string[] {
  let rest = text;
  for (const re of STRIP_PATTERNS) rest = rest.replace(re, ' ');
  // 按非中文切分，保留 2~8 个字的候选块（A 股名称长度范围）
  return (rest.match(/[\u4e00-\u9fa5]{2,8}/g) || [])
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .slice(0, 5);
}

/**
 * 提取股票线索（纯函数，无网络请求）
 * @param text 用户输入文本
 */
export function extractStockHints(text: string): StockTextHints {
  const raw = String(text || '');
  const codes: string[] = [];
  for (const m of raw.matchAll(CODE_PATTERN)) {
    if (m[1] && !codes.includes(m[1])) codes.push(m[1]);
    if (codes.length >= 3) break;
  }
  return {
    codes,
    nameChunks: extractNameChunks(raw),
    hasDoTIntent: DOT_INTENT_PATTERN.test(raw),
    direction: detectDirection(raw),
  };
}

/** 提取价格/数量线索（做T 解析用） */
export interface DoTAmountHints {
  /** 卖出/买入价格（元） */
  price: number | null;
  /** 数量（股；「手」按 100 折算） */
  qty: number | null;
  /** 文本中的 HH:mm 时间（今天口径），无则 null */
  timeText: string | null;
}

/** 从文本提取价格、数量、时间 */
export function extractDoTAmounts(text: string): DoTAmountHints {
  const raw = String(text || '');
  let price: number | null = null;
  const priceRe = /(\d{1,6}(?:\.\d{1,3})?)\s*(?:元|块)/;
  const priceMatch = raw.match(priceRe);
  if (priceMatch) price = Number(priceMatch[1]);

  let qty: number | null = null;
  const qtyShouRe = /(\d{1,5})\s*手/;
  const qtyGuRe = /(\d{1,6})\s*股/;
  const shou = raw.match(qtyShouRe);
  const gu = raw.match(qtyGuRe);
  if (shou) qty = Number(shou[1]) * 100;
  else if (gu) qty = Number(gu[1]);

  let timeText: string | null = null;
  const timeRe = /(\d{1,2})\s*[:：]\s*(\d{2})/;
  const timeMatch = raw.match(timeRe);
  if (timeMatch) {
    const h = Number(timeMatch[1]);
    const m = Number(timeMatch[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      timeText = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
  }
  return { price, qty, timeText };
}

/* ==================== 多笔「价格/数量」配对（聊天批量登记） ==================== */

/** 做T 单笔价格/数量线索 */
export interface DoTPairHint {
  /** 价格（元） */
  price: number;
  /** 数量（股；「手」已按 100 折算） */
  qty: number;
}

/**
 * 把全角数字/符号与中文标点归一成 ASCII，便于统一配对
 * 只影响数字与符号，汉字与股票名不受影响（全角汉字本就不在 FF01-FF5E 区间）
 */
function normalizePairText(text: string): string {
  return text
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/[×✕✖]/g, '*')
    .replace(/、/g, ',');
}

/** 价格×数量配对模式（按优先级声明；重叠命中只保留最先且最长的一段） */
const PAIR_PATTERNS: { re: RegExp; pick: (m: RegExpExecArray) => DoTPairHint }[] = [
  // 700股@28.55 / 700 股 @ 28.55
  {
    re: /(\d{1,6})\s*(股|手)\s*@\s*(\d{1,6}(?:\.\d{1,3})?)/g,
    pick: (m) => ({ qty: Number(m[1]) * (m[2] === '手' ? 100 : 1), price: Number(m[3]) }),
  },
  // 28.55元700股 / 28.55 元 700 股
  {
    re: /(\d{1,6}(?:\.\d{1,3})?)\s*(?:元|块)\s*(\d{1,6})\s*(股|手)?/g,
    pick: (m) => ({ price: Number(m[1]), qty: Number(m[2]) * (m[3] === '手' ? 100 : 1) }),
  },
  // 28.55*700 / 28.55×700 / 28.55x700（「价格*股数」这类说明文字不会被命中）
  {
    re: /(\d{1,6}(?:\.\d{1,3})?)\s*[*xX]\s*(\d{1,6})\s*(股|手)?/g,
    pick: (m) => ({ price: Number(m[1]), qty: Number(m[2]) * (m[3] === '手' ? 100 : 1) }),
  },
];

/**
 * 提取文本中的多笔「价格/数量」组合（按出现顺序）
 * 找不到任何配对返回空数组，由调用方回退到单笔 extractDoTAmounts。
 */
export function extractDoTPairs(text: string): DoTPairHint[] {
  const normalized = normalizePairText(String(text || ''));
  const candidates: Array<DoTPairHint & { start: number; end: number }> = [];
  for (const pattern of PAIR_PATTERNS) {
    for (const match of normalized.matchAll(pattern.re)) {
      const picked = pattern.pick(match);
      if (!Number.isFinite(picked.price) || picked.price <= 0) continue;
      if (!Number.isFinite(picked.qty) || picked.qty <= 0) continue;
      const start = match.index ?? 0;
      candidates.push({ ...picked, start, end: start + match[0].length });
    }
  }
  // 同一段被多个模式命中时只取一条，避免把「28.55元700股」算成两笔
  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const pairs: DoTPairHint[] = [];
  let lastEnd = -1;
  for (const item of candidates) {
    if (item.start < lastEnd) continue;
    lastEnd = item.end;
    pairs.push({ price: item.price, qty: item.qty });
  }
  return pairs;
}

/** 中文数字（仅用于「三笔」这类小数量说法） */
const CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

/**
 * 提取用户声明的笔数（「做了3笔」「三笔」）
 * 同一句里出现多个数字时取最大值（原文常见「做了3笔…记录3笔」，两者一致）。
 */
export function extractDoTDeclaredCount(text: string): number | null {
  const normalized = normalizePairText(String(text || ''));
  let count: number | null = null;
  for (const match of normalized.matchAll(/(\d{1,2})\s*笔/g)) {
    const n = Number(match[1]);
    if (n > 0) count = count === null ? n : Math.max(count, n);
  }
  for (const match of normalized.matchAll(/([一二三四五六七八九十])\s*笔/g)) {
    const n = CN_DIGITS[match[1]];
    if (n) count = count === null ? n : Math.max(count, n);
  }
  return count;
}

/** 今天日期 → 'YYYY-MM-DD 00:00:00'（首腿只登记日期，本地时区） */
export function todayDateAtZero(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `${day} 00:00:00`;
}

/** 当前时间 → 'YYYY-MM-DD HH:mm:ss'（本地时区） */
export function nowLocalDateTime(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}
