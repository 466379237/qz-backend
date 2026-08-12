import { Hono } from 'hono';
import { conceptBoardController } from '../controllers/conceptBoard.controller.js';

/**
 * 概念板块路由
 */
export function registerConceptBoardRoutes(app: Hono) {
  const router = new Hono();

  // 概念 CRUD
  router.get('/', (c) => conceptBoardController.getList(c));
  router.post('/', (c) => conceptBoardController.create(c));
  router.get('/:id', (c) => conceptBoardController.getById(c));
  router.put('/:id', (c) => conceptBoardController.update(c));
  router.delete('/:id', (c) => conceptBoardController.remove(c));

  // 成分股
  router.get('/:id/stocks', (c) => conceptBoardController.getStocks(c));
  router.post('/:id/stocks', (c) => conceptBoardController.addStock(c));
  router.put('/:id/stocks', (c) => conceptBoardController.replaceStocks(c));
  router.put('/:id/stocks/:memberId', (c) => conceptBoardController.updateStock(c));
  router.delete('/:id/stocks/:memberId', (c) => conceptBoardController.deleteStock(c));

  app.route('/api/v1/conceptBoards', router);
}
