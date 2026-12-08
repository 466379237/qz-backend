import type { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { reviewImageVisionService } from '../services/reviewImageVision.service.js';
import type { ReviewImageKind } from '../types/reviewImageImport.js';

/** 新建复盘-截图识别：只做识别，不上传快照、不写股池/做T记录 */
export const reviewImageImportController = {
  async recognize(c: Context) {
    try {
      // 提前鉴权，确保未登录请求不会消耗模型额度
      getCurrentUserId(c);
      const body = await c.req.parseBody();
      const kind = String(body.kind || '') as ReviewImageKind;
      if (kind !== 'holdings' && kind !== 'conditions') {
        return c.json(fail(1001, '识别类型无效（holdings/conditions）'));
      }

      const rawFiles = body.files ?? body.file;
      const fileList = (Array.isArray(rawFiles) ? rawFiles : [rawFiles])
        .filter((item): item is File => item instanceof File);
      if (!fileList.length) return c.json(fail(1001, '请上传字段名为 files 的图片'));

      const modelId = Number(body.modelId) > 0 ? Number(body.modelId) : undefined;
      const modelName = typeof body.modelName === 'string' ? body.modelName.trim().slice(0, 64) : undefined;
      const result = await reviewImageVisionService.recognize(fileList, kind, { modelId, modelName });
      return c.json(success(result, '识别完成，请核对后再导入'));
    } catch (error: any) {
      logger.error('复盘截图识别接口失败:', error.message);
      return c.json(fail(2001, error.message || '图片识别失败'));
    }
  },
};
