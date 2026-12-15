import axios from 'axios';
import { and, desc, eq, isNull, like, or, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { ragChunks, ragConfigs, ragDocuments } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { startLlmCall } from './llmCallLog.service.js';
import type { SaveRagConfigDto } from '../types/index.js';

/**
 * RAG 个人知识库服务
 *
 * 设计口径：
 *   1) embedding 走 OpenAI 兼容协议（POST {baseUrl}/embeddings），配置由「数据库管理」页面维护；
 *   2) 向量以 JSON number[] 存在 rag_chunks.embedding，检索在应用层算余弦，不引入外部向量库；
 *   3) 文档按 userId 隔离，软删除；分块随文档删除物理清理；
 *   4) 入库失败（如端点不支持 /embeddings）仍落一条 status=FAILED 的文档行，便于用户定位配置问题。
 */

/** 默认 OpenAI 兼容基址（阿里云 MaaS 专属部署端点，页面可改） */
export const DEFAULT_RAG_BASE_URL = 'https://llm-xm6rkzrkfbcdcer4.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';

/** 单块目标长度 / 最小长度 / 相邻重叠 / 单文档最大分块数 */
const MAX_CHUNK_CHARS = 600;
const MIN_CHUNK_CHARS = 80;
const CHUNK_OVERLAP_CHARS = 80;
const MAX_CHUNKS_PER_DOC = 500;
/** 单文档正文上限（字符） */
const MAX_DOC_CHARS = 100000;
/** 每次 embedding 请求的最大文本条数（阿里云 compatible-mode 上限 10） */
const EMBED_BATCH_SIZE = 10;
/** 检索扫描分块上限（个人知识量级兜底） */
const MAX_SCAN_CHUNKS = 5000;
/** 工具返回的片段最大长度 */
const TOOL_CONTENT_LIMIT = 800;

/** 业务异常：code 由控制器映射为 fail(code, message) */
export class RagError extends Error {
  code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'RagError';
    this.code = code;
  }
}

/** 配置视图（Key 只返回掩码） */
export interface RagConfigView {
  baseUrl: string;
  embeddingModel: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  timeout: number;
}

export interface RagDocumentView {
  id: number;
  uuid: string;
  title: string;
  sourceType: string;
  fileName: string | null;
  charCount: number;
  chunkCount: number;
  status: string;
  errorMessage: string | null;
  embeddingModel: string | null;
  createdAt: Date;
}

export interface RagSearchItem {
  documentId: number;
  title: string;
  chunkIndex: number;
  content: string;
  score: number;
}

export interface RagSearchResult {
  items: RagSearchItem[];
  total: number;
  model: string;
}

/** 内部使用的完整配置（含明文 Key） */
interface RagConfigInternal {
  baseUrl: string;
  embeddingModel: string;
  apiKey: string;
  timeout: number;
}

/** API Key 脱敏：前 6 位 + 掩码 */
function maskApiKey(apiKey: string): string {
  if (!apiKey) return '';
  if (apiKey.length <= 6) return '******';
  return `${apiKey.slice(0, 6)}******`;
}

/** 去掉基址尾部斜杠，避免拼出双斜杠 */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

/** 文本归一化：去 BOM、统一换行、压缩多余空行 */
function normalizeText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 按语义边界切块
 * 先按空行切段，单段超长再按句末标点累积；小块并入上一块，相邻块保留重叠，避免语义被切断
 */
export function chunkText(raw: string): string[] {
  const text = normalizeText(raw);
  if (!text) return [];

  const paragraphs = text.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean);
  const chunks: string[] = [];

  for (const paragraph of paragraphs) {
    if (paragraph.length <= MAX_CHUNK_CHARS) {
      chunks.push(paragraph);
      continue;
    }
    // 超长段落：按句末标点切句后累积，保留句内完整语义
    const sentences = paragraph.split(/(?<=[。！？!?；;])|\n/).map((item) => item.trim()).filter(Boolean);
    let buffer = '';
    for (const sentence of sentences) {
      if (buffer && buffer.length + sentence.length > MAX_CHUNK_CHARS) {
        chunks.push(buffer);
        buffer = buffer.slice(-CHUNK_OVERLAP_CHARS) + sentence;
      } else {
        buffer += sentence;
      }
      // 单句本身超长时硬切，避免整段无法落块
      while (buffer.length > MAX_CHUNK_CHARS) {
        chunks.push(buffer.slice(0, MAX_CHUNK_CHARS));
        buffer = buffer.slice(MAX_CHUNK_CHARS - CHUNK_OVERLAP_CHARS);
      }
    }
    if (buffer) chunks.push(buffer);
  }

  // 小块并入上一块，减少碎片
  const merged: string[] = [];
  for (const chunk of chunks) {
    const prev = merged[merged.length - 1];
    if (prev && (chunk.length < MIN_CHUNK_CHARS || prev.length < MIN_CHUNK_CHARS) && prev.length + chunk.length <= MAX_CHUNK_CHARS) {
      merged[merged.length - 1] = `${prev}\n${chunk}`;
    } else {
      merged.push(chunk);
    }
  }
  return merged;
}

