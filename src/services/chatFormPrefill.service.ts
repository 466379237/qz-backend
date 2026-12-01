import { channelService } from './channel.service.js';
import { stockLookupService } from '../modules/data-fetch/providers/stockLookup.provider.js';
import { latestTradingDay } from '../utils/tradingDays.js';
import { logger } from '../utils/logger.js';

/**
 * 聊天确认表单预填（写接口 formSchema 的运行时增强）
 *
 * 解决两件事：
 *   1) 后端只认主键（channelId / stockId），但用户不知道 id：
 *      按「字段名 → 选项来源」注册表把 ID 字段换成下拉，label 同时给出 id 与名称；
 *   2) 大模型常只给股票名称：按名称/代码互查补全另一项，并用权威名称校正。
 *
 * 设计口径：
 *   - 选项来源在代码里注册（与 handler/写能力编译期注册一致），不改 ai_tools.form_schema；
 *   - 外部查询失败只降级（保留原值/原控件），绝不阻断确认流程；
 *   - 只处理 formSchema 里声明过的字段，不发明字段。
 */

export interface ChatFieldOption {
  label: string;
  value: any;
}

export interface ChatFieldOptionRule {
  /** 下拉框 label（覆盖 formSchema 原 label） */
  label: string;
  /** 选项来源标识：前端按它决定是否需要按依赖字段自行加载 */
  source: 'channels' | 'channelStocks';
  /** 依赖字段（如 stockId 依赖 channelId）；为空表示后端可直接注入 options */
  dependsOn?: string;
  load: (ctx: { userId: number; draft: Record<string, any> }) => Promise<ChatFieldOption[]>;
}

export interface PrepareChatFormInput {
  userId: number;
  toolKey: string;
  draft: any;
  formSchema: any;
  /** 用户原话：draft 没带渠道商名称时用于兜底匹配 */
  question?: string;
  /** 做T 首腿日期的业务基准（持股变动上下文里的复盘交易日），缺省取最近交易日 */
  defaultOpenTime?: string;
}

export interface PrepareChatFormResult {
  draft: any;
  formSchema: any;
}

/** 做T 多记录场景：与写 handler 的 maxRowsPerRun 对齐，避免一次补全过多 */
const MAX_RECORDS = 10;

/**
 * 做T 多笔的公共字段
 * 意图模型可能把股票/方向放 params，只把价格数量放逐笔数组；
 * 确认卡按 records 渲染前需要把这些公共字段下沉到每一笔。
 */
const DOT_COMMON_KEYS = [
  'stockCode', 'stockName', 'direction', 'securityType',
  'openTime', 'targetMode', 'targetRate', 'availableCash', 'alreadyExecuted',
  'triggerMode', 'validDays', 'repeatPolicy', 'maxFills',
  'triggerMonitorPrice', 'triggerPct', 'triggerTargetPrice', 'trainingOrderId',
];

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 取第一个非空对象数组（records / trades 等不同键名都兼容） */
function firstNonEmptyArray(...candidates: unknown[]): Record<string, any>[] {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      const rows = candidate.filter(isPlainObject);
      if (rows.length) return rows;
    }
  }
  return [];
}

/** 公共字段补进每一笔：只补空值，逐笔自带的价格/数量优先 */
function mergeCommonFields(
  records: Record<string, any>[],
  common: Record<string, any> | null | undefined,
): Record<string, any>[] {
  const limited = records.slice(0, MAX_RECORDS);
  if (!isPlainObject(common)) return limited;
  return limited.map((row) => {
    const next: Record<string, any> = { ...row };
    for (const key of DOT_COMMON_KEYS) {
      const value = common[key];
      if (value === undefined || value === null || value === '') continue;
      if (next[key] === undefined || next[key] === null || next[key] === '') next[key] = value;
    }
    return next;
  });
}

