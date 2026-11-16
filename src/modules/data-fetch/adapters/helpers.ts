/**
 * 单源适配器公共小工具
 *
 * 只放「与具体源无关」的逻辑：重试、错误文案、成交量文案。
 * 不放任何业务解析，避免把源差异又收回到一个公共文件里。
 */

/** 统一默认超时（毫秒），与 sources.ts 的 L2/L3 默认值一致 */
export const DEFAULT_SOURCE_TIMEOUT_MS = 8000;

/** 把未知错误转成可读文案 */
export function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? '未知错误');
}

/**
 * 按源级 retry 次数重试
 * 约定：retry = 额外尝试次数（0 表示只请求一次），与 sources.ts 的 retry 语义一致
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  retry: number | undefined,
): Promise<T> {
  const totalAttempts = Math.max(1, Number(retry ?? 0) + 1);
  let lastError: unknown;
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt >= totalAttempts) break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? '请求失败'));
}

/** 成交量文案（1 万手 = 100 万股），与既有行情展示口径一致 */
export function formatVolumeText(volumeShares: number): string {
  if (!Number.isFinite(volumeShares) || volumeShares <= 0) return '';
  if (volumeShares >= 1_000_000) {
    return `${(volumeShares / 1_000_000).toFixed(2)}万手`;
  }
  if (volumeShares >= 100) {
    return `${(volumeShares / 100).toFixed(0)}手`;
  }
  return `${volumeShares}股`;
}
