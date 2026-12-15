import 'dotenv/config';
import { isCheckFreshForNow } from '../src/services/stockCheckLatest.service.js';
import { prevTradingDay } from '../src/utils/tradingDays.js';

/**
 * 「当天最新检查」有效性边界验证（纯函数，不连库、不调 LLM）
 *
 * 口径：
 *   - 09:30 前：沿用前一交易日数据（valid_date >= 上一交易日即算最新）
 *   - 09:30–15:00：盘中刷新（只认当天）
 *   - 15:00 后：当天成功过即算最新
 *
 * 用法：npx tsx scripts/stock-check-freshness-check.ts
 */

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
    return;
  }
  failed += 1;
  console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
}

/** 北京时间转毫秒（不依赖运行环境时区） */
function bj(dateTime: string): number {
  return Date.parse(`${dateTime}+08:00`);
}

function main(): void {
  // 2026-12-14 是周一，上一交易日 2026-12-11（周五）；2026-12-10 是周四
  check(prevTradingDay('2026-12-14') === '2026-12-11', '上一交易日计算：周一 → 上周五', prevTradingDay('2026-12-14'));
  check(prevTradingDay('2026-12-12') === '2026-12-11', '上一交易日计算：周六 → 周五', prevTradingDay('2026-12-12'));

  check(isCheckFreshForNow('2026-12-11', bj('2026-12-14T08:00:00')) === true, '周一 08:00 + 上周五结果 → 复用');
  check(isCheckFreshForNow('2026-12-10', bj('2026-12-14T08:00:00')) === false, '周一 08:00 + 上周四结果 → 需刷新');
  check(isCheckFreshForNow('2026-12-11', bj('2026-12-14T09:29:00')) === true, '周一 09:29 + 上周五结果 → 复用');
  check(isCheckFreshForNow('2026-12-11', bj('2026-12-14T09:30:00')) === false, '周一 09:30 + 上周五结果 → 刷新');
  check(isCheckFreshForNow('2026-12-14', bj('2026-12-14T15:00:00')) === true, '周一 15:00 + 当天结果 → 复用');
  check(isCheckFreshForNow('2026-12-11', bj('2026-12-14T15:00:00')) === false, '周一 15:00 + 上周五结果 → 刷新');
  check(isCheckFreshForNow('2026-12-11', bj('2026-12-12T08:00:00')) === true, '周六 08:00 + 周五结果 → 复用');
  check(isCheckFreshForNow(null, bj('2026-12-14T08:00:00')) === false, '无登记 → 不复用');

  console.log(`\n结果: PASS=${passed} FAIL=${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
