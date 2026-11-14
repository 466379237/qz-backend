import { and, asc, eq, inArray, isNull, like, or, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  preTradeReviewItems,
  preTradeReviewMeta,
  preTradeReviewReads,
  sysConfigs,
} from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { isTradingDay } from '../utils/tradingDays.js';
import {
  formatBeijingDateTime,
  getBeijingParts,
  resolveReviewSession,
  type ReviewSession,
} from '../utils/beijingTime.js';

/** 总开关配置键（放在 sys_configs 的 system 分组） */
export const PRE_TRADE_REVIEW_ENABLED_KEY = 'pre_trade_review_enabled';

/** 11:30 自动退出独立开关（只影响退出，不影响遮罩） */
export const AUTO_LOGOUT_ENABLED_KEY = 'trading_discipline_auto_logout_enabled';

/** 不需要复习的原因；required=true 时为 null */
export type ReviewReason =
  | 'FEATURE_DISABLED'
  | 'NOT_TRADING_DAY'
  | 'OUTSIDE_SESSION'
  | 'NO_CONTENT'
  | 'ALREADY_READ'
  | null;

export interface ReviewItemDto {
  id: number;
  category: 'LESSON' | 'RULE';
  title: string;
  content: string;
  sortOrder: number;
}

export interface ReviewStatusDto {
  serverNowMs: number;
  serverNow: string;
  tradeDate: string;
  isTradingDay: boolean;
  featureEnabled: boolean;
  forceLogoutEnabled: boolean;
  session: ReviewSession;
  required: boolean;
  reason: ReviewReason;
  contentVersion: number;
  readAt: string | null;
  items: ReviewItemDto[];
}

/** 维护页列表项（含内容与审计字段） */
export interface ReviewItemAdminDto extends ReviewItemDto {
  uuid: string;
  scope: 'ALL' | 'USER';
  enabled: boolean;
  updatedAt: string;
}

export interface ReviewItemListResult {
  list: ReviewItemAdminDto[];
  total: number;
  page: number;
  pageSize: number;
  contentVersion: number;
}

export interface ReviewItemListQuery {
  page?: number;
  pageSize?: number;
  category?: 'LESSON' | 'RULE';
  enabled?: boolean;
  keyword?: string;
}

/** 业务错误：controller 按 code 原样返回（HTTP 200 + code != 0） */
export class PreTradeReviewError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
    this.name = 'PreTradeReviewError';
  }
}

