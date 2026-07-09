/**
 * 持仓快照路由
 * 
 * 注意：所有持仓快照路由已合并到 holding.routes.ts 的同一 Hono 实例中，
 * 以避免路由冲突（GET /:stockCode 会吞掉 GET /snapshot-batches）。
 * 本文件保留仅作参考，实际路由在 holding.routes.ts 中注册。
 * 
 * @see holding.routes.ts
 */
export {};
