import { and, eq, isNull, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../../../config/database.js';
import { calendarEvents, memos } from '../../../../db/schema.js';
import { getForwardPeriodRange, getHolidaysInRange, type ReviewPeriod } from '../../../../utils/tradingDays.js';
import { fetchForwardEvents, classifyType } from '../../../data-fetch/providers/forwardEvents.provider.js';
import { logger } from '../../../../utils/logger.js';

/**
 * 统一复盘内容 C：事件多源聚合 + 去重 + 候选补齐。
 *
 * 周/月都必须检查「日历 calendar_events + 备忘录 memos」是否有前瞻窗口内相关事件
 * （重要数据公布 / 节假日 / 重大事件，宏观层面不按个股过滤）。
 * 四源（日历 / 备忘录 / 外部 / 节假日）按「规范化标题 + 日期」合并去重并合并来源标签；
 * suggestedEvents 刻画「外部/节假日有、但日历+备忘录尚未记录」的缺口，驱动前端交互式补齐。
 * 纯读 + 计算，不写库；写入发生在用户确认后的前端 CRUD。
 */

export type EventSource = 'calendar' | 'memo' | 'external' | 'holiday';

export interface ReviewEvent {
  date: string;
  title: string;
  type: string;
  impact: string;
  sources: EventSource[];
}

export interface SuggestedEvent {
  date: string;
  title: string;
  type: string;
  impact: string;
  /** 建议添加目标：节假日→日历，其余→备忘录 */
  suggestedTarget: 'calendar' | 'memo';
}

export interface ReviewEventsResult {
  period: ReviewPeriod;
  start: string;
  end: string;
  events: ReviewEvent[];
  suggestedEvents: SuggestedEvent[];
}

/** 标题规范化：小写 + 去空白/标点，用于跨来源判重 */
function normalizeTitle(title: string): string {
  return String(title || '').toLowerCase().replace(/[\s\p{P}]+/gu, '');
}

function toDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? '').slice(0, 10);
}

/** 窗口覆盖的月份集合（YYYY-MM 中的 MM），用于季节性备忘录命中 */
function monthsInRange(start: string, end: string): Set<string> {
  const set = new Set<string>();
  const cur = new Date(`${start}T12:00:00`);
  const last = new Date(`${end}T12:00:00`);
  while (cur <= last) {
    set.add(String(cur.getMonth() + 1));
    cur.setMonth(cur.getMonth() + 1);
    cur.setDate(1);
  }
  set.add(String(last.getMonth() + 1));
  return set;
}

