import type { NodeContext, NodeExecutionResult, NodeHandler } from '../types.js';

/**
 * 聊天「创建关注事件」解析节点（event.chat.parse）
 *
 * 定位：把「帮我关注 明年7月有大规模解禁」「6月中就提醒」这类一句话解析成关注事件草稿。
 * 原则与做T/渠道商管理一致：
 *   - 规则解析确定性优先，不调用大模型（预检 0 次 LLM，避免再次被配额保守上界误拦）；
 *   - 只产出草稿，不写库；写入由 approval 之后的写节点完成；
 *   - 识别到意图就直接产出 ready 草稿（字段可为空），确认卡片上由用户补全，不再“请重新输入”；
 *   - 追问补充（如只补「6月中就提醒」）沿用上一轮 draft，不覆盖标题与发生时间。
 *
 * 输出 status 供 branch 判断：
 *   ready       → 走确认卡片 → 写节点
 *   not_matched → 不是创建关注事件意图，直接展示 reply
 */

const FOLLOW_WORDS = ['创建', '新增', '添加', '记录', '设置', '关注', '盯', '跟踪', '提醒'];
const EVENT_WORDS = ['关注事件', '事件'];
/** 事件主题词：没有“事件”二字也能说明是关注事件（「关注 明年7月解禁」） */
const EVENT_TOPIC_WORDS = [
  '解禁', '重组', '减持', '增持', '定增', '业绩', '预告', '年报', '季报', '中报', '分红',
  '股东大会', '并购', '收购', '回购', '退市', '立案', '问询', '停牌', '复牌', '上市',
  '发行', '发布会', '政策', '补贴', '招标', '中标', '专利', '获批', '集采', '关税',
];
const QUESTION_PATTERN = /(可以|能不能|能否|怎么|如何|支持|有没有)/;
const HIGH_LEVEL_PATTERN = /(重大|大规模|紧急|严重|巨量|黑天鹅)/;
/** 补一句「提醒」时的识别词：命中后只更新提醒时间，不动标题/发生时间 */
const REMINDER_PATTERN = /(提前|就提醒|提醒我|提醒)/;

/** 事件等级中文展示（与页面选项一致） */
const LEVEL_LABEL: Record<string, string> = {
  HIGH: '高',
  MEDIUM: '中',
  LOW: '低',
};

