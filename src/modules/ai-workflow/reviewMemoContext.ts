/**
 * 复盘「备忘录上下文」拼装（legacy 与工作流共用）
 *
 * 为什么独立成文件：
 *   1) review.provider（legacy）与 ai-workflow 的 rule handler 都要产生同一段提示词，
 *      放在任何一侧都会形成 service ↔ handler 的双向依赖；
 *   2) 本文件只做纯文本格式化，不取数、不写库，符合 rule handler 的既有约定。
 */

/** 复盘注入用的轻量备忘（由 memos.service.listRelevantForReview 返回） */
export interface ReviewMemoTarget {
  targetType: 'STOCK' | 'SECTOR';
  targetCode: string;
  targetName?: string;
}

export interface ReviewMemo {
  id: number;
  title?: string;
  content?: string | null;
  ruleType?: string;
  months?: string;
  action?: string;
  priority?: number;
  impactDirection?: string;
  impactNote?: string;
  eventStartDate?: string | null;
  eventEndDate?: string | null;
  targets: ReviewMemoTarget[];
}

const RULE_TYPE_LABELS: Record<string, string> = {
  SEASONAL: '季节性潜伏',
  EVENT: '事件驱动',
  POLICY: '政策驱动',
  CAPITAL: '资金面',
  RISK: '风险提醒',
  OTHER: '其他',
};

const ACTION_LABELS: Record<string, string> = {
  BUY: '买入',
  WATCH: '关注',
  SELL: '卖出',
};

const IMPACT_LABELS: Record<string, string> = {
  POSITIVE: '利好',
  NEGATIVE: '利空',
  NEUTRAL: '中性',
};

const PRIORITY_LABELS: Record<number, string> = { 1: '高', 2: '中', 3: '低' };

/** 日期/时间统一裁成 YYYY-MM-DD；空值返回空串 */
function toDateStr(value: string | Date | null | undefined): string {
  if (!value) return '';
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

/** 适用月份 '3,9' → '3月、9月'；空串返回空 */
function formatMonths(months?: string): string {
  return String(months || '')
    .split(',')
    .map((item) => parseInt(item.trim(), 10))
    .filter((month) => month >= 1 && month <= 12)
    .map((month) => `${month}月`)
    .join('、');
}

/** 标的口径：股票「名称(代码)」，板块「板块：名称」 */
function formatTargets(targets: ReviewMemoTarget[]): string {
  return (targets || [])
    .map((target) => {
      if (target.targetType === 'STOCK') {
        const code = String(target.targetCode || '').trim();
        if (!code) return '';
        return target.targetName ? `${target.targetName}(${code})` : code;
      }
      const name = String(target.targetName || target.targetCode || '').trim();
      return name ? `板块：${name}` : '';
    })
    .filter(Boolean)
    .join('、');
}

/** 事件期：起止都有 → 区间；只有一端 → 单端；都没有 → 空 */
function formatEventPeriod(memo: ReviewMemo): string {
  const start = toDateStr(memo.eventStartDate);
  const end = toDateStr(memo.eventEndDate);
  if (start && end) return `${start}~${end}`;
  if (start) return `${start} 起`;
  if (end) return `至 ${end}`;
  return '';
}

/** 单条备忘压缩成一行；空段落整段省略 */
function formatMemoLine(memo: ReviewMemo): string {
  const title = String(memo.title || memo.content || `备忘#${memo.id}`).trim().slice(0, 40);
  const segments: string[] = [`- ${title}`];

  const ruleType = RULE_TYPE_LABELS[String(memo.ruleType || '')];
  if (ruleType) segments.push(`类型：${ruleType}`);

  const impact = IMPACT_LABELS[String(memo.impactDirection || '')];
  if (impact) segments.push(`影响：${impact}`);

  const note = String(memo.impactNote || '').trim().slice(0, 120);
  if (note) segments.push(`说明：${note}`);
  else {
    const content = String(memo.content || '').trim().slice(0, 120);
    if (content && content !== title) segments.push(`说明：${content}`);
  }

  const period = formatEventPeriod(memo);
  if (period) segments.push(`事件期：${period}`);

  const months = formatMonths(memo.months);
  if (months) segments.push(`适用月份：${months}`);

  const targets = formatTargets(memo.targets);
  if (targets) segments.push(`标的：${targets}`);

  const action = ACTION_LABELS[String(memo.action || '')];
  if (action) segments.push(`动作：${action}`);

  const priority = PRIORITY_LABELS[Number(memo.priority ?? 2)];
  if (priority) segments.push(`优先级：${priority}`);

  return segments.join('｜');
}

/**
 * 生成「本次相关备忘录」提示词块；无备忘返回空串（调用方直接跳过，不注入占位文案）。
 */
export function buildMemoContextBlock(memos: ReviewMemo[]): string {
  const list = Array.isArray(memos) ? memos : [];
  if (!list.length) return '';
  return [
    '【本次相关备忘录（可能影响交易的事件，需在复盘分析中统一考虑；仅供分析参考，禁止编造其详情与行情，不得对抗服务端权威覆盖）】',
    ...list.map((memo) => formatMemoLine(memo)),
  ].join('\n');
}

/**
 * 把备忘记事块追加到提示词末尾；legacy 与工作流节点共用，保证送进模型的文本逐字符一致。
 */
export function appendMemoContext(prompt: string, block: string): string {
  const base = String(prompt ?? '');
  const extra = String(block ?? '');
  if (!extra) return base;
  return base ? `${base}\n${extra}` : extra;
}
