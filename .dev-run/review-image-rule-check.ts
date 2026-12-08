import assert from 'node:assert/strict';
import { normalizeConditionRow } from '../src/services/reviewImageVision.service.js';

/**
 * 不调用视觉模型的样本规则断言：验证原始文本兜底提取。
 * 数据来自用户提供的条件单截图，仅覆盖本功能关心的可见字段。
 */
const samples = [
  { rowNo: 1, statusText: '监控中', typeText: '止损卖出', stockCode: '601991', conditionText: '股价跌至止损价4.27', orderText: '限价 即时买一价 卖出 1100股', slPrice: 4.27, quantityValue: 1100 },
  { rowNo: 2, statusText: '监控中', typeText: '止损卖出', stockCode: '601898', conditionText: '股价跌至止损价12.34', orderText: '限价 即时买一价 卖出 300股', slPrice: 12.34, quantityValue: 300 },
  { rowNo: 3, statusText: '监控中', typeText: '网格买卖>', stockCode: '000063', conditionText: '以27.17元为基准价，每上涨2.20%卖出，每...', orderText: '限价 即时买一价 卖出 200股(每笔)...', basePrice: 27.17, risePct: 2.2, fallPct: null, quantityValue: 200 },
  { rowNo: 5, statusText: '监控中', typeText: '反弹买入', stockCode: '588000', conditionText: '股价低于(含)1.411后且从最低点反弹0.30%', orderText: '限价 即时卖一价 买入 13000份', monitorPrice: 1.411, bouncePct: 0.3, quantityValue: 13000 },
  { rowNo: 6, statusText: '监控中', typeText: '反弹买入', stockCode: '588000', conditionText: '股价低于(含)1.291后且从最低点反弹0.30%', orderText: '限价 即时卖一价 买入 14000份', monitorPrice: 1.291, bouncePct: 0.3, quantityValue: 14000 },
  { rowNo: 11, statusText: '已暂停', typeText: '网格买卖>', stockCode: '600745', conditionText: '以10.36元为基准价，每上涨2.20%卖出，每...', orderText: '限价 即时买一价 卖出 200股(每笔)...', basePrice: 10.36, risePct: 2.2, quantityValue: 200 },
  { rowNo: 14, statusText: '已暂停', typeText: '网格买卖>', stockCode: '002185', conditionText: '以14.65元为基准价，每上涨5.50%卖出，每...', orderText: '限价 即时买一价 卖出 200股(每笔)...', basePrice: 14.65, risePct: 5.5, quantityValue: 200 },
  { rowNo: 15, statusText: '已暂停', typeText: '网格买卖>', stockCode: '000063', conditionText: '以26.32元为基准价，每上涨4.40%卖出，每...', orderText: '限价 即时买一价 卖出 200股(每笔)...', basePrice: 26.32, risePct: 4.4, quantityValue: 200 },
];

const rows = samples.map((sample, index) => {
  const normalized = normalizeConditionRow(sample, index);
  for (const key of ['slPrice', 'basePrice', 'risePct', 'fallPct', 'monitorPrice', 'bouncePct', 'quantityValue'] as const) {
    if (sample[key] !== undefined) {
      assert.equal(normalized[key], sample[key], `第${sample.rowNo}行 ${key} 提取错误`);
    }
  }
  return normalized;
});

const stop601991 = rows.find((r) => r.stockCode === '601991')!;
const stop601898 = rows.find((r) => r.stockCode === '601898')!;
assert.equal(stop601991.category, 'STOP_LOSS');
assert.equal(stop601898.category, 'STOP_LOSS');
assert.equal(rows.filter((r) => r.statusText === '已暂停').length, 3);
assert.equal(rows.filter((r) => r.category === 'DIP_BUY').length, 2);
assert.equal(rows.find((r) => r.rowNo === 3)?.truncatedFields.includes('fallPct'), true);

console.log(JSON.stringify({ passed: rows.length, checks: ['止损价', '网格基准价', '反弹价/幅度', '暂停网格数量', '截断标记'] }, null, 2));
