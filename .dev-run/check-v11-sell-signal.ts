/** 临时校验：全卖信号（撤离 / 止损）是否按 v11 口径输出 triggerPrice=null + triggerLine（只读） */
import { readBars } from 'file:///C:/Users/liu/.workbuddy/skills/strategy-backtest-compare/scripts/engine.mjs';
import { stepV9, createV9InitialState, initialQty, resolveV9Params } from '../src/services/strategyV9.engine.js';

const CSV = 'D:/project/QZ/stock-sms-system/docs/backtest-skill-demo/data10';
const p = resolveV9Params({ carryRate: 0.0005 });
const bars = await readBars({ type: 'csv', dir: CSV, adjustType: 'none' }, '000063');
const start = bars.findIndex((b: any) => b.date >= '2025-01-01');
const end = bars.reduce((acc: number, b: any, i: number) => (b.date <= '2026-12-03' ? i : acc), 0);
console.log(`K 线 ${bars.length} 根，模拟区间 ${bars[start].date} ~ ${bars[end].date}`);

let state = createV9InitialState(bars[start].close, initialQty(bars[start].close, p, 100000), bars[start].close, bars[start].date, p);
let pos = state.prevPos ?? 0;
let avgCost = bars[start].close;
const sells: any[] = [];
for (let i = start + p.slow; i <= end; i++) {
  const r = stepV9(state, bars, i, { position: pos, avgCost, cash: 100000 - pos * bars[i].close }, p);
  state = r.state;
  const s = r.signal;
  if (s.action !== 'HOLD' && s.want === 'ALL') {
    sells.push({ date: bars[i].date, action: s.action, qty: s.qty, triggerPrice: s.triggerPrice, triggerLine: s.triggerLine, fillMode: s.fillMode, close: bars[i].close, reason: s.reason.slice(0, 30) });
    pos = 0; avgCost = 0;
  } else if (s.action === 'BUY') { pos += s.qty; avgCost = bars[i].close; }
  else if (s.action === 'SELL') { pos -= s.qty; }
}
console.log(`\n全卖信号 ${sells.length} 笔：`);
for (const x of sells) {
  const ok = x.triggerPrice === null && x.fillMode === 'close' && typeof x.triggerLine === 'number';
  console.log(` ${ok ? '✓' : '✗'} ${x.date} ${x.action} ${x.qty}股 | triggerPrice=${x.triggerPrice} triggerLine=${x.triggerLine} fillMode=${x.fillMode} | 收盘 ${x.close.toFixed(2)} | ${x.reason}`);
}
const bad = sells.filter((x) => !(x.triggerPrice === null && x.fillMode === 'close' && typeof x.triggerLine === 'number'));
console.log(`\n判据：triggerPrice 必须为 null、fillMode=close、triggerLine 为数字 → ${bad.length ? `${bad.length} 笔不符` : '全部通过'}`);
process.exit(bad.length ? 1 : 0);
