import { Hono } from 'hono';
import { dataDictController } from '../controllers/dataDict.controller.js';

/**
 * 数据字典路由
 */
export function registerDataDictRoutes(app: Hono) {
  const router = new Hono();

  // /types 必须在 /:id 之前注册
  router.post('/types', (c) => dataDictController.createType(c));
  router.get('/types/summary', (c) => dataDictController.getTypesSummary(c));
  router.get('/keys', (c) => dataDictController.getKeys(c));
  router.delete('/types/:dictKey', (c) => dataDictController.deleteByKey(c));
  router.patch('/types/:dictKey/toggle', (c) => dataDictController.toggleByKey(c));
  router.patch('/types/:dictKey/name', (c) => dataDictController.updateNameByKey(c));
  router.get('/', (c) => dataDictController.getList(c));
  router.post('/', (c) => dataDictController.create(c));
  router.put('/:id', (c) => dataDictController.update(c));
  router.delete('/:id', (c) => dataDictController.delete(c));
  router.patch('/:id/toggle', (c) => dataDictController.toggle(c));

  app.route('/api/v1/data-dicts', router);
}
