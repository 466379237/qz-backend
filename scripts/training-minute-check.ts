/**
 * 股感训练分时数据层校验（B0）
 *
 * 覆盖：
 *   S1 synthetic 曲线：48 档、时刻表正确、首开=日K open、末收=日K close、触及日K high/low、确定性可复现
 *   S2 datalen 估算：近期日期小窗口、远期日期封顶 1970
 *   S3 归一化：非法点丢弃、重复时刻去重、最多 48 根
 *   S4 入参校验：非法代码/日期返回 null（服务端还会再做 date <= cursorDate 校验）
 *   S5 真实取数（联网，可用 SKIP_MINUTE_NET=1 跳过）：真实交易日返回 48 档，上午/下午各 24 档
 *
 * 运行：npm run test:training:minute
 */
import { strict as assert } from 'node:assert';
import { minuteKlineProvider, minuteKlineInternals, MINUTE_BARS_PER_DAY } from '../src/modules/data-fetch/providers/minuteKline.provider.js';
import type { MinuteBar } from '../src/modules/data-fetch/types.js';

const { buildSynthetic, estimateSinaDatalen, normalizePoints, TRADING_TIMES } = minuteKlineInternals;

function checkSynthetic() {
  const daily = { open: 10, high: 10.8, low: 9.6, close: 10.4, volume: 480000 };
  const bars = buildSynthetic('600519', '2026-10-16', daily);
  assert.equal(bars.length, MINUTE_BARS_PER_DAY, 'synthetic 必须为 48 档');
  assert.equal(bars[0].time, '09:35', '首档时刻应为 09:35');
  assert.equal(bars[23].time, '11:30', '上午末档应为 11:30');
  assert.equal(bars[24].time, '13:05', '下午首档应为 13:05');
  assert.equal(bars[47].time, '15:00', '末档应为 15:00');
  assert.equal(bars[0].open, daily.open, '首档开盘应等于日K open');
  assert.equal(bars[47].close, daily.close, '末档收盘应等于日K close');

  const maxHigh = Math.max(...bars.map((b) => b.high));
  const minLow = Math.min(...bars.map((b) => b.low));
  assert.ok(maxHigh >= daily.high - 1e-6, `示意高点应触及日K high（${maxHigh} / ${daily.high}）`);
  assert.ok(minLow <= daily.low + 1e-6, `示意低点应触及日K low（${minLow} / ${daily.low}）`);
  for (const bar of bars) {
    assert.ok(bar.high >= Math.max(bar.open, bar.close) - 1e-9, `high 不得小于开收（${bar.time}）`);
    assert.ok(bar.low <= Math.min(bar.open, bar.close) + 1e-9, `low 不得大于开收（${bar.time}）`);
    assert.ok(bar.volume >= 0, `成交量不得为负（${bar.time}）`);
  }

  const again = buildSynthetic('600519', '2026-10-16', daily);
  assert.deepEqual(again, bars, 'synthetic 必须确定性可复现（同 code+date 结果恒定）');
  const other = buildSynthetic('600519', '2026-10-19', daily);
  assert.notDeepEqual(other, bars, '不同日期的示意曲线不应完全相同');
  console.log('S1 synthetic 48 档 / 锚点 / 确定性 通过');
}

function checkDatalen() {
  const recent = estimateSinaDatalen(new Date().toISOString().slice(0, 10));
  assert.ok(recent >= 48 && recent <= 200, `近期日期的 datalen 应是小窗口（实际 ${recent}）`);
  const old = estimateSinaDatalen('2026-01-05');
  assert.equal(old, 1970, `远期日期 datalen 应封顶 1970（实际 ${old}）`);
  console.log('S2 datalen 估算 通过');
}

function checkNormalize() {
  const raw: MinuteBar[] = [
    { time: '09:40', open: 1, high: 1, low: 1, close: 1, volume: 1, amount: 1 },
    { time: '09:35', open: 1, high: 1, low: 1, close: 1, volume: 1, amount: 1 },
    { time: '09:40', open: 2, high: 2, low: 2, close: 2, volume: 2, amount: 2 },
    { time: '', open: 1, high: 1, low: 1, close: 1, volume: 1, amount: 1 },
    { time: '09:45', open: 1, high: 1, low: 1, close: 0, volume: 0, amount: 0 },
  ];
  const normalized = normalizePoints(raw);
  assert.deepEqual(normalized.map((b) => b.time), ['09:35', '09:40'], '应按时刻排序、去重、丢弃非法点');
  assert.equal(TRADING_TIMES.length, 48, '交易时刻表应为 48 档');
  console.log('S3 归一化 通过');
}

async function checkInvalidInput() {
  const badCode = await minuteKlineProvider.getDay({ code: 'abc', date: '2026-11-27', persist: false });
  assert.equal(badCode, null, '非法代码应返回 null');
  const badDate = await minuteKlineProvider.getDay({ code: '600519', date: '2026/11/27', persist: false });
  assert.equal(badDate, null, '非法日期应返回 null');
  console.log('S4 入参校验 通过');
}

/** 找一个最近的交易日（跳过周末；只用于联网校验） */
function lastWeekday(): string {
  const d = new Date();
  // 收盘前用前一交易日，收盘后用当天；简化：向前找到周一~周五
  for (let i = 0; i < 7; i += 1) {
    const day = new Date(d.getTime() - i * 86400000);
    const weekday = day.getDay();
    if (weekday !== 0 && weekday !== 6) {
      return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    }
  }
  return '';
}

async function checkLive() {
  if (process.env.SKIP_MINUTE_NET === '1') {
    console.log('S5 真实取数 已跳过（SKIP_MINUTE_NET=1）');
    return;
  }
  const date = lastWeekday();
  const series = await minuteKlineProvider.getDay({
    code: '600519',
    date,
    persist: false,
    allowSynthetic: false, // 强制走真实源，验证窗口内确能取到
  });
  assert.ok(series, `真实取数失败：${date} 未返回任何分钟数据`);
  assert.equal(series.synthetic, false, '窗口内不应落成 synthetic');
  assert.equal(series.points.length, 48, `应返回 48 档（实际 ${series.points.length}）`);
  const morning = series.points.filter((p) => p.time <= '11:30').length;
  const afternoon = series.points.filter((p) => p.time >= '13:05').length;
  assert.equal(morning, 24, `上午应 24 档（实际 ${morning}）`);
  assert.equal(afternoon, 24, `下午应 24 档（实际 ${afternoon}）`);
  console.log(`S5 真实取数 通过（${date}，source=${series.source}，${series.points.length} 档）`);
}

(async () => {
  checkSynthetic();
  checkDatalen();
  checkNormalize();
  await checkInvalidInput();
  await checkLive();
  console.log('分时数据层校验全部通过');
})().catch((error) => {
  console.error('分时数据层校验失败:', error?.message || error);
  process.exit(1);
});
