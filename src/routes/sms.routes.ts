import { Hono } from 'hono';
import { smsController } from '../controllers/sms.controller.js';

/**
 * 短信路由
 * 短信上报（免JWT）+ 查询（需JWT）
 */
export function registerSmsRoutes(app: Hono) {
  const sms = new Hono();

  // POST /api/sms/report - 短信上报（由auth中间件放行）
  sms.post('/report', (c) => smsController.reportSms(c));

  // GET /api/sms - 短信列表
  sms.get('/', (c) => smsController.getSmsRecords(c));

  // GET /api/sms/:id - 短信详情
  sms.get('/:id', (c) => smsController.getSmsRecord(c));

  // DELETE /api/sms/:id - 逻辑删除
  sms.delete('/:id', (c) => smsController.deleteSmsRecord(c));

  app.route('/api/v1/sms', sms);
}