/** 'true' / '1' 视为开启；缺失或软删除视为关闭，避免总开关被误删后仍强制打扰用户 */
function isEnabledConfigValue(value?: string | null): boolean {
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

/** 内容版本兜底为 1：迁移种子缺失时也不能让状态接口直接 500 */
async function readContentVersion(): Promise<number> {
  const db = getDb();
  const [meta] = await db
    .select({ contentVersion: preTradeReviewMeta.contentVersion })
    .from(preTradeReviewMeta)
    .where(eq(preTradeReviewMeta.id, 1))
    .limit(1);
  return Number(meta?.contentVersion ?? 1);
}

/** MySQL DATETIME 统一按北京时间字符串返回，避免 mysql2 转 Date 后受时区影响 */
const readAtAsString = sql<string>`DATE_FORMAT(${preTradeReviewReads.readAt}, '%Y-%m-%d %H:%i:%s')`;

function parseReadBody(body: any): { tradeDate: string; session: 'AM' | 'PM'; contentVersion: number } {  if (!body || typeof body !== 'object') {
    throw new PreTradeReviewError(1001, '请求体必须为 JSON 对象');
  }
  const tradeDate = String(body.tradeDate ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
    throw new PreTradeReviewError(1001, 'tradeDate 格式应为 YYYY-MM-DD');
  }
  if (body.session !== 'AM' && body.session !== 'PM') {
    throw new PreTradeReviewError(1001, 'session 必须为 AM 或 PM');
  }
  const contentVersion = Number(body.contentVersion);
  if (!Number.isInteger(contentVersion) || contentVersion <= 0) {
    throw new PreTradeReviewError(1001, 'contentVersion 必须为正整数');
  }
  return { tradeDate, session: body.session, contentVersion };
}

interface ItemPayload {
  category: 'LESSON' | 'RULE';
  title: string;
  content: string;
  sortOrder: number;
  enabled: boolean;
}

/** 维护页写入校验：纯文本，标题/内容必填；不接受 scope/userId（v1 全员共用） */
function parseItemPayload(body: any): ItemPayload {
  if (!body || typeof body !== 'object') {
    throw new PreTradeReviewError(1001, '请求体必须为 JSON 对象');
  }
  if (body.category !== 'LESSON' && body.category !== 'RULE') {
    throw new PreTradeReviewError(1001, 'category 必须为 LESSON 或 RULE');
  }
  const title = String(body.title ?? '').trim();
  if (!title) throw new PreTradeReviewError(1001, '标题不能为空');
  if (title.length > 128) throw new PreTradeReviewError(1001, '标题不能超过 128 个字符');

  const content = String(body.content ?? '').trim();
  if (!content) throw new PreTradeReviewError(1001, '内容不能为空');
  if (content.length > 5000) throw new PreTradeReviewError(1001, '内容不能超过 5000 个字符');

  const rawSort = body.sortOrder;
  const sortOrder = rawSort === undefined || rawSort === null || rawSort === '' ? 0 : Number(rawSort);
  if (!Number.isInteger(sortOrder) || sortOrder < -99999 || sortOrder > 99999) {
    throw new PreTradeReviewError(1001, '排序值必须为 -99999 到 99999 的整数');
  }

  let enabled = true;
  if (body.enabled !== undefined && body.enabled !== null) {
    if (typeof body.enabled === 'boolean') enabled = body.enabled;
    else if (body.enabled === 1 || body.enabled === '1' || body.enabled === 'true') enabled = true;
    else if (body.enabled === 0 || body.enabled === '0' || body.enabled === 'false') enabled = false;
    else throw new PreTradeReviewError(1001, 'enabled 必须为布尔值');
  }

  return { category: body.category, title, content, sortOrder, enabled };
}

/**
 * 内容每次变更都 +1 版本，使全员已读记录失效
 * 必须与内容写入同一事务，否则前端可能读到「新内容 + 旧版本」或反之
 */
async function bumpContentVersion(tx: any): Promise<number> {
  await tx
    .update(preTradeReviewMeta)
    .set({ contentVersion: sql`${preTradeReviewMeta.contentVersion} + 1` })
    .where(eq(preTradeReviewMeta.id, 1));
  const [row] = await tx
    .select({ contentVersion: preTradeReviewMeta.contentVersion })
    .from(preTradeReviewMeta)
    .where(eq(preTradeReviewMeta.id, 1))
    .limit(1);
  return Number(row?.contentVersion ?? 1);
}

/** 维护页时间统一返回北京时间字符串，避免前端拿到 UTC ISO 后再本地化出现偏差 */
const itemUpdatedAtAsString = sql<string>`DATE_FORMAT(${preTradeReviewItems.updatedAt}, '%Y-%m-%d %H:%i:%s')`;

class PreTradeReviewService {
  /**
   * 查询当前用户的复习状态
   * 时段、交易日、内容版本全部由服务端计算，不接受客户端传参，避免伪造绕过
   */
  async getStatus(userId: number): Promise<ReviewStatusDto> {
    const nowMs = Date.now();
    const parts = getBeijingParts(nowMs);
    const tradingDay = isTradingDay(parts.dateKey);
    const session = resolveReviewSession(parts.minutes);
    const db = getDb();

    // 一次取两个开关：遮罩总开关 + 11:30 自动退出独立开关
    const configRows = await db
      .select({ configKey: sysConfigs.configKey, configValue: sysConfigs.configValue })
      .from(sysConfigs)
      .where(and(
        inArray(sysConfigs.configKey, [PRE_TRADE_REVIEW_ENABLED_KEY, AUTO_LOGOUT_ENABLED_KEY]),
        isNull(sysConfigs.deletedAt),
      ));
    const configMap = new Map(configRows.map((row) => [row.configKey, row.configValue]));
    const featureEnabled = isEnabledConfigValue(configMap.get(PRE_TRADE_REVIEW_ENABLED_KEY));
    const autoLogoutEnabled = isEnabledConfigValue(configMap.get(AUTO_LOGOUT_ENABLED_KEY));

    // 为什么放在同一个事务：避免读到「版本 A + 内容 B」的中间态（维护页写入时会先改内容再 +1 版本）
    const snapshot = await db.transaction(async (tx) => {
      const [meta] = await tx
        .select({ contentVersion: preTradeReviewMeta.contentVersion })
        .from(preTradeReviewMeta)
        .where(eq(preTradeReviewMeta.id, 1))
        .limit(1);
      const contentVersion = Number(meta?.contentVersion ?? 1);
      if (!featureEnabled || !tradingDay || session === null) {
        return { contentVersion, items: [] as ReviewItemDto[], readAt: null as string | null };
      }

      const itemRows = await tx
        .select({
          id: preTradeReviewItems.id,
          category: preTradeReviewItems.category,
          title: preTradeReviewItems.title,
          content: preTradeReviewItems.content,
          sortOrder: preTradeReviewItems.sortOrder,
        })
        .from(preTradeReviewItems)
        .where(and(
          isNull(preTradeReviewItems.deletedAt),
          eq(preTradeReviewItems.enabled, true),
          or(
            eq(preTradeReviewItems.scope, 'ALL'),
            eq(preTradeReviewItems.userId, userId),
          ),
        ))
        .orderBy(asc(preTradeReviewItems.category), asc(preTradeReviewItems.sortOrder), asc(preTradeReviewItems.id));

      const [readRow] = await tx
        .select({ readAt: readAtAsString })
        .from(preTradeReviewReads)
        .where(and(
          eq(preTradeReviewReads.userId, userId),
          eq(preTradeReviewReads.tradeDate, parts.dateKey),
          eq(preTradeReviewReads.session, session),
          eq(preTradeReviewReads.contentVersion, contentVersion),
        ))
        .limit(1);

      return {
        contentVersion,
        items: itemRows as ReviewItemDto[],
        readAt: readRow?.readAt ?? null,
      };
    });

    let required = false;
    let reason: ReviewReason = null;
    let items: ReviewItemDto[] = [];

    if (!featureEnabled) {
      reason = 'FEATURE_DISABLED';
    } else if (!tradingDay) {
      reason = 'NOT_TRADING_DAY';
    } else if (!session) {
      reason = 'OUTSIDE_SESSION';
    } else if (snapshot.items.length === 0) {
      reason = 'NO_CONTENT';
    } else if (snapshot.readAt) {
      reason = 'ALREADY_READ';
    } else {
      required = true;
      items = snapshot.items;
    }

    return {
      serverNowMs: nowMs,
      serverNow: formatBeijingDateTime(nowMs),
      tradeDate: parts.dateKey,
      isTradingDay: tradingDay,
      featureEnabled,
      // 11:30 退出的允许条件：遮罩总开关 && 自动退出独立开关 && 当天为交易日（时段由前端定时器判断）
      forceLogoutEnabled: featureEnabled && autoLogoutEnabled && tradingDay,
      session,
      required,
      reason,
      contentVersion: snapshot.contentVersion,
      readAt: snapshot.readAt,
      items,
    };
  }

  /**
   * 确认已读
   * 幂等：同一 (user, tradeDate, session, contentVersion) 重复提交返回首次 readAt
   */
  async markRead(userId: number, body: any) {
    const payload = parseReadBody(body);
    const nowMs = Date.now();
    const parts = getBeijingParts(nowMs);
    const session = resolveReviewSession(parts.minutes);
    const db = getDb();

    const [config] = await db
      .select({ configValue: sysConfigs.configValue })
      .from(sysConfigs)
      .where(and(
        eq(sysConfigs.configKey, PRE_TRADE_REVIEW_ENABLED_KEY),
        isNull(sysConfigs.deletedAt),
      ))
      .limit(1);
    if (!isEnabledConfigValue(config?.configValue)) {
      throw new PreTradeReviewError(2001, '交易前复习功能已关闭，无需确认');
    }
    if (!isTradingDay(parts.dateKey)) {
      throw new PreTradeReviewError(2001, '今天不是交易日，无需复习');
    }
    if (!session) {
      throw new PreTradeReviewError(2001, '当前不在复习时段（上午 00:00-11:29，下午 13:00-14:59）');
    }
    if (payload.session !== session) {
      throw new PreTradeReviewError(2001, '复习时段已变化，请刷新后重试');
    }
    if (payload.tradeDate !== parts.dateKey) {
      throw new PreTradeReviewError(2001, '交易日已变化，请刷新后重试');
    }

    const currentVersion = await readContentVersion();
    if (payload.contentVersion !== currentVersion) {
      throw new PreTradeReviewError(2001, '复习内容已更新，请刷新后重新复习');
    }

    const readAt = formatBeijingDateTime(nowMs);
    await db
      .insert(preTradeReviewReads)
      .values({
        uuid: generateUuid(),
        userId,
        tradeDate: payload.tradeDate,
        session: payload.session,
        contentVersion: payload.contentVersion,
        // 用 SQL 参数写字符串：Drizzle 内置 datetime 会把 Date 转成 UTC，导致比北京时间早 8 小时
        readAt: sql`${readAt}`,
      })
      .onDuplicateKeyUpdate({ set: { id: sql`id` } });

    const [saved] = await db
      .select({ readAt: readAtAsString })
      .from(preTradeReviewReads)
      .where(and(
        eq(preTradeReviewReads.userId, userId),
        eq(preTradeReviewReads.tradeDate, payload.tradeDate),
        eq(preTradeReviewReads.session, payload.session),
        eq(preTradeReviewReads.contentVersion, payload.contentVersion),
      ))
      .limit(1);

    return {
      tradeDate: payload.tradeDate,
      session: payload.session,
      contentVersion: payload.contentVersion,
      readAt: saved?.readAt ?? readAt,
    };
  }

  /** 维护页列表：所有登录用户可读（ADMIN 只读，写接口在路由层拦 SUPER_ADMIN） */
  async listItems(query: ReviewItemListQuery): Promise<ReviewItemListResult> {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const keyword = String(query.keyword ?? '').trim().slice(0, 64);

    const conditions = [isNull(preTradeReviewItems.deletedAt)];
    if (query.category) conditions.push(eq(preTradeReviewItems.category, query.category));
    if (query.enabled !== undefined) conditions.push(eq(preTradeReviewItems.enabled, query.enabled));
    if (keyword) {
      conditions.push(or(
        like(preTradeReviewItems.title, `%${keyword}%`),
        like(preTradeReviewItems.content, `%${keyword}%`),
      )!);
    }
    const where = and(...conditions);
    const db = getDb();

    const [countRow] = await db
      .select({ total: sql<number>`COUNT(*)` })
      .from(preTradeReviewItems)
      .where(where);

    const list = await db
      .select({
        id: preTradeReviewItems.id,
        uuid: preTradeReviewItems.uuid,
        category: preTradeReviewItems.category,
        title: preTradeReviewItems.title,
        content: preTradeReviewItems.content,
        sortOrder: preTradeReviewItems.sortOrder,
        scope: preTradeReviewItems.scope,
        enabled: preTradeReviewItems.enabled,
        updatedAt: itemUpdatedAtAsString,
      })
      .from(preTradeReviewItems)
      .where(where)
      .orderBy(asc(preTradeReviewItems.category), asc(preTradeReviewItems.sortOrder), asc(preTradeReviewItems.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    return {
      list: list as ReviewItemAdminDto[],
      total: Number(countRow?.total ?? 0),
      page,
      pageSize,
      contentVersion: await readContentVersion(),
    };
  }

  /** 新增内容（SUPER_ADMIN） */
  async createItem(userId: number, body: any) {
    const payload = parseItemPayload(body);
    const db = getDb();
    return db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(preTradeReviewItems)
        .values({
          uuid: generateUuid(),
          ...payload,
          // v1 全员共用；scope/user_id 为按账号维度预留
          scope: 'ALL',
          createdBy: userId,
          updatedBy: userId,
        })
        .$returningId();
      const contentVersion = await bumpContentVersion(tx);
      return { id: Number(inserted.id), contentVersion };
    });
  }

  /** 修改内容（SUPER_ADMIN） */
  async updateItem(userId: number, id: number, body: any) {
    const payload = parseItemPayload(body);
    const db = getDb();
    return db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: preTradeReviewItems.id })
        .from(preTradeReviewItems)
        .where(and(eq(preTradeReviewItems.id, id), isNull(preTradeReviewItems.deletedAt)))
        .limit(1);
      if (!existing) throw new PreTradeReviewError(1005, '复习内容不存在或已删除');

      await tx
        .update(preTradeReviewItems)
        .set({ ...payload, updatedBy: userId })
        .where(eq(preTradeReviewItems.id, id));
      const contentVersion = await bumpContentVersion(tx);
      return { id, contentVersion };
    });
  }

  /** 启用/停用（SUPER_ADMIN） */
  async toggleItem(userId: number, id: number) {
    const db = getDb();
    return db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: preTradeReviewItems.id, enabled: preTradeReviewItems.enabled })
        .from(preTradeReviewItems)
        .where(and(eq(preTradeReviewItems.id, id), isNull(preTradeReviewItems.deletedAt)))
        .limit(1);
      if (!existing) throw new PreTradeReviewError(1005, '复习内容不存在或已删除');

      const enabled = !existing.enabled;
      await tx
        .update(preTradeReviewItems)
        .set({ enabled, updatedBy: userId })
        .where(eq(preTradeReviewItems.id, id));
      const contentVersion = await bumpContentVersion(tx);
      return { id, enabled, contentVersion };
    });
  }

  /** 软删除（SUPER_ADMIN）；不做物理删除，便于追溯 */
  async deleteItem(userId: number, id: number) {
    const db = getDb();
    return db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: preTradeReviewItems.id })
        .from(preTradeReviewItems)
        .where(and(eq(preTradeReviewItems.id, id), isNull(preTradeReviewItems.deletedAt)))
        .limit(1);
      if (!existing) throw new PreTradeReviewError(1005, '复习内容不存在或已删除');

      await tx
        .update(preTradeReviewItems)
        .set({ deletedAt: sql`NOW()`, deletedBy: userId })
        .where(eq(preTradeReviewItems.id, id));
      const contentVersion = await bumpContentVersion(tx);
      return { id, contentVersion };
    });
  }
}

export const preTradeReviewService = new PreTradeReviewService();
