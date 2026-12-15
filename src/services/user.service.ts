import { eq, and, desc, count, like, or, ne } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { users } from '../db/schema.js';
import { hashPassword } from '../utils/crypto.js';
import { generateUuid } from '../utils/uuid.js';
import { toBeijingIso } from '../config/timezone.js';

export type UserRole = 'SUPER_ADMIN' | 'ADMIN';

/**
 * 用户管理服务 — 仅 SUPER_ADMIN 调用
 */
export class UserService {
  /** 分页查询用户列表（不含密码哈希） */
  async getList(params: {
    page?: number;
    pageSize?: number;
    keyword?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 10;
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [];
    if (params.keyword) {
      conditions.push(
        or(
          like(users.username, `%${params.keyword}%`),
          like(users.displayName, `%${params.keyword}%`),
        )
      );
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const totalResult = await db.select({ total: count() }).from(users).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select({
        id: users.id,
        uuid: users.uuid,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
        lastLoginAt: users.lastLoginAt,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .where(where)
      .orderBy(desc(users.createdAt))
      .limit(pageSize)
      .offset(offset);

    return {
      list: list.map((u) => ({
        ...u,
        lastLoginAt: toBeijingIso(u.lastLoginAt),
        createdAt: toBeijingIso(u.createdAt),
        updatedAt: toBeijingIso(u.updatedAt),
      })),
      total,
      page,
      pageSize,
    };
  }

  /** 创建用户 */
  async create(data: {
    username: string;
    password: string;
    displayName: string;
    role: UserRole;
  }) {
    const db = getDb();

    if (!['SUPER_ADMIN', 'ADMIN'].includes(data.role)) {
      throw new Error('角色无效，仅支持 SUPER_ADMIN 或 ADMIN');
    }

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, data.username))
      .limit(1);
    if (existing.length > 0) {
      throw new Error('用户名已存在');
    }

    const passwordHash = await hashPassword(data.password);
    const now = new Date();
    const result = await db.insert(users).values({
      uuid: generateUuid(),
      username: data.username,
      passwordHash,
      displayName: data.displayName,
      role: data.role,
      createdAt: now,
      updatedAt: now,
    }).$returningId();

    const insertId = result[0]?.id;
    if (!insertId) {
      throw new Error('创建用户失败');
    }
    return this.getById(insertId);
  }

  /** 按 ID 查询（不含密码） */
  async getById(id: number) {
    const db = getDb();
    const list = await db
      .select({
        id: users.id,
        uuid: users.uuid,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
        lastLoginAt: users.lastLoginAt,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);

    if (list.length === 0) return null;
    const u = list[0];
    return {
      ...u,
      lastLoginAt: toBeijingIso(u.lastLoginAt),
      createdAt: toBeijingIso(u.createdAt),
      updatedAt: toBeijingIso(u.updatedAt),
    };
  }

  /** 更新显示名 / 角色 */
  async update(id: number, data: { displayName?: string; role?: UserRole }) {
    const db = getDb();
    const existing = await this.getById(id);
    if (!existing) {
      throw new Error('用户不存在');
    }

    if (data.role && !['SUPER_ADMIN', 'ADMIN'].includes(data.role)) {
      throw new Error('角色无效，仅支持 SUPER_ADMIN 或 ADMIN');
    }

    // 若将最后一个 SUPER_ADMIN 降级，禁止
    if (data.role === 'ADMIN' && existing.role === 'SUPER_ADMIN') {
      await this.assertNotLastSuperAdmin(id);
    }

    const patch: Record<string, any> = { updatedAt: new Date() };
    if (data.displayName !== undefined) patch.displayName = data.displayName;
    if (data.role !== undefined) patch.role = data.role;

    await db.update(users).set(patch).where(eq(users.id, id));
    return this.getById(id);
  }

  /** 重置指定用户密码 */
  async resetPassword(id: number, newPassword: string) {
    const db = getDb();
    const existing = await this.getById(id);
    if (!existing) {
      throw new Error('用户不存在');
    }
    const passwordHash = await hashPassword(newPassword);
    await db
      .update(users)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(users.id, id));
    return true;
  }

  /** 删除用户 */
  async delete(id: number, operatorId: number) {
    const db = getDb();
    if (id === operatorId) {
      throw new Error('不能删除自己的账号');
    }

    const existing = await this.getById(id);
    if (!existing) {
      throw new Error('用户不存在');
    }

    if (existing.role === 'SUPER_ADMIN') {
      await this.assertNotLastSuperAdmin(id);
    }

    await db.delete(users).where(eq(users.id, id));
    return true;
  }

  /** 确保系统中至少保留一个 SUPER_ADMIN */
  private async assertNotLastSuperAdmin(excludeId: number) {
    const db = getDb();
    const result = await db
      .select({ total: count() })
      .from(users)
      .where(and(eq(users.role, 'SUPER_ADMIN'), ne(users.id, excludeId)));
    const remaining = result[0]?.total || 0;
    if (remaining < 1) {
      throw new Error('不能删除或降级系统中最后一个超级管理员');
    }
  }
}

export const userService = new UserService();
