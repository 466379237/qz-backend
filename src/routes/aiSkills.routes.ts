import { Hono } from 'hono';
import { aiSkillsController } from '../controllers/aiSkills.controller.js';

/**
 * AI 技能路由
 */
export function registerAiSkillsRoutes(app: Hono) {
  const router = new Hono();

  router.get('/', (c) => aiSkillsController.getList(c));
  router.post('/', (c) => aiSkillsController.create(c));
  router.put('/:id', (c) => aiSkillsController.update(c));
  router.patch('/:id/toggle', (c) => aiSkillsController.toggle(c));
  router.delete('/:id', (c) => aiSkillsController.delete(c));
  router.get('/:id/versions', (c) => aiSkillsController.getVersions(c));
  router.post('/:id/rollback', (c) => aiSkillsController.rollback(c));

  app.route('/api/v1/ai-skills', router);
}
