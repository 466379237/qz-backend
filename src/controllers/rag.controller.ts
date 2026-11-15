import { Context } from 'hono';
import { fail, paginated, success } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { getCurrentUserId } from '../utils/auth.js';
import { ragService, RagError } from '../services/rag.service.js';

/**
 * RAG 个人知识库控制器
 *
 * 错误口径：RagError.code 原样返回（1001 参数/配置问题、1005 不存在），其余统一 5000。
 */
function toFailResponse(error: any, fallbackMessage = '服务器内部错误') {
  if (error instanceof RagError) return fail(error.code, error.message);
  return fail(5000, error?.message || fallbackMessage);
}

export const ragController = {
  /** GET /api/v1/rag/config */
  async getConfig(c: Context) {
    try {
      const config = await ragService.getConfig();
      return c.json(success(config));
    } catch (error: any) {
      logger.error('查询 RAG 配置失败:', error.message);
      return c.json(toFailResponse(error));
    }
  },

  /** PUT /api/v1/rag/config */
  async saveConfig(c: Context) {
    try {
      const body = await c.req.json().catch(() => ({}));
      const config = await ragService.saveConfig(body);
      return c.json(success(config, '保存成功'));
    } catch (error: any) {
      logger.error('保存 RAG 配置失败:', error.message);
      return c.json(toFailResponse(error));
    }
  },

  /** POST /api/v1/rag/config/test —— 支持传草稿值，未传回退已保存配置 */
  async testConfig(c: Context) {
    try {
      const body = await c.req.json().catch(() => ({}));
      const result = await ragService.testConfig(body);
      return c.json(success(result, '连接成功'));
    } catch (error: any) {
      logger.warn('RAG 连通性测试失败:', error.message);
      return c.json(toFailResponse(error, '连接失败'));
    }
  },

  /** GET /api/v1/rag/documents */
  async listDocuments(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const pageSize = parseInt(c.req.query('pageSize') || '20', 10) || 20;
      const result = await ragService.listDocuments(userId, {
        page,
        pageSize,
        keyword: c.req.query('keyword') || undefined,
      });
      return c.json(paginated(result.list, result.total, result.page, result.pageSize));
    } catch (error: any) {
      logger.error('查询 RAG 文档列表失败:', error.message);
      return c.json(toFailResponse(error));
    }
  },

  /** POST /api/v1/rag/documents/text */
  async createFromText(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const title = String(body?.title ?? '').trim();
      const content = String(body?.content ?? '');
      if (!title) return c.json(fail(1001, '标题不能为空'));
      if (!content.trim()) return c.json(fail(1001, '正文内容不能为空'));

      const doc = await ragService.ingest(userId, { title, content, sourceType: 'TEXT' });
      return c.json(success(doc, '入库成功'));
    } catch (error: any) {
      logger.error('RAG 文本入库失败:', error.message);
      return c.json(toFailResponse(error));
    }
  },

  /** POST /api/v1/rag/documents/upload */
  async upload(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.parseBody();
      const file = body['file'];
      if (!file || typeof file === 'string') {
        return c.json(fail(1001, '请上传文件（字段名 file）'));
      }

      const fileObj = file as File;
      const fileName = fileObj.name || '';
      if (!/\.(md|txt)$/i.test(fileName)) {
        return c.json(fail(1001, '仅支持 .md / .txt 文件'));
      }
      const buffer = Buffer.from(await fileObj.arrayBuffer());
      if (!buffer.length) return c.json(fail(1001, '文件内容为空'));
      if (buffer.length > 1024 * 1024) return c.json(fail(1001, '文件超过 1MB，请拆分后再上传'));

      const rawTitle = typeof body['title'] === 'string' ? String(body['title']).trim() : '';
      const title = (rawTitle || fileName.replace(/\.(md|txt)$/i, '')).slice(0, 128);
      const content = buffer.toString('utf-8');
      if (!content.trim()) return c.json(fail(1001, '文件内容为空或不是 UTF-8 文本'));

      const doc = await ragService.ingest(userId, {
        title,
        content,
        sourceType: 'FILE',
        fileName,
      });
      return c.json(success(doc, '入库成功'));
    } catch (error: any) {
      logger.error('RAG 文件入库失败:', error.message);
      return c.json(toFailResponse(error));
    }
  },

  /** GET /api/v1/rag/documents/:id/chunks */
  async listChunks(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const documentId = parseInt(c.req.param('id'), 10);
      if (!Number.isFinite(documentId)) return c.json(fail(1001, '文档 ID 无效'));
      const chunks = await ragService.listChunks(userId, documentId);
      return c.json(success(chunks));
    } catch (error: any) {
      logger.error('查询 RAG 文档分块失败:', error.message);
      return c.json(toFailResponse(error));
    }
  },

  /** DELETE /api/v1/rag/documents/:id */
  async deleteDocument(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const documentId = parseInt(c.req.param('id'), 10);
      if (!Number.isFinite(documentId)) return c.json(fail(1001, '文档 ID 无效'));
      await ragService.deleteDocument(userId, documentId);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除 RAG 文档失败:', error.message);
      return c.json(toFailResponse(error));
    }
  },

  /** POST /api/v1/rag/search —— 页面检索测试用，不调用对话模型 */
  async search(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json().catch(() => ({}));
      const query = String(body?.query ?? '').trim();
      if (!query) return c.json(fail(1001, '检索内容不能为空'));
      const result = await ragService.search(userId, {
        query,
        topK: body?.topK,
        minScore: body?.minScore,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('RAG 检索失败:', error.message);
      return c.json(toFailResponse(error, '检索失败'));
    }
  },
};
