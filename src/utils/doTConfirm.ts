/**
 * 价格类条件「连续样本确认」门闩（方案 10.3 降噪）
 *
 * 为什么需要：单 tick 的买卖盘跳动会让价格在阈值附近来回穿越，
 * 边沿触发直接下发会产生大量「刚提醒就反向」的噪声；要求同一条件
 * 连续 2 个有效样本都成立才放行，用最小延迟换取可用的信号质量。
 *
 * 状态放在进程内存：重启即清零，最坏情况只是首条提醒晚一个 tick；
 * 超过 3 分钟没有再次成立视为条件中断，避免两个孤立样本被拼成「连续」。
 * 时间类条件（如尾盘未完成决策）不经过本门闩，由调用方直接判定。
 */
const CONFIRM_SAMPLES = 2;
const CONFIRM_RESET_MS = 3 * 60 * 1000;

const state = new Map<string, { count: number; lastAt: number }>();

/** 条件成立时调用：返回 true 表示已累计到连续样本数，可以下发提醒 */
export function confirmSample(key: string, nowMs: number): boolean {
  const prev = state.get(key);
  const count = prev && nowMs - prev.lastAt <= CONFIRM_RESET_MS ? prev.count + 1 : 1;
  state.set(key, { count, lastAt: nowMs });
  return count >= CONFIRM_SAMPLES;
}

/** 条件不成立时调用：清空该条件的累计，重新计数 */
export function resetSample(key: string): void {
  state.delete(key);
}

/** 仅供测试/脚本使用：清空全部累计，保证用例之间互不影响 */
export function clearConfirmSamples(): void {
  state.clear();
}
