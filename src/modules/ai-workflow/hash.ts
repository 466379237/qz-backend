import { createHash } from 'node:crypto';
import type { WorkflowDefinition } from './types.js';

/**
 * definition 的稳定序列化与哈希（编辑器保存草稿 / 基线快照共用同一口径）
 *
 * 为什么单独抽文件：草稿版本去重、发布比对、C-A 基线快照都需要「同一张图 → 同一个 hash」，
 * 若各写一份实现，字段顺序或空值处理只要有一处不同就会得到不同 hash，排查成本极高。
 */

/** 递归按 key 排序，保证同样的图得到同样的 hash */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** definition 稳定哈希（sha256 of sorted-keys JSON） */
export function hashDefinition(definition: WorkflowDefinition): string {
  return createHash('sha256').update(stableStringify(definition)).digest('hex');
}
