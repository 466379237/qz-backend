import { channelService } from '../../../services/channel.service.js';
import { stockLookupService } from '../../data-fetch/providers/stockLookup.provider.js';
import type { NodeContext, NodeExecutionResult, NodeHandler } from '../types.js';

/**
 * 聊天渠道商管理：一句话解析节点（channel.chat.parse）
 *
 * 只读：不做任何写库，也不调用大模型。
 * 输入为聊天原话（ctx.input.text / question），输出 status 供 branch 判断：
 *   ready      → 走确认卡片 → 写节点
 *   need_more  → 直接展示 reply 追问（由编排层 extractDirectReply 输出）
 *   not_matched→ 不是渠道商管理意图，直接展示 reply
 *
 * 解析策略是确定性的「关键词 + 本地实体匹配」，与 dotChatParseHandler 同风格，
 * 目的是可测试、零额外计费，并避免模型自由生成写操作参数。
 * 追问后用户补一句时，编排层会把上一轮的 draft（action + 已识别实体）带回来做合并。
 */

type ChannelAction =
  | 'channel.create'
  | 'channel.delete'
  | 'channel.stock.add'
  | 'channel.stock.delete';

const ACTION_SET = new Set<ChannelAction>([
  'channel.create',
  'channel.delete',
  'channel.stock.add',
  'channel.stock.delete',
]);

const DELETE_WORDS = ['删除', '删掉', '移除', '去掉', '去除', '清理'];
const ADD_WORDS = ['新增', '添加', '新建', '创建', '加入', '加股票', '加个', '加上', '关注'];
const STOCK_WORDS = ['股票', '个股'];
const CHANNEL_WORD = '渠道商';

