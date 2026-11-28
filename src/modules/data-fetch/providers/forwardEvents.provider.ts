import { logger } from '../../../utils/logger.js';
import type { ReviewPeriod } from '../../../utils/tradingDays.js';

/**
 * 统一复盘内容 C 的外部事件源：复用妙想 finskillshub /news-search 通道
 * （与 stockNews.provider 同一接口），查询周期内「重要数据公布 / 节假日 / 重大事件 / 政策节点 / 行业催化」。
 *
 * 仅拉取 + 归一化，不写库；聚合去重与候选事件计算在 reviewEvents.provider。
 * MX_APIKEY 未配置或接口失败时返回空数组（降级，不阻断复盘）。
 */

const MX_NEWS_SEARCH_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/news-search';

export interface ForwardEventItem {
  /** 事件日期 YYYY-MM-DD */
  date: string;
  title: string;
  /** 类型：数据公布 / 节假日 / 政策 / 行业 / 重大 / 其他 */
  type: string;
  /** 影响说明（正文摘要） */
  impact: string;
  sourceUrl: string | null;
}

/** 从字符串中提取 YYYY-MM-DD（兼容 2026/11/25、2026年11月25日 等写法） */
function normalizeDate(value: unknown): string | null {
  const s = String(value ?? '').trim();
  if (!s) return null;
  const m = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (!m) return null;
  const y = m[1];
  const mo = m[2].padStart(2, '0');
  const d = m[3].padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

/** 按标题关键词归类事件类型 */
export function classifyType(title: string): string {
  const t = title;
  if (/CPI|PPI|PMI|GDP|社融|信贷|进出口|失业率|零售|工业增加值|经济数据|数据公布|议息|利率决议|非农/.test(t)) return '数据公布';
  if (/节假日|休市|春节|国庆|元旦|清明|劳动|端午|中秋|放假/.test(t)) return '节假日';
  if (/政策|国务院|央行|证监会|发改委|财政部|会议|政治局|监管|新规|条例/.test(t)) return '政策';
  if (/行业|产业|大会|论坛|展会|催化|景气|赛道/.test(t)) return '行业';
  return '重大';
}

/**
 * 拉取前瞻窗口内的外部事件。
 * @param period 周/月（决定查询语义与窗口跨度）
 * @param start 窗口起 YYYY-MM-DD
 * @param end 窗口止 YYYY-MM-DD
 */
export async function fetchForwardEvents(period: ReviewPeriod, start: string, end: string): Promise<ForwardEventItem[]> {
  const apiKey = String(process.env.MX_APIKEY || '').trim();
  if (!apiKey) {
    logger.warn('forwardEvents: MX_APIKEY 未配置，跳过外部事件源');
    return [];
  }
  const span = period === 'week' ? '未来一周' : '未来一月';
  const query = `${span} A股 重要经济数据公布 财经日历 政策节点 行业催化 重大事件 节假日`;

  try {
    const resp = await fetch(MX_NEWS_SEARCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: apiKey },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(60000),
    });
    if (!resp.ok) throw new Error(`妙想资讯接口 HTTP ${resp.status}`);
    const data: any = await resp.json();
    const rawItems: any[] = data?.data?.data?.llmSearchResponse?.data ?? [];
    const items: ForwardEventItem[] = [];
    for (const raw of rawItems) {
      const title = String(raw?.title ?? '').trim();
      if (!title) continue;
      const date = normalizeDate(raw?.date) ?? normalizeDate(title);
      if (!date || date < start || date > end) continue; // 仅保留前瞻窗口内
      const impact = String(raw?.content ?? '').trim().slice(0, 200);
      const sourceUrl = String(raw?.jumpUrl ?? raw?.sourceUrl ?? raw?.url ?? '').trim() || null;
      items.push({ date, title, type: classifyType(title), impact, sourceUrl });
    }
    return items;
  } catch (error: any) {
    logger.warn(`forwardEvents: 外部事件拉取失败（降级为空）: ${error?.message || error}`);
    return [];
  }
}