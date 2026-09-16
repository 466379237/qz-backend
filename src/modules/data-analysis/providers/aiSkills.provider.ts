import { eq, and, isNull, like, desc, or } from 'drizzle-orm';
import { generateUuid } from '../../../utils/uuid.js';
import { getDb } from '../../../config/database.js';
import { aiSkills, aiSkillVersions } from '../../../db/schema.js';
import { logger } from '../../../utils/logger.js';
import type { SaveAiSkillDto } from '../../../types/index.js';

/**
 * AI 技能服务 — CRUD + 版本管理
 * 版本策略：
 *  - 新增：主表 version=1，同时写入 v1 版本快照
 *  - 编辑：主表内容更新，version+1，写入新版本快照（保留旧版本）
 *  - 回滚：将指定版本快照覆盖主表，version+1，写入 changeNote=「回滚自 vX」的新版本快照（旧版本保留，可反复回滚）
 *  - 启停/删除：不产生版本；软删除时保留全部版本记录
 */
export class AiSkillsService {
  /**
   * 查询技能列表（未软删除），支持分类筛选与关键词
   */
  async getList(params: { category?: string; keyword?: string }) {
    const db = getDb();
    const conditions = [isNull(aiSkills.deletedAt)];

    if (params.category) {
      conditions.push(eq(aiSkills.category, params.category));
    }
    if (params.keyword) {
      const kw = `%${params.keyword}%`;
      conditions.push(
        or(
          like(aiSkills.skillName, kw),
          like(aiSkills.skillKey, kw),
          like(aiSkills.description, kw),
        ) as any
      );
    }

    return db
      .select()
      .from(aiSkills)
      .where(and(...conditions))
      .orderBy(aiSkills.createdAt);
  }

  /**
   * 新增技能：version=1 + 写入 v1 版本快照
   */
  async create(data: SaveAiSkillDto) {
    const db = getDb();
    const result = await db
      .insert(aiSkills)
      .values({
        uuid: generateUuid(),
        skillKey: data.skillKey!,
        skillName: data.skillName!,
        description: data.description || null,
        category: data.category || 'general',
        path: data.path || null,
        content: data.content || null,
        version: 1,
        enabled: data.enabled !== undefined ? data.enabled : true,
      })
      .$returningId();

    const skillId = result[0]?.id;
    await this.insertVersion(skillId, {
      version: 1,
      skillKey: data.skillKey!,
      skillName: data.skillName!,
      description: data.description || null,
      category: data.category || 'general',
      path: data.path || null,
      content: data.content || null,
      changeNote: data.changeNote || '初始版本',
    });

    logger.info(`AI 技能已创建: id=${skillId}, skillKey=${data.skillKey}, version=1`);
    return this.getById(skillId);
  }

  /**
   * 更新技能：内容覆盖主表 + version+1 + 写入新版本快照
   * 说明：skillKey 创建后不可变更（作为版本串联标识），更新时忽略其变更
   */
  async update(id: number, data: SaveAiSkillDto) {
    const db = getDb();
    const skill = await this.getById(id);
    if (!skill) throw new Error('AI 技能不存在');

    const nextVersion = Number(skill.version) + 1;
    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.skillName !== undefined) updateData.skillName = data.skillName;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.category !== undefined) updateData.category = data.category;
    if (data.path !== undefined) updateData.path = data.path;
    if (data.content !== undefined) updateData.content = data.content;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    updateData.version = nextVersion;

    await db.update(aiSkills).set(updateData).where(eq(aiSkills.id, id));

    // 写入新版本快照（保留旧版本）
    await this.insertVersion(id, {
      version: nextVersion,
      skillKey: skill.skillKey,
      skillName: (data.skillName !== undefined ? data.skillName : skill.skillName)!,
      description: data.description !== undefined ? data.description : skill.description,
      category: (data.category !== undefined ? data.category : skill.category)!,
      path: data.path !== undefined ? data.path : skill.path,
      content: data.content !== undefined ? data.content : skill.content,
      changeNote: data.changeNote || null,
    });

    logger.info(`AI 技能已更新: id=${id}, version=${skill.version} -> ${nextVersion}`);
    return this.getById(id);
  }

  /**
   * 切换启用状态（不产生版本）
   */
  async toggleEnabled(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(aiSkills)
      .where(and(eq(aiSkills.id, id), isNull(aiSkills.deletedAt)))
      .limit(1);
    if (!result[0]) return null;
    const newEnabled = !result[0].enabled;
    await db
      .update(aiSkills)
      .set({ enabled: newEnabled, updatedAt: new Date() })
      .where(eq(aiSkills.id, id));
    return newEnabled;
  }

  /**
   * 软删除技能（保留全部版本记录）
   */
  async delete(id: number) {
    const db = getDb();
    await db
      .update(aiSkills)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(aiSkills.id, id));
    logger.info(`AI 技能已删除（软删除）: id=${id}`);
  }

  /**
   * 历史版本列表（按版本号倒序，含当前版本）
   */
  async getVersions(skillId: number) {
    const db = getDb();
    return db
      .select()
      .from(aiSkillVersions)
      .where(eq(aiSkillVersions.skillId, skillId))
      .orderBy(desc(aiSkillVersions.version));
  }

  /**
   * 回滚到指定版本：目标版本内容覆盖主表 + version+1 + 写入新版本快照（changeNote=回滚自 vX）
   */
  async rollback(skillId: number, version: number) {
    const db = getDb();
    const skill = await this.getById(skillId);
    if (!skill) throw new Error('AI 技能不存在');

    // 目标版本快照
    const target = await db
      .select()
      .from(aiSkillVersions)
      .where(and(eq(aiSkillVersions.skillId, skillId), eq(aiSkillVersions.version, version)))
      .limit(1);
    if (!target[0]) throw new Error(`版本 v${version} 不存在`);

    const nextVersion = Number(skill.version) + 1;
    // 覆盖主表内容（skillKey 不变）
    await db
      .update(aiSkills)
      .set({
        skillName: target[0].skillName,
        description: target[0].description,
        category: target[0].category,
        path: target[0].path,
        content: target[0].content,
        version: nextVersion,
        updatedAt: new Date(),
      })
      .where(eq(aiSkills.id, skillId));

    // 写入回滚产生的新版本快照（内容 = 目标版本内容）
    await this.insertVersion(skillId, {
      version: nextVersion,
      skillKey: skill.skillKey,
      skillName: target[0].skillName,
      description: target[0].description,
      category: target[0].category,
      path: target[0].path,
      content: target[0].content,
      changeNote: `回滚自 v${version}`,
    });

    logger.info(`AI 技能已回滚: id=${skillId}, v${version} -> v${nextVersion}`);
    return this.getById(skillId);
  }

  /**
   * 按 id 查询技能（未软删除）
   */
  async getById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(aiSkills)
      .where(and(eq(aiSkills.id, id), isNull(aiSkills.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 写入一条版本快照（私有）
   */
  private async insertVersion(
    skillId: number,
    data: {
      version: number;
      skillKey: string;
      skillName: string;
      description: string | null;
      category: string;
      path: string | null;
      content: string | null;
      changeNote: string | null;
    }
  ) {
    const db = getDb();
    await db.insert(aiSkillVersions).values({
      uuid: generateUuid(),
      skillId,
      version: data.version,
      skillKey: data.skillKey,
      skillName: data.skillName,
      description: data.description,
      category: data.category,
      path: data.path,
      content: data.content,
      changeNote: data.changeNote,
    });
  }
}

export const aiSkillsService = new AiSkillsService();