interface EventDraft {
  title: string;
  content?: string;
  occurredAt: string;
  level: string;
  status: string;
  stockCodes: string[];
  followExpireAt?: string;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function hasAny(text: string, words: string[]): boolean {
  return words.some((word) => text.includes(word));
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 统一补 00:00:00；日期本身由纯字符串拼接，避免时区换算 */
function toDateTime(year: number, month: number, day: number): string | null {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${year}-${pad2(month)}-${pad2(day)} 00:00:00`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

function parseDateValue(value?: string | null): Date | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * 解析发生时间（只认明确日期，不做「默认当天」）：
 *   - 2027-07 / 2027-07-01 / 2027年7月 / 2027年7月1日
 *   - 明年7月 / 后年7月 / 今年7月 / 明年7月1日
 *   - 7月1日 / 7月（按当年；若月份已过则按明年，贴合「未来事件」语义）
 */
export function parseEventOccurredAt(text: string, now: Date = new Date()): string | null {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;

  // 2027-07-01 / 2027/7/1 / 2027年7月1日
  const absolute = /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?/.exec(raw);
  if (absolute) return toDateTime(Number(absolute[1]), Number(absolute[2]), Number(absolute[3]));

  // 2027-07 / 2027年7月
  const absoluteMonth = /(\d{4})\s*[-/年]\s*(\d{1,2})\s*月?/.exec(raw);
  if (absoluteMonth) return toDateTime(Number(absoluteMonth[1]), Number(absoluteMonth[2]), 1);

  // 明年7月 / 后年7月1日 / 今年7月
  const relative = /(明年|后年|今年)\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日?)?/.exec(raw);
  if (relative) {
    const offset = relative[1] === '明年' ? 1 : relative[1] === '后年' ? 2 : 0;
    return toDateTime(currentYear + offset, Number(relative[2]), relative[3] ? Number(relative[3]) : 1);
  }

  // 下个月（只在没有明确月份时生效）
  if (/下个月|下月/.test(raw)) {
    const month = currentMonth === 12 ? 1 : currentMonth + 1;
    const year = currentMonth === 12 ? currentYear + 1 : currentYear;
    return toDateTime(year, month, 1);
  }

  // 7月1日 / 7月
  const monthDay = /(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日?)?/.exec(raw);
  if (monthDay) {
    const month = Number(monthDay[1]);
    if (month < 1 || month > 12) return null;
    const year = month < currentMonth ? currentYear + 1 : currentYear;
    return toDateTime(year, month, monthDay[2] ? Number(monthDay[2]) : 1);
  }

  return null;
}

/**
 * 解析「提醒时间」（落到关注事件的 follow_expire_at，到期后页面弹续期提醒）
 *
 * 支持：
 *   - 提前3天 / 提前1周（相对事件发生时间倒推）
 *   - 2027-06-15 / 2027年6月15日
 *   - 明年6月中 / 6月初 / 6月底 / 6月15日
 * 年份规则：默认取事件发生年份；若提醒日期不早于事件，则回退一年（提醒必须早于事件）。
 */
export function parseReminderAt(text: string, occurredAt?: string | null, now: Date = new Date()): string | null {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const eventDate = parseDateValue(occurredAt);

  // 提前 N 天 / 周 / 星期
  const offset = /提前\s*(\d{1,3})\s*(天|日|周|星期|个星期)/.exec(raw);
  if (offset && eventDate) {
    const unitDays = offset[2] === '周' || offset[2] === '星期' || offset[2] === '个星期' ? 7 : 1;
    const target = new Date(eventDate.getTime() - Number(offset[1]) * unitDays * 86400000);
    return toDateTime(target.getFullYear(), target.getMonth() + 1, target.getDate());
  }

  // 2027-06-15 / 2027年6月15日
  const absolute = /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?/.exec(raw);
  if (absolute) return toDateTime(Number(absolute[1]), Number(absolute[2]), Number(absolute[3]));

  // 明年6月中 / 后年6月初
  const relative = /(明年|后年|今年)\s*(\d{1,2})\s*月\s*(初|中|底|末)?\s*(?:(\d{1,2})\s*日?)?/.exec(raw);
  if (relative) {
    const yearOffset = relative[1] === '明年' ? 1 : relative[1] === '后年' ? 2 : 0;
    const year = now.getFullYear() + yearOffset;
    return buildReminder(year, Number(relative[2]), relative[3], relative[4]);
  }

  // 6月中 / 6月底 / 6月15日
  const monthDay = /(\d{1,2})\s*月\s*(初|中|底|末)?\s*(?:(\d{1,2})\s*日?)?/.exec(raw);
  if (monthDay) {
    const month = Number(monthDay[1]);
    if (month < 1 || month > 12) return null;
    const refYear = eventDate ? eventDate.getFullYear() : now.getFullYear();
    const resolve = (year: number) => buildReminder(year, month, monthDay[2], monthDay[3]);
    let candidate = resolve(refYear);
    if (!candidate) return null;
    if (eventDate && new Date(candidate).getTime() >= eventDate.getTime()) {
      candidate = resolve(refYear - 1);
    } else if (!eventDate && new Date(candidate).getTime() < now.getTime()) {
      candidate = resolve(refYear + 1);
    }
    return candidate;
  }

  return null;
}

function buildReminder(year: number, month: number, marker?: string, dayText?: string): string | null {
  if (month < 1 || month > 12) return null;
  if (dayText) return toDateTime(year, month, Number(dayText));
  if (marker === '中') return toDateTime(year, month, 15);
  if (marker === '底' || marker === '末') return toDateTime(year, month, daysInMonth(year, month));
  return toDateTime(year, month, 1);
}

/** 从原话里剥掉指令词，剩下的作为事件标题 */
export function extractEventTitle(text: string): string {
  const cleaned = String(text ?? '')
    .replace(/^(帮我|帮忙|请|麻烦|给我|我要|我想|需要)\s*/u, '')
    .replace(/^(创建|新增|添加|记录|设置|关注|盯|跟踪)\s*/u, '')
    .replace(/^(一个|一条|一项)?\s*(关注)?\s*事件\s*/u, '')
    // 指令词后面常带冒号/顿号（「创建关注事件：明年7月…」），一并剥掉避免出现「：：」
    .replace(/^[：:，,。；;、\s\-—]+/u, '')
    .trim();
  return cleaned.slice(0, 200);
}

/**
 * 标题里若带上了发生时间（「明年7月有大规模解禁」），把时间前缀剥掉
 * 时间已经进了 occurredAt，标题保留事件本身更可读；剥空时保留原文
 */
export function stripLeadingTimePhrase(title: string): string {
  const raw = String(title ?? '').trim();
  if (!raw) return raw;
  const stripped = raw
    .replace(
      /^(?:\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}\s*日?|(?:(?:明年|后年|今年|下个月|下月)\s*)?(?:\d{4}\s*[-/年]\s*)?\d{1,2}\s*月(?:初|中|底|末)?(?:\s*\d{1,2}\s*日?)?|(?:明年|后年|今年|下个月|下月))\s*(?:有|的)?\s*/u,
      '',
    )
    .trim();
  return stripped || raw;
}

/** 提取 6 位股票代码（可选关联，不阻断创建） */
function extractStockCodes(text: string): string[] {
  const result = new Set<string>();
  const pattern = /(^|[^\d])([0-9]{6})(?![\d])/g;
  let match: RegExpExecArray | null = null;
  while ((match = pattern.exec(text)) !== null) {
    result.add(match[2]);
  }
  return [...result];
}

function buildPreview(draft: EventDraft): string {
  const titleText = draft.title || '待填写标题';
  const occurredText = draft.occurredAt || '待填写';
  const remindText = draft.followExpireAt ? `提醒 ${draft.followExpireAt.slice(0, 10)}` : '提醒 未设置';
  return `将创建关注事件：${titleText}｜发生时间 ${occurredText}｜${remindText}｜等级 ${LEVEL_LABEL[draft.level] ?? draft.level}`;
}

export const eventChatParseHandler: NodeHandler = async (_node, ctx: NodeContext): Promise<NodeExecutionResult> => {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const text = textOf(input.text) || textOf(input.question);
  const draftInput = isPlainObject(input.draft) ? input.draft : {};

  const occurredAtInText = parseEventOccurredAt(text);
  const hasEventSignal = hasAny(text, EVENT_WORDS) || hasAny(text, EVENT_TOPIC_WORDS) || Boolean(occurredAtInText);
  const hasIntent = hasAny(text, FOLLOW_WORDS) && hasEventSignal;
  const continuing = Boolean(textOf(draftInput.title) || textOf(draftInput.occurredAt));
  const isReminderMsg = REMINDER_PATTERN.test(text);

  // 只有能力咨询、没有具体事件（「可以添加关注事件吗」）→ 交给普通聊天回答
  if (!hasIntent && !continuing) {
    return {
      output: {
        status: 'not_matched',
        draft: null,
        preview: '',
        reply: '没识别到要创建的事件。如果你想创建关注事件，请告诉我事件标题和发生时间（例如「帮我创建关注事件 明年7月大规模解禁」）。',
      },
    };
  }
  // 带着上一轮草稿、但这句话既没有指令也没有时间/提醒信号（如「闻泰科技怎么样」）→ 不劫持成关注事件
  if (!hasIntent && !occurredAtInText && !REMINDER_PATTERN.test(text)) {
    return {
      output: {
        status: 'not_matched',
        draft: null,
        preview: '',
        reply: '没识别到要创建的事件。如果你想创建关注事件，请告诉我事件标题和发生时间（例如「帮我创建关注事件 明年7月大规模解禁」）。',
      },
    };
  }
  if (QUESTION_PATTERN.test(text) && !occurredAtInText && !continuing) {
    return {
      output: {
        status: 'not_matched',
        draft: null,
        preview: '',
        reply: '可以的。你直接说「帮我关注 + 事件内容 + 发生时间」，我会先给你确认卡片，确认后再落库。',
      },
    };
  }

  // 补一句「6月中就提醒」时只更新提醒时间，标题与发生时间沿用上一轮草稿
  const draftTitle = textOf(draftInput.title);
  const rawTitle = hasIntent && !isReminderMsg ? extractEventTitle(text) : '';
  let title = rawTitle || draftTitle;
  if (!isReminderMsg && title) title = stripLeadingTimePhrase(title);
  const occurredAt = isReminderMsg
    ? textOf(draftInput.occurredAt)
    : (occurredAtInText || textOf(draftInput.occurredAt));
  // 提醒时间只以草稿里的发生时间为基准；没有草稿时按当前时间顺延到未来的月份
  const reminderAt = isReminderMsg ? parseReminderAt(text, textOf(draftInput.occurredAt)) : null;
  const followExpireAt = reminderAt || textOf(draftInput.followExpireAt);
  const level = HIGH_LEVEL_PATTERN.test(text)
    ? 'HIGH'
    : (textOf(draftInput.level) || 'MEDIUM');
  const extractedCodes = extractStockCodes(text);
  const stockCodes = extractedCodes.length
    ? extractedCodes
    : (Array.isArray(draftInput.stockCodes) ? draftInput.stockCodes.map((item: any) => String(item)) : []);
  const content = textOf(draftInput.content) || (hasIntent && !isReminderMsg ? text : '');

  const draft: EventDraft = {
    title,
    occurredAt,
    level,
    status: 'FOLLOWING',
    stockCodes,
  };
  // 空值不落键的字段也补成字符串，保证写节点参数结构稳定（必填校验在写节点执行时做）
  if (followExpireAt) draft.followExpireAt = followExpireAt;
  if (content) draft.content = content;

  return {
    output: {
      status: 'ready',
      draft,
      preview: buildPreview(draft),
      reply: '',
    },
  };
};