function clone<T>(value: T): T {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

function normalizeStockCode(value: unknown): string {
  const text = String(value ?? '').trim();
  return /^\d{6}$/.test(text) ? text : '';
}

/** 渠道商下拉：名称（#id），停用的追加提示，避免用户无法操作历史数据 */
async function loadChannelOptions(userId: number): Promise<ChatFieldOption[]> {
  const rows = await channelService.listOptions(userId);
  return (rows ?? []).map((row: any) => ({
    label: `${row.name}（#${row.id}）${row.enabled === false ? '（停用）' : ''}`,
    value: Number(row.id),
  }));
}

/** 渠道商下的股票下拉：名称（代码）；渠道商未解析时返回空，由前端提示先选渠道商 */
async function loadChannelStockOptions(
  userId: number,
  draft: Record<string, any>,
): Promise<ChatFieldOption[]> {
  const channelId = Number(draft?.channelId);
  if (!Number.isInteger(channelId) || channelId <= 0) return [];
  const stocks = await channelService.getStocks(userId, channelId);
  return (stocks ?? []).map((stock: any) => ({
    label: `${stock.stockName}（${stock.stockCode}）`,
    value: Number(stock.id),
  }));
}

/**
 * ID 字段 → 选项来源注册表
 * 新增 ID 字段时只需在这里加一条；需要级联的再加 dependsOn。
 */
export const CHAT_FIELD_OPTION_RULES: Record<string, ChatFieldOptionRule> = {
  channelId: {
    label: '渠道商',
    source: 'channels',
    load: ({ userId }) => loadChannelOptions(userId),
  },
  stockId: {
    label: '渠道商股票',
    source: 'channelStocks',
    dependsOn: 'channelId',
    load: ({ userId, draft }) => loadChannelStockOptions(userId, draft),
  },
};

/** 从渠道商名称/用户原话里匹配渠道商 id（只做包含匹配，找不到返回 null） */
function matchChannelId(
  options: ChatFieldOption[],
  draft: Record<string, any>,
  question?: string,
): number | null {
  const name = String(draft?.channelName ?? '').trim();
  const text = String(question ?? '').trim();
  if (!name && !text) return null;
  for (const option of options) {
    // label 形如「早盘之星（#1）（停用）」，取括号前名称
    const label = String(option.label ?? '').replace(/（#[^）]*）.*$/, '').trim();
    if (!label) continue;
    if (name && (name === label || name.includes(label) || label.includes(name))) {
      return Number(option.value);
    }
  }
  if (text) {
    for (const option of options) {
      const label = String(option.label ?? '').replace(/（#[^）]*）.*$/, '').trim();
      if (label && text.includes(label)) return Number(option.value);
    }
  }
  return null;
}

/** 股票代码 ↔ 名称互查补全（单条记录） */
async function resolveStockPair(item: Record<string, any>): Promise<void> {
  if (!isPlainObject(item)) return;
  const hasStockField = Object.prototype.hasOwnProperty.call(item, 'stockCode')
    || Object.prototype.hasOwnProperty.call(item, 'stockName');
  if (!hasStockField) return;

  const code = normalizeStockCode(item.stockCode);
  const name = String(item.stockName ?? '').trim();

  if (code) {
    // 有代码：用权威名称覆盖（大模型给的名称可能有误，代码优先）
    try {
      const [hit] = await stockLookupService.search(code, 1);
      if (hit?.name) item.stockName = hit.name;
      item.stockCode = code;
    } catch (error: any) {
      logger.warn(`[chat-form] 股票代码校名失败 code=${code}: ${error?.message || error}`);
    }
    return;
  }
  if (!name) return;
  // 只有名称：按名称查代码（本地库 → 新浪 → 本地模糊）
  try {
    const [hit] = await stockLookupService.search(name, 1);
    if (hit?.code) {
      item.stockCode = hit.code;
      item.stockName = hit.name || name;
    }
  } catch (error: any) {
    logger.warn(`[chat-form] 股票名称补代码失败 name=${name}: ${error?.message || error}`);
  }
}

/**
 * 旧版 trigger* 字段 → 条件单模式字段（参数名对齐股感训练）
 * 为什么放在预填层：本轮不改意图提示词，旧草稿仍只带
 * triggerMonitorPrice/triggerPct/triggerTargetPrice，不映射的话新表单这些值会丢失。
 */
function mapLegacyTriggerDraft(item: Record<string, any>): void {
  const mode = String(item?.triggerMode ?? '').trim();
  if (!mode) return;
  const monitor = Number(item.triggerMonitorPrice) || null;
  const pct = Number(item.triggerPct) || null;
  const target = Number(item.triggerTargetPrice) || null;
  const fill = (key: string, value: any) => {
    if (value === null || value === undefined || value === '') return;
    if (item[key] === undefined || item[key] === null || item[key] === '') item[key] = value;
  };
  fill('validDays', 5);
  fill('repeatPolicy', 'once');
  fill('maxFills', 1);
  if (mode === 'DIP_BUY') {
    fill('monitorPrice', monitor);
    fill('bouncePct', pct);
    fill('priceMode', 'trigger');
  } else if (mode === 'PULLBACK_SELL') {
    fill('monitorPrice', monitor);
    fill('pullbackPct', pct);
    fill('priceMode', 'trigger');
  } else if (mode === 'TP_SL') {
    fill('tpMode', 'price');
    fill('tpPrice', target);
    fill('slMode', 'pct');
    fill('orderPriceType', 'trigger');
  } else if (mode === 'GRID') {
    fill('stepType', 'pct');
    fill('basePrice', monitor);
    fill('riseStepValue', pct);
    fill('fallStepValue', pct);
    fill('buyPriceType', 'trigger');
    fill('sellPriceType', 'trigger');
  }
}

/**
 * 确认单生成前统一处理 draft / formSchema。
 * 幂等：同一份入参重复执行结果一致（选项只依赖当前业务数据）。
 */
export const chatFormPrefillService = {
  async prepare(input: PrepareChatFormInput): Promise<PrepareChatFormResult> {
    const formSchema = clone(input.formSchema);
    let draft = clone(input.draft);

    // draft 归一：做T 是 { records: [...] }，其它写接口是平铺对象
    // 兼容意图模型把多笔放在 trades（甚至 params.trades）里的历史输出，统一收敛成 records
    if (!isPlainObject(draft)) draft = {};
    const draftParams = isPlainObject((draft as any).params) ? (draft as any).params : null;
    const rawRecords = firstNonEmptyArray(
      (draft as any).records,
      (draft as any).trades,
      draftParams?.records,
      draftParams?.trades,
    );
    const isRecordsShape = rawRecords.length > 0;
    const records: Array<Record<string, any>> = isRecordsShape
      ? mergeCommonFields(rawRecords, draftParams ?? draft)
      : [draft];
    if (isRecordsShape) {
      draft = { ...draft, records };
      // trades 只作为兼容输入，不能当作技术字段继续往下传
      delete (draft as any).trades;
    }

    // 1) 股票代码补全（逐条，接口失败不影响其他字段）
    for (const item of records) {
      await resolveStockPair(item);
      // 旧版 trigger* → 条件单模式字段（表单已改为训练同名字段）
      mapLegacyTriggerDraft(item);
    }

    // 做T 确认卡的首腿日期是选填项：预填最近交易日（当天是交易日就是当天），
    // 避免用户不填时卡片空白、回填载荷缺 openTime 导致写节点校验失败；
    // 后端写节点用同一口径兜底（持股变动上下文优先），双保险。
    if (input.toolKey === 'write.dot.createRecords') {
      const contextDate = String(input.defaultOpenTime ?? '').slice(0, 10);
      const fallbackDate = /^\d{4}-\d{2}-\d{2}$/.test(contextDate) ? contextDate : latestTradingDay();
      for (const item of records) {
        if (!String(item.openTime ?? '').trim()) item.openTime = fallbackDate;
      }
    }

    const fields = Array.isArray(formSchema?.fields) ? formSchema.fields : [];
    if (!fields.length) return { draft, formSchema };

    // 2) ID 字段 → 下拉 + 值纠偏
    for (const field of fields) {
      const rule = CHAT_FIELD_OPTION_RULES[String(field?.prop ?? '')];
      if (!rule) continue;

      let options: ChatFieldOption[] = [];
      try {
        options = await rule.load({ userId: Number(input.userId), draft });
      } catch (error: any) {
        // 加载失败保持原控件，避免把可手填的数字字段变成空下拉
        logger.warn(`[chat-form] ${rule.source} 选项加载失败，保持原控件: ${error?.message || error}`);
        continue;
      }

      field.type = 'select';
      field.label = rule.label;
      field.clearable = true;
      field.optionSource = rule.source;
      field.options = options;
      if (rule.dependsOn) field.dependsOn = rule.dependsOn;
      else delete field.dependsOn;

      // 渠道商名称兜底：模型只给了名称（或没给任何 id）时按名称/原话匹配
      if (field.prop === 'channelId' && options.length && !isRecordsShape) {
        const current = Number(draft.channelId);
        const exists = Number.isInteger(current) && current > 0
          && options.some((option) => String(option.value) === String(current));
        if (!exists) {
          const matched = matchChannelId(options, draft, input.question);
          if (matched != null) draft.channelId = matched;
        }
      }

      const allowed = new Set(options.map((option) => String(option.value)));
      for (const item of records) {
        const value = item[field.prop];
        if (value === undefined || value === null || value === '') continue;
        const valid = allowed.has(String(value));
        // 依赖字段无选项时（如未选渠道商），下游 ID 一律清空，交给前端重新选择
        if (!valid) delete item[field.prop];
      }
    }

    return { draft, formSchema };
  },
};
