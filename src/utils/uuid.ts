import { randomUUID } from 'node:crypto';

/**
 * 生成 UUID v4 字符串
 * 用于所有表的新增记录的业务标识
 */
export function generateUuid(): string {
  return randomUUID();
}
