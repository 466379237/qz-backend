import { and, eq, isNull, inArray } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { conceptBoards, investmentEventSectorAliases } from '../db/schema.js';
import type { InvestmentEventImpactSector } from '../types/index.js';

/** 板块主数据/评分公共数据挂 SYSTEM_USER_ID=0 */
export const EVENT_SECTOR_SYSTEM_USER_ID = 0;

/** 板块名称归一化：去空白与常见标点、转小写 */
export function normalizeSectorName(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s，。：；、·!！?？"'“”‘’（）()\[\]【】\-－—–_/\\]+/g, '');
}

interface BoardRow {
  id: number;
  name: string;
  boardCode: string | null;
}

/**
 * 事件板块标准化（只读）
 * 顺序：BK 代码精确 → 标准名称 → 别名 → 保留 AI 原始名
 */
export class InvestmentEventSectorService {
  private async loadBoards(): Promise<BoardRow[]> {
    const db = getDb();
    const rows = await db
      .select({ id: conceptBoards.id, name: conceptBoards.name, boardCode: conceptBoards.boardCode })
      .from(conceptBoards)
      .where(and(eq(conceptBoards.userId, EVENT_SECTOR_SYSTEM_USER_ID), isNull(conceptBoards.deletedAt)));
    return rows.map((r) => ({ id: Number(r.id), name: String(r.name || ''), boardCode: r.boardCode ? String(r.boardCode).trim() : null }));
  }

  private async loadAliases(userId: number) {
    const db = getDb();
    const ids = Array.from(new Set([EVENT_SECTOR_SYSTEM_USER_ID, Number(userId) || 0]));
    const rows = await db
      .select()
      .from(investmentEventSectorAliases)
      .where(inArray(investmentEventSectorAliases.userId, ids));
    return rows;
  }

  async resolveSectors(
    userId: number,
    rawSectors: InvestmentEventImpactSector[],
  ): Promise<InvestmentEventImpactSector[]> {
    if (!rawSectors.length) return [];
    let boards: BoardRow[] = [];
    let aliases: Array<{ userId: number; aliasName: string; normalizedAlias: string; sectorCode: string | null; sectorName: string }> = [];
    try {
      [boards, aliases] = await Promise.all([this.loadBoards(), this.loadAliases(userId)]);
    } catch {
      // 板块主数据读取失败时保留 AI 原始名，不阻断分析保存
      return rawSectors.map((s) => ({ ...s, matchSource: s.matchSource || 'AI' }));
    }
    const byCode = new Map<string, BoardRow>();
    const byNormName = new Map<string, BoardRow>();
    for (const b of boards) {
      if (b.boardCode) byCode.set(b.boardCode.toUpperCase(), b);
      const norm = normalizeSectorName(b.name);
      if (norm && !byNormName.has(norm)) byNormName.set(norm, b);
    }
    const aliasMap = new Map<string, { sectorCode: string | null; sectorName: string }>();
    // 用户别名优先覆盖公共别名
    for (const a of aliases.sort((x, y) => Number(x.userId === EVENT_SECTOR_SYSTEM_USER_ID) - Number(y.userId === EVENT_SECTOR_SYSTEM_USER_ID))) {
      const key = String(a.normalizedAlias || normalizeSectorName(a.aliasName));
      if (key) aliasMap.set(key, { sectorCode: a.sectorCode || null, sectorName: String(a.sectorName || '') });
    }

    return rawSectors.map((s) => {
      const rawName = String(s.rawName || s.sectorName || '').trim();
      const candidateName = String(s.sectorName || s.rawName || '').trim();
      const inputCode = String(s.sectorCode || '').trim();
      const codeUpper = inputCode.toUpperCase();
      if (codeUpper && byCode.has(codeUpper)) {
        const b = byCode.get(codeUpper)!;
        return { ...s, rawName: rawName || b.name, sectorCode: b.boardCode, sectorName: b.name, matchSource: 'EXACT_CODE' as const };
      }
      const norm = normalizeSectorName(candidateName || rawName);
      if (norm && byNormName.has(norm)) {
        const b = byNormName.get(norm)!;
        return { ...s, rawName: rawName || b.name, sectorCode: b.boardCode, sectorName: b.name, matchSource: 'EXACT_NAME' as const };
      }
      if (norm && aliasMap.has(norm)) {
        const a = aliasMap.get(norm)!;
        const board = a.sectorCode ? byCode.get(String(a.sectorCode).toUpperCase()) : null;
        return {
          ...s,
          rawName: rawName || candidateName,
          sectorCode: board?.boardCode ?? a.sectorCode ?? null,
          sectorName: board?.name || a.sectorName || candidateName,
          matchSource: 'ALIAS' as const,
        };
      }
      return {
        ...s,
        rawName: rawName || candidateName,
        sectorCode: null,
        sectorName: candidateName || rawName,
        matchSource: 'AI' as const,
      };
    });
  }
}

export const investmentEventSectorService = new InvestmentEventSectorService();
