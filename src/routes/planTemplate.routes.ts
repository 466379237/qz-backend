import { Hono } from 'hono';
import { planTemplateController } from '../controllers/planTemplate.controller.js';

/**
 * 计划模板路由
 */
export function registerPlanTemplateRoutes(app: Hono) {
  const pt = new Hono();

  // GET /api/planTemplates - 获取模板列表
  pt.get('/', (c) => planTemplateController.getTemplates(c));

  // POST /api/planTemplates - 创建模板
  pt.post('/', (c) => planTemplateController.createTemplate(c));

  // PUT /api/planTemplates/:id - 更新模板
  pt.put('/:id', (c) => planTemplateController.updateTemplate(c));

  // DELETE /api/planTemplates/:id - 删除模板
  pt.delete('/:id', (c) => planTemplateController.deleteTemplate(c));

  app.route('/api/v1/planTemplates', pt);
}