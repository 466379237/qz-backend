/**
 * 操作记录路由
 */
import { Hono } from 'hono';
import { operationRecordController } from '../controllers/operationRecord.controller.js';

export function registerOperationRecordRoutes(app: Hono) {
  const op = new Hono();

  // GET /api/v1/operation-records - 分页列表
  op.get('/', (c) => operationRecordController.list(c));

  // GET /api/v1/operation-records/ops-preview - 混合成本预检（须在 /:id 之前）
  op.get('/ops-preview', (c) => operationRecordController.opsPreview(c));

  // POST /api/v1/operation-records/import - 导入 Excel
  op.post('/import', (c) => operationRecordController.importExcel(c));

  // POST /api/v1/operation-records/upload-snapshot - 按成交日混合成本并完整上传快照（须在 /:id 之前）
  op.post('/upload-snapshot', (c) => operationRecordController.uploadSnapshot(c));

  // DELETE /api/v1/operation-records/batch - 按 ids 硬删（须在 /:id 之前）
  op.delete('/batch', (c) => operationRecordController.deleteByIds(c));

  // DELETE /api/v1/operation-records/batches/:batchId - 按导入批次硬删
  op.delete('/batches/:batchId', (c) => operationRecordController.deleteBatch(c));

  // DELETE /api/v1/operation-records/:id - 单条硬删
  op.delete('/:id', (c) => operationRecordController.deleteById(c));

  app.route('/api/v1/operation-records', op);
}
