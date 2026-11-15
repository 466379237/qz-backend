/**
 * 关注列表业务标识（watchlist.watch_tag）常量。
 * 目前仅一个标识：止损破位（复盘创建时检测到现价跌破止损价，自动转入关注并打标）。
 */
export const WATCH_TAG_STOP_LOSS_BREAK = 'STOP_LOSS_BREAK';

export const WATCH_TAG_LABELS: Record<string, string> = {
  [WATCH_TAG_STOP_LOSS_BREAK]: '止损破位',
};