const MAX_CHANNEL_NAME = 32;
const MAX_STOCK_LOOKUP = 3;
const SPLIT_PATTERN = /[\s，,。；;：:、！!？?（）()\[\]【】"'“”]+/;

function hasAny(text: string, words: string[]): boolean {
  return words.some((word) => text.includes(word));
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function stripPunctuation(value: string): string {
  return value.replace(/^[\s，,。；;：:、！!？?（）()\[\]【】"'“”]+|[\s，,。；;：:、！!？?（）()\[\]【】"'“”]+$/g, '');
}

/** 纯文本形态的渠道商名称（追问后用户只回一个名字时使用） */
function extractPlainName(text: string): string {
  const cleaned = stripPunctuation(
    text.replace(/^(名字叫|名称是|名字是|名为|叫做|叫|是)/, ''),
  );
  return cleaned.slice(0, MAX_CHANNEL_NAME);
}

/** 动作识别：股票类优先，避免「给渠道商A加股票X」被判成渠道商新增 */
function detectAction(text: string): ChannelAction | null {
  const stockMentioned = hasAny(text, STOCK_WORDS);
  if (stockMentioned && hasAny(text, DELETE_WORDS)) return 'channel.stock.delete';
  if (stockMentioned && hasAny(text, ADD_WORDS)) return 'channel.stock.add';
  if (text.includes(CHANNEL_WORD) && hasAny(text, DELETE_WORDS)) return 'channel.delete';
  if (text.includes(CHANNEL_WORD) && hasAny(text, ADD_WORDS)) return 'channel.create';
  return null;
}

/** 新增渠道商时，从「渠道商」之后取名称（去掉叫/名为等前缀） */
function extractNewChannelName(text: string): string {
  const index = text.lastIndexOf(CHANNEL_WORD);
  if (index < 0) return '';
  const tail = text.slice(index + CHANNEL_WORD.length);
  const firstChunk = tail.split(SPLIT_PATTERN).map((item) => item.trim()).find(Boolean) ?? '';
  return extractPlainName(firstChunk);
}

/** 去掉已知渠道商名与动作词，留下疑似股票名称的片段 */
function extractStockChunks(text: string, channelNames: string[]): string[] {
  let rest = text;
  for (const name of channelNames) {
    if (name) rest = rest.split(name).join(' ');
  }
  rest = rest
    .replace(/渠道商|股票|个股|删除|删掉|移除|去掉|去除|清理|新增|添加|新建|创建|加入|加股票|加个|加上|关注|下的|里面的|里的|中的|帮我|请|一下子|一下|把|给|的/g, ' ')
    .replace(/\d{6}/g, ' ');
  const seen = new Set<string>();
  const chunks: string[] = [];
  for (const raw of rest.split(SPLIT_PATTERN)) {
    const chunk = stripPunctuation(raw);
    if (chunk.length < 2 || chunk.length > 8) continue;
    if (seen.has(chunk)) continue;
    seen.add(chunk);
    chunks.push(chunk);
  }
  return chunks.slice(0, MAX_STOCK_LOOKUP);
}

/** 软匹配渠道商：命中名称包含在原话里的所有渠道商，按名称长度降序（更具体的优先） */
function matchChannels(channels: Array<{ id: number; name: string }>, text: string) {
  const hits = channels.filter((item) => item.name && text.includes(item.name));
  hits.sort((a, b) => b.name.length - a.name.length);
  return hits;
}

function candidatesText(items: Array<{ name?: string; code?: string }>): string {
  return items
    .map((item) => (item.code ? `${item.name ?? ''}(${item.code})` : String(item.name ?? '')))
    .filter(Boolean)
    .join('、');
}

async function resolveStock(
  text: string,
  channelNames: string[],
): Promise<{ code: string; name: string } | { candidates: Array<{ code: string; name: string }> } | null> {
  const byCode = /(^|[^\d])(\d{6})(?![\d])/.exec(text);
  if (byCode) {
    const code = byCode[2];
    const name = (await stockLookupService.resolveNameByCode(code)) || `代码 ${code}`;
    return { code, name };
  }

  const chunks = extractStockChunks(text, channelNames);
  for (const chunk of chunks) {
    let items: Array<{ code: string; name: string }> = [];
    try {
      items = await stockLookupService.resolve(chunk, 5);
    } catch {
      items = [];
    }
    const valid = items.filter((item) => /^\d{6}$/.test(String(item.code ?? '')));
    if (valid.length === 1) return { code: valid[0].code, name: valid[0].name };
    if (valid.length > 1) return { candidates: valid.slice(0, 5) };
  }
  return null;
}

function result(output: Record<string, any>): NodeExecutionResult {
  return { output };
}

/** need_more 时统一带上上一轮已识别的动作与实体，方便下一句只补充缺失信息 */
function needMore(
  action: ChannelAction | null,
  reply: string,
  prevParams: Record<string, any>,
): NodeExecutionResult {
  return result({
    status: 'need_more',
    action,
    params: { ...prevParams },
    preview: '',
    reply,
  });
}

export const channelChatParseHandler: NodeHandler = async (_node, ctx: NodeContext): Promise<NodeExecutionResult> => {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const text = String(input.text ?? input.question ?? '').trim();

  // 上一轮追问留下的上下文（编排层通过 args.draft 回传）
  const draft = (input.draft && typeof input.draft === 'object') ? (input.draft as Record<string, any>) : {};
  const draftAction = ACTION_SET.has(String(draft.action ?? '') as ChannelAction)
    ? (String(draft.action) as ChannelAction)
    : null;
  const prevParams = (draft.params && typeof draft.params === 'object')
    ? (draft.params as Record<string, any>)
    : {};

  // 动作优先级：路由给出的结构化 action > 本次原话关键词 > 上一轮挂起的 action
  const explicitAction = ACTION_SET.has(textOf(input.action) as ChannelAction)
    ? (textOf(input.action) as ChannelAction)
    : null;
  const action = explicitAction ?? detectAction(text) ?? draftAction;

  if (!action) {
    return result({
      status: 'not_matched',
      action: null,
      params: {},
      preview: '',
      reply: '我可以帮你新增/删除渠道商，或给渠道商新增/删除推荐股票；请说明要做什么。',
    });
  }

  if (!text) {
    return needMore(action, '请把要执行的渠道商操作说完整，例如「新增渠道商 测试渠道」。', prevParams);
  }

  const pageData: any = await channelService.getList(ctx.userId, { page: 1, pageSize: 200 });
  const channels: Array<{ id: number; name: string }> = (pageData?.list ?? []).map((item: any) => ({
    id: Number(item.id),
    name: String(item.name ?? ''),
  }));
  const channelNames = channels.map((item) => item.name).filter(Boolean);

  /* ---------- 新增渠道商 ---------- */
  if (action === 'channel.create') {
    const channelName = textOf(input.channelName)
      || extractNewChannelName(text)
      || (draftAction === 'channel.create'
        ? extractPlainName(text.split(SPLIT_PATTERN).map((item) => item.trim()).find(Boolean) ?? '')
        : '');
    if (!channelName) {
      return needMore(action, '请告诉我新渠道商的名称，例如「新增渠道商 测试渠道」。', prevParams);
    }
    if (channels.some((item) => item.name === channelName)) {
      return result({
        status: 'not_matched',
        action,
        params: {},
        preview: '',
        reply: `渠道商「${channelName}」已存在，无需重复新增。`,
      });
    }
    return result({
      status: 'ready',
      action,
      // 写节点 write.channel.create 的入参字段名为 name
      params: { name: channelName, remark: textOf(input.remark) || undefined },
      preview: `即将新增渠道商「${channelName}」`,
      reply: '',
    });
  }

  /* ---------- 其余 3 个动作都要先定位渠道商 ---------- */
  const explicitChannelName = textOf(input.channelName) || textOf(prevParams.channelName);
  const prevChannelId = Number(prevParams.channelId ?? 0) || 0;
  let matched = explicitChannelName
    ? channels.filter((item) => item.name === explicitChannelName)
    : matchChannels(channels, text);

  if (!matched.length && prevChannelId) {
    const known = channels.find((item) => item.id === prevChannelId);
    if (known) matched = [known];
  }

  if (!matched.length) {
    const hint = channelNames.length
      ? `当前已有渠道商：${channelNames.slice(0, 10).join('、')}`
      : '当前还没有任何渠道商';
    return needMore(action, `没有识别到要操作的渠道商。${hint}。请说明渠道商名称。`, prevParams);
  }
  if (matched.length > 1 && matched[0].name.length === matched[1].name.length) {
    return needMore(action, `匹配到多个渠道商：${candidatesText(matched)}，请说明是哪一个。`, prevParams);
  }
  const channel = matched[0];

  /* ---------- 删除渠道商 ---------- */
  if (action === 'channel.delete') {
    let stockCount = 0;
    try {
      const stocks = await channelService.getStocks(ctx.userId, channel.id);
      stockCount = Array.isArray(stocks) ? stocks.length : 0;
    } catch {
      stockCount = 0;
    }
    return result({
      status: 'ready',
      action,
      params: { channelId: channel.id, channelName: channel.name },
      preview: `即将删除渠道商「${channel.name}」${stockCount > 0 ? `（连带其下 ${stockCount} 只股票）` : ''}`,
      reply: '',
    });
  }

  /* ---------- 渠道商股票：新增 / 删除 ---------- */
  const stocks: any[] = await channelService.getStocks(ctx.userId, channel.id);
  const explicitCodeSource = textOf(input.stockCode) || textOf(prevParams.stockCode);
  const explicitCode = /^\d{6}$/.test(explicitCodeSource) ? explicitCodeSource : '';
  const explicitName = textOf(input.stockName) || textOf(prevParams.stockName);

  if (explicitCode) {
    const existed = stocks.find((item: any) => item.stockCode === explicitCode);
    if (action === 'channel.stock.delete') {
      if (!existed) {
        return result({
          status: 'not_matched',
          action,
          params: {},
          preview: '',
          reply: `渠道商「${channel.name}」下没有股票 ${explicitCode}。`,
        });
      }
      return result({
        status: 'ready',
        action,
        params: {
          channelId: channel.id,
          channelName: channel.name,
          stockId: Number(existed.id),
          stockCode: existed.stockCode,
          stockName: existed.stockName,
        },
        preview: `即将从渠道商「${channel.name}」下删除 ${existed.stockName}(${existed.stockCode})`,
        reply: '',
      });
    }
    if (existed) {
      return result({
        status: 'not_matched',
        action,
        params: {},
        preview: '',
        reply: `股票 ${explicitCode} 已在渠道商「${channel.name}」下，无需重复添加。`,
      });
    }
    const stockName = explicitName
      || (await stockLookupService.resolveNameByCode(explicitCode))
      || `代码 ${explicitCode}`;
    return result({
      status: 'ready',
      action,
      params: {
        channelId: channel.id,
        channelName: channel.name,
        stockCode: explicitCode,
        stockName,
      },
      preview: `即将在渠道商「${channel.name}」下添加 ${stockName}(${explicitCode})`,
      reply: '',
    });
  }

  const resolved = await resolveStock(text, channelNames);
  if (!resolved) {
    return needMore(action, '没有识别到股票，请提供股票名称或 6 位代码。', {
      channelId: channel.id,
      channelName: channel.name,
    });
  }
  if ('candidates' in resolved) {
    return needMore(action, `匹配到多只股票：${candidatesText(resolved.candidates)}，请说明是哪一只（可直接回复代码）。`, {
      channelId: channel.id,
      channelName: channel.name,
    });
  }

  const existed = stocks.find((item: any) => item.stockCode === resolved.code);
  if (action === 'channel.stock.delete') {
    if (!existed) {
      return result({
        status: 'not_matched',
        action,
        params: {},
        preview: '',
        reply: `渠道商「${channel.name}」下没有 ${resolved.name}(${resolved.code})。`,
      });
    }
    return result({
      status: 'ready',
      action,
      params: {
        channelId: channel.id,
        channelName: channel.name,
        stockId: Number(existed.id),
        stockCode: existed.stockCode,
        stockName: existed.stockName,
      },
      preview: `即将从渠道商「${channel.name}」下删除 ${existed.stockName}(${existed.stockCode})`,
      reply: '',
    });
  }

  if (existed) {
    return result({
      status: 'not_matched',
      action,
      params: {},
      preview: '',
      reply: `${resolved.name}(${resolved.code}) 已在渠道商「${channel.name}」下，无需重复添加。`,
    });
  }
  return result({
    status: 'ready',
    action,
    params: {
      channelId: channel.id,
      channelName: channel.name,
      stockCode: resolved.code,
      stockName: resolved.name,
    },
    preview: `即将在渠道商「${channel.name}」下添加 ${resolved.name}(${resolved.code})`,
    reply: '',
  });
};
