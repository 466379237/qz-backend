import { Hono } from 'hono';
import { getDb } from '../config/database.js';
import { success } from '../utils/response.js';
import { requireAnalytics } from '../utils/permissions.js';

/**
 * 使用分析路由
 *
 * 权限：仅 ANALYTICS_ALLOWED_USERS 白名单账号（默认 ljc,admin）
 *
 * 注意：埋点上报接口 /api/v1/track/* 是匿名的（登录页也要打点），
 *       必须是独立的一组路由，千万不要和本组混在一起。
 */

/**
 * 时区修正：MySQL 容器是 UTC（@@time_zone = SYSTEM），client_ts 存的是 UTC 时间。
 * 所有按小时/按天聚合的表达式都要 +8 小时，否则「早上 9:30 看盘」会被统计成凌晨 1:30。
 * 不要改数据库连接时区——那会让其他业务表的时间整体偏移。
 */
const LOCAL_TS = 'DATE_ADD(client_ts, INTERVAL 8 HOUR)';

/**
 * 自动事件不算「功能使用」，在功能频次里排除。
 * click 不排除：手动埋的点击就是功能使用，聚合时用 target 命名（见下面的 COALESCE）。
 * expose 排除：曝光单独算 CTR，混进来会把频次表撑爆。
 */
const AUTO_EVENTS = `('page_view','page_leave','session_start','expose','api_slow','api_error','js_error')`;

async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const pool = getDb().$client;
  const [rows] = await pool.query<any[]>(sql, params);
  return rows as T[];
}

