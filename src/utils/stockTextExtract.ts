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

/** 方向词 → 做T 方向（先匹配先赢：卖出类优先于买入类，避免「卖了又买回」误判） */
const DIRECTION_PATTERNS: { direction: 'SELL_FIRST' | 'BUY_FIRST'; re: RegExp }[] = [
  { direction: 'SELL_FIRST', re: /(卖了|卖出|卖掉|抛了|高抛|出了|出掉|先卖)/ },
  { direction: 'BUY_FIRST', re: /(买入了|买入|买了|接了|低吸|吸了|先买|加仓)/ },
];

/** 剥离模式：从文本中剔除非名称内容，剩下的中文块就是股票名候选 */
const STRIP_PATTERNS: RegExp[] = [
  /做\s*[个这]?\s*[Tt](?![A-Za-z0-9])/g, // 做T / 做个T
  /[Tt]\s*\+\s*0/g, // T+0
  /[反正]\s*[Tt]/g, // 反T / 正T
  /(卖了|卖出|卖掉|抛了|高抛|出了|出掉|先卖|买入了|买入|买了|接了|低吸|吸了|先买|加仓|做t|登记|记录|一笔|一次|回买|回卖)/g,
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
  let direction: StockTextHints['direction'] = null;
  for (const item of DIRECTION_PATTERNS) {
    if (item.re.test(raw)) {
      direction = item.direction;
      break;
    }
  }
  return {
    codes,
    nameChunks: extractNameChunks(raw),
    hasDoTIntent: DOT_INTENT_PATTERN.test(raw),
    direction,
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

/** 用今天的日期补全 HH:mm → 'YYYY-MM-DD HH:mm:ss'（本地时区） */
export function todayTimeAt(hhmm: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `${day} ${hhmm}:00`;
}

/** 当前时间 → 'YYYY-MM-DD HH:mm:ss'（本地时区） */
export function nowLocalDateTime(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}
