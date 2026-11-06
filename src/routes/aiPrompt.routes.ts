import { Hono } from 'hono';
import { aiPromptAssetController } from '../controllers/aiPromptAsset.controller.js';
import { superAdminMiddleware } from '../middleware/auth.middleware.js';

/**
 * 提示词资产库路由（C-F prompt）
 * 读：登录可见
 *   - GET  /api/v1/ai-prompts               资产列表（分页 + 关键字 + 状态）
 *   - GET  /api/v1/ai-prompts/:idOrKey      详情 + 版本清单（?versionId= 读历史版正文）
 * 写：仅 SUPER_ADMIN（且不登记进 ai_tools，注册制仍全只读）
 *   - POST /api/v1/ai-prompts                          新建资产（落 v1）
 *   - POST /api/v1/ai-prompts/:idOrKey/versions        新增版本（旧版本不覆盖）
 *   - POST /api/v1/ai-prompts/:idOrKey/status          启停
 */
export function registerAiPromptRoutes(app: Hono) {
  const router = new Hono();

  // 注意：前缀 /api/v1/ai-prompts 由 app.route 提供，这里不能再重复写 /prompts
  router.get('/', (c) => aiPromptAssetController.list(c));
  router.post('/', superAdminMiddleware, (c) => aiPromptAssetController.create(c));
  router.get('/:idOrKey', (c) => aiPromptAssetController.detail(c));
  router.post('/:idOrKey/versions', superAdminMiddleware, (c) => aiPromptAssetController.createVersion(c));
  router.post('/:idOrKey/status', superAdminMiddleware, (c) => aiPromptAssetController.setStatus(c));

  app.route('/api/v1/ai-prompts', router);
}