export function registerAnalyticsRoutes(app: Hono) {
  const router = new Hono();

  // 整组路由要求 analytics:view
  router.use('*', requireAnalytics());

  /**
   * GET /api/v1/analytics/summary?days=30&scope=self
   * 一次返回 8 个块的数据；内部并行查询，个人数据量下几十毫秒。
   */
  router.get('/summary', async (c) => {
    // Hono 未声明 Variables 时 c.get 的 key 会被推成 never，这里显式断言
    const user = c.get('user' as never) as { id?: number; role?: string } | undefined;
    const rawDays = Number(c.req.query('days'));
    const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(rawDays, 90) : 30;

    // 默认只看自己；admin 勾「全部账号」时合并（仅 SUPER_ADMIN 生效）
    const allScope = c.req.query('scope') === 'all' && user?.role === 'SUPER_ADMIN';
    const uid = allScope ? null : (user?.id ?? null);
    // 带用户过滤的片段：uid 为 null 时不过滤
    const userFilter = uid != null ? ' AND user_id = ?' : '';
    const userParams = uid != null ? [uid] : [];
    const since = new Date(Date.now() - days * 86_400_000);

    try {
      const [kpiRows, heatmapRows, pageRows, eventRows, ctrRows, codeRows, periodRows, funnelRows, slowRows, errRows] =
        await Promise.all([
          // 1. KPI
          q(
            `SELECT COUNT(DISTINCT session_id) AS sessions,
                    COUNT(*) AS pageViews,
                    COALESCE(SUM(CASE WHEN event = 'page_leave' THEN duration_ms ELSE 0 END), 0) AS totalActiveMs,
                    COALESCE(SUM(CASE WHEN event = 'review_finish' THEN 1 ELSE 0 END), 0) AS reviewFinish
             FROM analytics_events
             WHERE client_ts >= ?${userFilter}`,
            [since, ...userParams],
          ),
          // 2. 时段热力图（周几 × 小时）
          q(
            `SELECT WEEKDAY(${LOCAL_TS}) AS dow, HOUR(${LOCAL_TS}) AS hr, COUNT(DISTINCT session_id) AS c
             FROM analytics_events
             WHERE event = 'page_view' AND client_ts >= ?${userFilter}
             GROUP BY dow, hr`,
            [since, ...userParams],
          ),
          // 3. 页面 Top（按总停留排序，不是按 PV）
          //    title 优先用上报时带的 page_title；老数据没带就回退成路径，
          //    前端还会再用路由 meta.title 兜底一次
          q(
            `SELECT page,
                    COALESCE(NULLIF(page_title, ''), page) AS title,
                    COUNT(*) AS pv, ROUND(AVG(duration_ms) / 1000, 1) AS avgSec,
                    ROUND(SUM(duration_ms) / 1000) AS totalSec
             FROM analytics_events
             WHERE event = 'page_leave' AND duration_ms IS NOT NULL AND client_ts >= ?${userFilter}
             GROUP BY page, title
             ORDER BY SUM(duration_ms) DESC
             LIMIT 15`,
            [since, ...userParams],
          ),
          // 4. 功能使用频次（排除自动事件；click 用 target 命名，如 review_finish）
          q(
            `SELECT COALESCE(target, event) AS name, COUNT(*) AS count, COUNT(DISTINCT session_id) AS sessions
             FROM analytics_events
             WHERE client_ts >= ? AND event NOT IN ${AUTO_EVENTS}${userFilter}
             GROUP BY name
             ORDER BY count DESC
             LIMIT 20`,
            [since, ...userParams],
          ),
          // 5. 曝光点击比
          q(
            `SELECT target,
                    SUM(event = 'expose') AS expose,
                    SUM(event = 'click') AS click
             FROM analytics_events
             WHERE client_ts >= ? AND target IS NOT NULL${userFilter}
             GROUP BY target
             HAVING expose > 0
             ORDER BY click / expose ASC`,
            [since, ...userParams],
          ),
          // 6a. 决策数据消费：看了哪些股票
          q(
            `SELECT JSON_UNQUOTE(JSON_EXTRACT(props, '$.code')) AS code, COUNT(*) AS count
             FROM analytics_events
             WHERE event = 'stock_detail_view' AND client_ts >= ?
               AND JSON_EXTRACT(props, '$.code') IS NOT NULL${userFilter}
             GROUP BY code
             ORDER BY count DESC
             LIMIT 20`,
            [since, ...userParams],
          ),
          // 6b. K 线周期偏好
          q(
            `SELECT JSON_UNQUOTE(JSON_EXTRACT(props, '$.period')) AS period, COUNT(*) AS count
             FROM analytics_events
             WHERE event = 'kline_period_switch' AND client_ts >= ?
               AND JSON_EXTRACT(props, '$.period') IS NOT NULL${userFilter}
             GROUP BY period
             ORDER BY count DESC`,
            [since, ...userParams],
          ),
          // 7. 复盘漏斗（按步骤看到达会话数）
          q(
            `SELECT JSON_UNQUOTE(JSON_EXTRACT(props, '$.step')) AS step,
                    COUNT(DISTINCT session_id) AS sessions,
                    ROUND(AVG(duration_ms) / 1000, 1) AS avgSec
             FROM analytics_events
             WHERE event = 'review_step_enter' AND client_ts >= ?
               AND JSON_EXTRACT(props, '$.step') IS NOT NULL${userFilter}
             GROUP BY step`,
            [since, ...userParams],
          ),
          // 8a. 慢接口
          q(
            `SELECT JSON_UNQUOTE(JSON_EXTRACT(props, '$.path')) AS path,
                    COUNT(*) AS count, ROUND(AVG(duration_ms)) AS avgMs, MAX(duration_ms) AS maxMs
             FROM analytics_events
             WHERE event = 'api_slow' AND client_ts >= ?${userFilter}
             GROUP BY path
             ORDER BY avgMs DESC
             LIMIT 10`,
            [since, ...userParams],
          ),
          // 8b. 前端报错
          q(
            `SELECT JSON_UNQUOTE(JSON_EXTRACT(props, '$.message')) AS message,
                    COUNT(*) AS count, MAX(client_ts) AS lastAt
             FROM analytics_events
             WHERE event = 'js_error' AND client_ts >= ?${userFilter}
             GROUP BY message
             ORDER BY count DESC
             LIMIT 10`,
            [since, ...userParams],
          ),
        ]);

      const k = kpiRows[0] ?? {};
      const sessions = Number(k.sessions ?? 0);
      const totalActiveSec = Math.round(Number(k.totalActiveMs ?? 0) / 1000);

      return c.json(
        success({
          days,
          scope: allScope ? 'all' : 'self',
          ready: true,
          kpi: {
            sessions,
            avgSessionSec: sessions > 0 ? Math.round(totalActiveSec / sessions) : 0,
            totalActiveSec,
            reviewFinish: Number(k.reviewFinish ?? 0),
            pageViews: Number(k.pageViews ?? 0),
          },
          // ECharts heatmap 的数据格式就是 [[x, y, value]]
          heatmap: heatmapRows.map((r: any) => [Number(r.dow), Number(r.hr), Number(r.c)]),
          pages: pageRows.map((r: any) => ({
            page: r.page,
            title: r.title,
            pv: Number(r.pv),
            avgSec: Number(r.avgSec ?? 0),
            totalSec: Number(r.totalSec ?? 0),
          })),
          events: eventRows.map((r: any) => ({
            event: r.name, count: Number(r.count), sessions: Number(r.sessions),
          })),
          ctr: ctrRows.map((r: any) => {
            const expose = Number(r.expose ?? 0);
            const click = Number(r.click ?? 0);
            return {
              target: r.target, expose, click,
              ctr: expose > 0 ? Math.round((click / expose) * 1000) / 10 : 0,
            };
          }),
          consumption: {
            codes: codeRows.map((r: any) => ({ code: r.code, count: Number(r.count) })),
            periods: periodRows.map((r: any) => ({ period: r.period, count: Number(r.count) })),
          },
          funnel: funnelRows.map((r: any) => ({
            step: r.step, sessions: Number(r.sessions), avgSec: Number(r.avgSec ?? 0),
          })),
          health: {
            slow: slowRows.map((r: any) => ({
              path: r.path, count: Number(r.count), avgMs: Number(r.avgMs ?? 0), maxMs: Number(r.maxMs ?? 0),
            })),
            errors: errRows.map((r: any) => ({
              message: r.message, count: Number(r.count),
              lastAt: r.lastAt ? new Date(r.lastAt).toISOString() : '',
            })),
          },
        })
      );
    } catch (error: any) {
      // 表还没建 / SQL 出错时，返回空结构而不是 500，页面降级为「待接入」
      return c.json(
        success({
          days, scope: allScope ? 'all' : 'self', ready: false,
          kpi: null, heatmap: [], pages: [], events: [], ctr: [],
          consumption: null, funnel: [], health: null,
          error: String(error?.message ?? error).slice(0, 200),
        })
      );
    }
  });

  app.route('/api/v1/analytics', router);
}