/** 聚合某用户前瞻窗口内的复盘事件（周/月共用） */
export async function aggregateReviewEvents(userId: number, period: ReviewPeriod): Promise<ReviewEventsResult> {
  const { start, end } = getForwardPeriodRange(period);
  const db = getDb();
  const map = new Map<string, ReviewEvent>();

  const add = (date: string, title: string, type: string, impact: string, source: EventSource) => {
    const d = toDate(date);
    const t = String(title || '').trim();
    if (!d || !t) return;
    const key = `${d}|${normalizeTitle(t)}`;
    const existing = map.get(key);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      if (existing.type === '其他' && type && type !== '其他') existing.type = type;
      if (impact && impact.length > (existing.impact || '').length) existing.impact = impact;
    } else {
      map.set(key, { date: d, title: t, type: type || '其他', impact: impact || '', sources: [source] });
    }
  };

  // 1) 日历：前瞻窗口内事件
  try {
    const calRows = await db
      .select()
      .from(calendarEvents)
      .where(and(
        eq(calendarEvents.userId, userId),
        isNull(calendarEvents.deletedAt),
        sql`${calendarEvents.date} >= ${start}`,
        sql`${calendarEvents.date} <= ${end}`,
      ));
    for (const r of calRows) add(toDate(r.date), r.title, classifyType(r.title), r.content || '', 'calendar');
  } catch (error: any) {
    logger.warn(`reviewEvents: 日历查询失败: ${error?.message || error}`);
  }

  // 2) 备忘录：EVENT/POLICY/SEASONAL，事件日期区间与窗口重叠或月份命中
  try {
    const memoRows = await db
      .select()
      .from(memos)
      .where(and(
        eq(memos.userId, userId),
        isNull(memos.deletedAt),
        inArray(memos.ruleType, ['EVENT', 'POLICY', 'SEASONAL']),
      ));
    const monthSet = monthsInRange(start, end);
    for (const r of memoRows) {
      const es = r.eventStartDate ? toDate(r.eventStartDate) : null;
      const ee = r.eventEndDate ? toDate(r.eventEndDate) : null;
      const overlap = !!es && es <= end && (ee ? ee >= start : es >= start);
      const monthHit = !!r.months && String(r.months).split(',').some((m) => monthSet.has(m.trim()));
      if (!overlap && !monthHit) continue;
      const type = r.ruleType === 'POLICY' ? '政策' : r.ruleType === 'SEASONAL' ? '行业' : '重大';
      add(es || start, r.title || r.content || '', type, r.impactNote || r.content || '', 'memo');
    }
  } catch (error: any) {
    logger.warn(`reviewEvents: 备忘录查询失败: ${error?.message || error}`);
  }

  // 3) 外部事件（妙想通道，降级为空不阻断）
  const external = await fetchForwardEvents(period, start, end);
  for (const e of external) add(e.date, e.title, e.type, e.impact, 'external');

  // 4) 节假日（确定性来源）
  for (const h of getHolidaysInRange(start, end)) {
    add(h.date, `${h.name}休市`, '节假日', `${h.name}法定节假日，A股休市`, 'holiday');
  }

  const events = [...map.values()].sort((a, b) => a.date.localeCompare(b.date));

  // 候选补齐：外部/节假日有、但日历+备忘录尚未记录的事件
  const suggestedEvents: SuggestedEvent[] = events
    .filter((e) =>
      (e.sources.includes('external') || e.sources.includes('holiday')) &&
      !e.sources.includes('calendar') &&
      !e.sources.includes('memo'),
    )
    .map((e) => ({
      date: e.date,
      title: e.title,
      type: e.type,
      impact: e.impact,
      suggestedTarget: e.type === '节假日' ? 'calendar' : 'memo',
    }));

  return { period, start, end, events, suggestedEvents };
}

const SOURCE_LABEL: Record<EventSource, string> = {
  calendar: '日历',
  memo: '备忘录',
  external: '外部',
  holiday: '节假日',
};

/** 格式化为「权威事件块」文本，注入复盘提示词（含缺口提示，禁止编造） */
export function buildForwardEventsBlock(result: ReviewEventsResult): string {
  const periodLabel = result.period === 'week' ? '未来一周' : '未来一月';
  const lines: string[] = [
    `【${periodLabel}重要事件（${result.start} ~ ${result.end}，已检查日历+备忘录并跨源去重，共 ${result.events.length} 条）】`,
    '范畴：重要数据公布 / 节假日 / 重大事件 / 政策节点 / 行业催化（宏观层面）。来源标注：日历/备忘录/外部/节假日。禁止编造未列出的事件。',
  ];
  if (!result.events.length) {
    lines.push('（窗口内暂无相关事件）');
  } else {
    for (const e of result.events) {
      const src = e.sources.map((s) => SOURCE_LABEL[s]).join('+');
      lines.push(`- ${e.date} [${e.type}] ${e.title}（来源：${src}）${e.impact ? '：' + e.impact : ''}`);
    }
  }
  if (result.suggestedEvents.length) {
    lines.push(`另有 ${result.suggestedEvents.length} 条事件日历/备忘录尚未记录，已列入待补齐候选（suggestedEvents），由用户确认后添加。`);
  }
  return lines.join('\n');
}