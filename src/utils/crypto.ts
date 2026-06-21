import { createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';

/**
 * hash 工具 + 密码工具
 */

const SALT_ROUNDS = 10;

/**
 * 计算 SHA256 哈希
 * 用于短信内容幂等去重
 * @param senderPhone 发送方号码
 * @param smsTime 短信时间
 * @param smsContent 短信内容
 * @returns SHA256 哈希字符串
 */
export function computeContentHash(senderPhone: string, smsTime: string, smsContent: string): string {
  const raw = `${senderPhone}|${smsTime}|${smsContent}`;
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * bcrypt 密码哈希
 * @param password 明文密码
 * @returns 哈希后的密码
 */
export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

/**
 * bcrypt 密码比对
 * @param password 明文密码
 * @param hash 哈希后的密码
 * @returns 是否匹配
 */
export async function comparePassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}