/** 余弦相似度（维度不一致按 0 处理，防止换模型后脏向量影响排序） */
function cosine(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}

/** embedding 接口异常转为可读文案：带上 HTTP 状态与厂商 message */
function toEmbeddingErrorText(error: any): string {
  const status = error?.response?.status;
  const providerMessage =
    error?.response?.data?.error?.message
    || error?.response?.data?.message
    || error?.message
    || '未知错误';
  return status ? `HTTP ${status} - ${providerMessage}` : String(providerMessage);
}

export const ragService = {
  /** 读取配置视图（无记录时返回默认基址，便于页面预填） */
  async getConfig(): Promise<RagConfigView> {
    const db = getDb();
    const rows = await db.select().from(ragConfigs).limit(1);
    if (!rows[0]) {
      return {
        baseUrl: DEFAULT_RAG_BASE_URL,
        embeddingModel: '',
        apiKeyMasked: '',
        hasApiKey: false,
        timeout: 30000,
      };
    }
    const row = rows[0];
    return {
      baseUrl: row.baseUrl,
      embeddingModel: row.embeddingModel,
      apiKeyMasked: maskApiKey(row.apiKey),
      hasApiKey: !!row.apiKey,
      timeout: row.timeout,
    };
  },

  /** 读取完整配置（含明文 Key，仅服务内部使用） */
  async getConfigInternal(): Promise<RagConfigInternal> {
    const db = getDb();
    const rows = await db.select().from(ragConfigs).limit(1);
    const row = rows[0];
    return {
      baseUrl: row?.baseUrl || DEFAULT_RAG_BASE_URL,
      embeddingModel: row?.embeddingModel || '',
      apiKey: row?.apiKey || '',
      timeout: row?.timeout || 30000,
    };
  },

  /** 保存配置：单行 upsert；apiKey 留空表示不修改 */
  async saveConfig(data: SaveRagConfigDto): Promise<RagConfigView> {
    const db = getDb();
    const baseUrl = normalizeBaseUrl(String(data.baseUrl ?? ''));
    const embeddingModel = String(data.embeddingModel ?? '').trim();
    const timeout = Number(data.timeout ?? 30000);

    if (!/^https?:\/\//i.test(baseUrl)) throw new RagError(1001, 'API 地址必须以 http:// 或 https:// 开头');
    if (!embeddingModel) throw new RagError(1001, 'embedding 模型名不能为空');
    if (!Number.isFinite(timeout) || timeout < 1000 || timeout > 120000) {
      throw new RagError(1001, '超时时间必须在 1000 ~ 120000 毫秒之间');
    }

    const rows = await db.select().from(ragConfigs).limit(1);
    if (rows[0]) {
      const updateData: Record<string, any> = {
        baseUrl,
        embeddingModel,
        timeout,
        updatedAt: new Date(),
      };
      // 留空表示保持原 Key 不变（与 ai_models 口径一致）
      if (data.apiKey) updateData.apiKey = data.apiKey;
      await db.update(ragConfigs).set(updateData).where(eq(ragConfigs.id, rows[0].id));
    } else {
      await db.insert(ragConfigs).values({
        uuid: generateUuid(),
        baseUrl,
        embeddingModel,
        apiKey: data.apiKey || '',
        timeout,
      });
    }
    logger.info(`RAG 配置已保存: baseUrl=${baseUrl}, model=${embeddingModel}`);
    return this.getConfig();
  },

  /**
   * 连通性测试：用探针文本真实调用一次 /embeddings
   * 允许传入草稿值（baseUrl / embeddingModel / apiKey），未传则回退已保存配置
   */
  async testConfig(draft?: SaveRagConfigDto): Promise<{ model: string; dimension: number; latencyMs: number }> {
    const saved = await this.getConfigInternal();
    const baseUrl = normalizeBaseUrl(String(draft?.baseUrl || saved.baseUrl));
    const model = String(draft?.embeddingModel || saved.embeddingModel || '').trim();
    const apiKey = String(draft?.apiKey || saved.apiKey || '');
    const timeout = Number(draft?.timeout || saved.timeout);

    if (!model) throw new RagError(1001, '请先填写 embedding 模型名');
    if (!apiKey) throw new RagError(1001, '请先填写 API Key');

    const startedAt = Date.now();
    const vectors = await this.requestEmbeddings(['rag 连接测试'], { baseUrl, embeddingModel: model, apiKey, timeout });
    return { model, dimension: vectors[0]?.length ?? 0, latencyMs: Date.now() - startedAt };
  },

  /** 调用 OpenAI 兼容 embedding 接口，返回与入参顺序一致的向量数组 */
  async requestEmbeddings(
    texts: string[],
    config: RagConfigInternal,
  ): Promise<number[][]> {
    const url = `${normalizeBaseUrl(config.baseUrl)}/embeddings`;
    const totalChars = texts.reduce((sum, text) => sum + String(text ?? '').length, 0);
    const log = startLlmCall({
      scene: 'RAG_EMBED',
      requestType: 'EMBEDDING',
      model: config.embeddingModel,
      apiUrl: url,
      // 只记条数与总字符数，避免把整段知识库正文落进日志
      request: { model: config.embeddingModel, textCount: texts.length, totalChars },
    });
    let response: any;
    try {
      response = await axios.post(
        url,
        { model: config.embeddingModel, input: texts },
        {
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: config.timeout,
        },
      );
      log.success({ httpStatus: response.status });
    } catch (error: any) {
      log.failure(error);
      logger.warn(`[rag] embedding 调用失败: ${toEmbeddingErrorText(error)}`);
      throw new RagError(1001, `embedding 调用失败：${toEmbeddingErrorText(error)}`);
    }

    const data = response?.data?.data;
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw new RagError(1001, 'embedding 返回结构异常（缺少 data 数组或条数不匹配）');
    }
    // 部分厂商返回顺序不保证，按 index 排序后再取值
    const sorted = [...data].sort((a: any, b: any) => Number(a?.index ?? 0) - Number(b?.index ?? 0));
    return sorted.map((item: any) => {
      const vector = item?.embedding;
      if (!Array.isArray(vector) || !vector.length) {
        throw new RagError(1001, 'embedding 返回向量为空');
      }
      return vector.map((value: any) => Number(value));
    });
  },

  /** 批量生成向量（每批 10 条串行，避免触发厂商限流） */
  async embedTexts(texts: string[], config: RagConfigInternal): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
      const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
      const batchVectors = await this.requestEmbeddings(batch, config);
      vectors.push(...batchVectors);
    }
    return vectors;
  },

  /**
   * 入库：切块 → 向量化 → 落库
   * 向量化失败时仍写入 FAILED 文档行（不含分块），便于页面展示失败原因
   */
  async ingest(userId: number, input: {
    title: string;
    content: string;
    sourceType: 'TEXT' | 'FILE';
    fileName?: string;
  }): Promise<RagDocumentView> {
    const title = String(input.title ?? '').trim().slice(0, 128);
    if (!title) throw new RagError(1001, '标题不能为空');

    const content = normalizeText(String(input.content ?? ''));
    if (!content) throw new RagError(1001, '正文内容为空');
    if (content.length > MAX_DOC_CHARS) {
      throw new RagError(1001, `正文过长（${content.length} 字），请拆分为多篇，单篇上限 ${MAX_DOC_CHARS} 字`);
    }

    const chunks = chunkText(content);
    if (!chunks.length) throw new RagError(1001, '正文无法切块，请检查内容');
    if (chunks.length > MAX_CHUNKS_PER_DOC) {
      throw new RagError(1001, `分块数超限（${chunks.length}），请拆分为多篇，单篇上限 ${MAX_CHUNKS_PER_DOC} 块`);
    }

    const config = await this.getConfigInternal();
    if (!config.embeddingModel) throw new RagError(1001, '请先在页面上方保存 RAG 配置（embedding 模型名必填）');
    if (!config.apiKey) throw new RagError(1001, '请先在页面上方填写 API Key');

    const db = getDb();
    let vectors: number[][];
    try {
      vectors = await this.embedTexts(chunks, config);
    } catch (error: any) {
      // 失败也留痕：用户能在列表里看到失败原因，而不是只收到一个弹窗
      const errorMessage = String(error?.message || '向量化失败').slice(0, 500);
      const [docId] = await db.insert(ragDocuments).values({
        uuid: generateUuid(),
        userId,
        title,
        sourceType: input.sourceType,
        fileName: input.fileName || null,
        charCount: content.length,
        chunkCount: 0,
        status: 'FAILED',
        errorMessage,
        embeddingModel: config.embeddingModel,
      }).$returningId();
      logger.warn(`[rag] 文档向量化失败: docId=${docId?.id}, ${errorMessage}`);
      throw new RagError(1001, `${errorMessage}（该文档已在列表中标记失败）`);
    }

    const docId = await db.transaction(async (tx) => {
      const [inserted] = await tx.insert(ragDocuments).values({
        uuid: generateUuid(),
        userId,
        title,
        sourceType: input.sourceType,
        fileName: input.fileName || null,
        charCount: content.length,
        chunkCount: chunks.length,
        status: 'READY',
        embeddingModel: config.embeddingModel,
      }).$returningId();
      const newId = inserted?.id;
      if (!newId) throw new RagError(5000, '文档写入失败');

      // 分块按 500 条一批写入，避免单条 SQL 过大
      for (let i = 0; i < chunks.length; i += 100) {
        const rows = chunks.slice(i, i + 100).map((chunk, offset) => ({
          uuid: generateUuid(),
          documentId: newId,
          userId,
          chunkIndex: i + offset,
          content: chunk,
          charCount: chunk.length,
          embedding: vectors[i + offset] as unknown,
          embeddingModel: config.embeddingModel,
        }));
        await tx.insert(ragChunks).values(rows);
      }
      return newId;
    });

    logger.info(`[rag] 文档入库完成: docId=${docId}, chunks=${chunks.length}, model=${config.embeddingModel}`);
    const doc = await this.getDocumentById(userId, docId);
    if (!doc) throw new RagError(5000, '文档写入失败');
    return doc;
  },

  /** 单文档查询（带 userId 隔离） */
  async getDocumentById(userId: number, id: number): Promise<RagDocumentView | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(ragDocuments)
      .where(and(eq(ragDocuments.id, id), eq(ragDocuments.userId, userId), isNull(ragDocuments.deletedAt)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      uuid: row.uuid,
      title: row.title,
      sourceType: row.sourceType,
      fileName: row.fileName,
      charCount: row.charCount,
      chunkCount: row.chunkCount,
      status: row.status,
      errorMessage: row.errorMessage,
      embeddingModel: row.embeddingModel,
      createdAt: row.createdAt,
    };
  },

  /** 文档分页列表 */
  async listDocuments(userId: number, params: { page: number; pageSize: number; keyword?: string }) {
    const db = getDb();
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 20));
    const keyword = String(params.keyword ?? '').trim();

    const conditions = [eq(ragDocuments.userId, userId), isNull(ragDocuments.deletedAt)];
    if (keyword) {
      const likeKeyword = `%${keyword}%`;
      conditions.push(or(like(ragDocuments.title, likeKeyword), like(ragDocuments.fileName, likeKeyword)) as any);
    }

    const where = and(...conditions);
    const [rows, countRows] = await Promise.all([
      db.select().from(ragDocuments)
        .where(where)
        .orderBy(desc(ragDocuments.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      db.select({ total: sql<number>`count(*)` }).from(ragDocuments).where(where),
    ]);

    const list: RagDocumentView[] = rows.map((row) => ({
      id: row.id,
      uuid: row.uuid,
      title: row.title,
      sourceType: row.sourceType,
      fileName: row.fileName,
      charCount: row.charCount,
      chunkCount: row.chunkCount,
      status: row.status,
      errorMessage: row.errorMessage,
      embeddingModel: row.embeddingModel,
      createdAt: row.createdAt,
    }));
    return { list, total: Number(countRows[0]?.total ?? 0), page, pageSize };
  },

  /** 文档分块（最多 200 条，供页面核对切块质量） */
  async listChunks(userId: number, documentId: number) {
    const doc = await this.getDocumentById(userId, documentId);
    if (!doc) throw new RagError(1005, '文档不存在');
    const db = getDb();
    const rows = await db
      .select({
        chunkIndex: ragChunks.chunkIndex,
        content: ragChunks.content,
        charCount: ragChunks.charCount,
      })
      .from(ragChunks)
      .where(and(eq(ragChunks.documentId, documentId), eq(ragChunks.userId, userId)))
      .orderBy(ragChunks.chunkIndex)
      .limit(200);
    return rows;
  },

  /** 删除文档：软删除文档 + 物理清理分块 */
  async deleteDocument(userId: number, documentId: number) {
    const db = getDb();
    const doc = await this.getDocumentById(userId, documentId);
    if (!doc) throw new RagError(1005, '文档不存在');
    await db.transaction(async (tx) => {
      await tx.delete(ragChunks).where(and(eq(ragChunks.documentId, documentId), eq(ragChunks.userId, userId)));
      await tx.update(ragDocuments)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(ragDocuments.id, documentId), eq(ragDocuments.userId, userId)));
    });
    logger.info(`[rag] 文档已删除: docId=${documentId}, userId=${userId}`);
  },

  /** 语义检索：query 向量化后与用户分块做余弦排序 */
  async search(userId: number, params: { query: string; topK?: number; minScore?: number }): Promise<RagSearchResult> {
    const query = String(params.query ?? '').trim();
    if (!query) throw new RagError(1001, '检索内容不能为空');
    const topK = Math.min(20, Math.max(1, Number(params.topK) || 5));
    const minScore = Math.min(1, Math.max(0, params.minScore == null ? 0.25 : Number(params.minScore)));

    const config = await this.getConfigInternal();
    if (!config.embeddingModel) throw new RagError(1001, '请先保存 RAG 配置（embedding 模型名必填）');
    if (!config.apiKey) throw new RagError(1001, '请先填写 API Key');

    const [queryVector] = await this.requestEmbeddings([query], config);
    const db = getDb();
    const rows = await db
      .select({
        documentId: ragChunks.documentId,
        chunkIndex: ragChunks.chunkIndex,
        content: ragChunks.content,
        embedding: ragChunks.embedding,
        title: ragDocuments.title,
      })
      .from(ragChunks)
      .innerJoin(ragDocuments, eq(ragChunks.documentId, ragDocuments.id))
      .where(and(
        eq(ragChunks.userId, userId),
        eq(ragChunks.embeddingModel, config.embeddingModel),
        isNull(ragDocuments.deletedAt),
      ))
      .limit(MAX_SCAN_CHUNKS);

    const items: RagSearchItem[] = [];
    for (const row of rows) {
      // mysql2 一般会把 JSON 列解析成数组，个别驱动配置下是字符串，这里两种都兼容
      let vector: number[] = [];
      if (Array.isArray(row.embedding)) {
        vector = row.embedding as number[];
      } else if (typeof row.embedding === 'string') {
        try {
          const parsed = JSON.parse(row.embedding);
          if (Array.isArray(parsed)) vector = parsed.map((value: any) => Number(value));
        } catch {
          vector = [];
        }
      }
      const score = cosine(queryVector, vector);
      if (score < minScore) continue;
      items.push({
        documentId: row.documentId,
        title: row.title,
        chunkIndex: row.chunkIndex,
        content: row.content,
        score: Number(score.toFixed(4)),
      });
    }
    items.sort((a, b) => b.score - a.score);
    return { items: items.slice(0, topK), total: items.length, model: config.embeddingModel };
  },

  /** 工具入口：在 search 基础上裁剪片段长度，避免 token 爆炸 */
  async searchForTool(userId: number, params: { query: string; topK?: number; minScore?: number }) {
    const result = await this.search(userId, params);
    return {
      items: result.items.map((item) => ({
        ...item,
        content: item.content.length > TOOL_CONTENT_LIMIT
          ? `${item.content.slice(0, TOOL_CONTENT_LIMIT)}...`
          : item.content,
      })),
      total: result.total,
      model: result.model,
    };
  },
};
