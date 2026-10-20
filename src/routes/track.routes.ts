import { Hono, Context } from 'hono';
import { sql, eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { getDb } from '../config/database.js';
import { analyticsEvents, sysConfigs } from '../db/schema.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { CONFIG } from '../config/index.js';

/** 埋点总开关的配置键（对应「常用设置 → 使用分析埋点」） */
const ANALYTICS_ENABLED_KEY = 'analytics_enabled';

/**
 * 读取埋点总开关。
 *
 * 每次请求查一次库（个人系统 QPS 极低，不做进程内缓存）：
 * 缓存会让「在常用设置里关掉」要等重启才生效，体验不可接受。
 * 配置缺失时默认开启，避免迁移没跑导致埋点静默失效。
 */
async function isAnalyticsEnabled(): Promise<boolean> {
  try {
    const rows = await getDb()
      .select({ configValue: sysConfigs.configValue, enabled: sysConfigs.enabled })
      .from(sysConfigs)
      .where(eq(sysConfigs.configKey, ANALYTICS_ENABLED_KEY))
      .limit(1);
    if (rows.length === 0) return true;
    return rows[0].enabled && String(rows[0].configValue) === '1';
  } catch {
    return true;   // 查库异常不阻断埋点
  }
}

/**
 * 前端埋点上报路由（匿名可访问）
 *
 * 注意：本组路由必须挂在 authMiddleware 白名单里（/api/v1/track/batch），
 * 因为登录页也要打点，未登录时不应该 401。
 *
 * 与 /api/v1/analytics（requireAnalytics）是两组，千万不要合并：
 *   上报 = 匿名写；报表 = 白名单读。
 */

/** 单次上报条数上限（前端批量 20 条，留出余量） */
const MAX_ITEMS = 50;

/**
 * 可选鉴权：有有效 token 就取 userId，没有或过期就当作匿名。
 *
 * 为什么不用 c.get('user')：本路由在 authMiddleware 白名单里，白名单分支
 * 直接 next()，既不解析 token 也不注入 user，所以拿不到 userId。
 * 上报接口又不能强制登录（登录页也要打点），只能自己解一次。
 */
function resolveUserId(c: Context): number | null {
  const auth = c.req.header('Authorization');
  if (!auth || !auth.startsWith('Bearer ')) return null;
  try {
    const payload = jwt.verify(auth.slice(7), CONFIG.jwtSecret) as { userId?: number };
    return typeof payload.userId === 'number' ? payload.userId : null;
  } catch {
    return null;   // 过期 / 伪造 token 一律降级为匿名，绝不阻断上报
  }
}

function clip(value: unknown, max: number): string | null {
  if (value == null) return null;
  const s = String(value);
  return s ? s.slice(0, max) : null;
}

export function registerTrackRoutes(app: Hono) {
  const router = new Hono();

  /**
   * GET /api/v1/track/config
   * 前端启动时拉一次，决定是否采集。匿名可访问（登录页也要判断）。
   */
  router.get('/config', async (c) => {
    return c.json(success({ enabled: await isAnalyticsEnabled() }));
  });

  /**
   * POST /api/v1/track/batch
   * body: { sessionId: string, items: TrackItem[] }
   */
  router.post('/batch', async (c) => {
    // 总开关关闭时直接丢弃（前端可能还有离线队列在补发）
    if (!(await isAnalyticsEnabled())) {
      return c.json(success({ accepted: 0, disabled: true }));
    }

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(fail(1001, '请求体格式错误'));
    }

    const items = body?.items;
    if (!Array.isArray(items) || items.length === 0) {
      return c.json(success({ accepted: 0 }));
    }

    // 匿名时可无 user；有 token 时手动解出（白名单分支不会注入 c.get('user')）
    const userId = resolveUserId(c);
    const ua = clip(c.req.header('user-agent'), 255);
    const env = process.env.NODE_ENV === 'production' ? 'prod' : 'dev';
    const sessionId = clip(body?.sessionId, 36) ?? 'unknown';

    const rows = items.slice(0, MAX_ITEMS).flatMap((it: any) => {
      const event = clip(it?.event, 48);
      const eventId = clip(it?.eventId, 36);
      if (!event || !eventId) return [];   // 缺关键字段的脏数据直接丢弃

      const ts = Number(it?.clientTs);
      return [{
        eventId,
        userId,
        sessionId,
        event,
        page: clip(it?.page, 128),
        pageTitle: clip(it?.pageTitle, 64),
        target: clip(it?.target, 64),
        durationMs: Number.isFinite(Number(it?.durationMs))
          ? Math.max(0, Math.round(Number(it.durationMs)))
          : null,
        props: it?.props && typeof it.props === 'object' ? it.props : {},
        ua,
        screen: clip((it?.props as any)?.screen, 24),
        env,
        // 前端时间不可信：超出合理区间就用服务端时间兜底（防脏数据把报表拉到 1970 或 2099）
        clientTs: Number.isFinite(ts) && Math.abs(Date.now() - ts) < 7 * 24 * 3600 * 1000
          ? new Date(ts)
          : new Date(),
      }];
    });

    if (rows.length === 0) {
      return c.json(success({ accepted: 0 }));
    }

    try {
      // 幂等：event_id 冲突时把字段指回自身（等于不改），重复上报不会重复计数
      await getDb()
        .insert(analyticsEvents)
        .values(rows)
        .onDuplicateKeyUpdate({ set: { eventId: sql`event_id` } });

      return c.json(success({ accepted: rows.length }));
    } catch (error: any) {
      // 埋点失败绝不能影响业务，只记日志并返回 200，避免前端重试风暴
      logger.error(`[TRACK] 埋点写入失败: ${error.message}`);
      return c.json(success({ accepted: 0 }));
    }
  });

  app.route('/api/v1/track', router);
}
