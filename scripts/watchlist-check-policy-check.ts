/**
 * 关注股检查恢复策略回归（纯函数 + llm 节点错误归类）
 *
 * 覆盖：
 *   1) 只重试失败项；
 *   2) 全部成功才允许确认；
 *   3) 旧记录已计分项的推断；
 *   4) 逐项计分去重；
 *   5) 批量致命中止时保留已完成项；
 *   6) HTTP 402 归类为 LLM_PROVIDER_ERROR，而不是 LLM_OUTPUT_INVALID。
 *
 * 不连数据库、不真实调用模型；可直接在本地/CI 运行。
 */
import type { WatchlistCheckItemLike } from '../src/utils/watchlistCheckPolicy.js';
import {
  buildScoreDeltas,
  inferLegacyScoredIds,
  isAllAnalyzed,
  selectRetryIndexes,
} from '../src/utils/watchlistCheckPolicy.js';
import { padFatalBatchResults } from '../src/modules/ai-workflow/batch.js';
import { executeLlmNode } from '../src/modules/ai-workflow/handlers/llm.handler.js';
import { aiModeService } from '../src/modules/data-analysis/providers/aiMode.provider.js';

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
  }
}

function section(title: string) {
  console.log(`\n===== ${title} =====`);
}

const mixedItems: WatchlistCheckItemLike[] = [
  { watchlistId: 11, aiSuggest: '建议购入', aiOutcome: { status: 'SUCCESS' } },
  { watchlistId: 12, aiSuggest: '', aiOutcome: { status: 'FAILED' } },
  { watchlistId: 13, aiSuggest: '观望' },
];

async function main() {
  section('1. 只重试失败项');
  check(
    JSON.stringify(selectRetryIndexes(mixedItems)) === '[1]',
    '混合结果只挑出失败项下标 [1]',
    selectRetryIndexes(mixedItems),
  );
  check(!isAllAnalyzed(mixedItems), '存在失败项时不允许确认');
  check(
    isAllAnalyzed([{ watchlistId: 1, aiSuggest: '观望', aiOutcome: { status: 'SUCCESS' } }]),
    '全部有建议且无失败标记时允许确认',
  );
  check(isAllAnalyzed([]), '空候选视为已完成（沿用现有放行逻辑）');

  section('2. 旧记录已计分项推断');
  const legacyScored = inferLegacyScoredIds(mixedItems, true);
  check(JSON.stringify(legacyScored) === '[11,13]', '只把有 AI 建议的历史项视为已计分', legacyScored);
  check(inferLegacyScoredIds(mixedItems, false).length === 0, '未计分记录不推断任何项');

  section('3. 逐项计分去重');
  const deltaItems: WatchlistCheckItemLike[] = [
    { watchlistId: 1, aiSuggest: '建议购入' },
    { watchlistId: 2, aiSuggest: '不购入' },
    { watchlistId: 3, aiSuggest: '观望' },
  ];
  const deltas = buildScoreDeltas(deltaItems, [2]);
  check(
    deltas.length === 2 && deltas.some((d) => d.watchlistId === 1 && d.delta === 1)
      && deltas.some((d) => d.watchlistId === 3 && d.delta === 0),
    '已计分项被跳过，未计分项按建议生成增量',
    deltas,
  );
  check(buildScoreDeltas(deltaItems, [1, 2, 3]).length === 0, '全部已计分时不产生任何增量');

  section('4. 批量致命中止保留已完成项');
  const padded = padFatalBatchResults(
    [{ aiModeRunId: 101 }, undefined, undefined],
    3,
    'watchLlm',
    { code: 2001, errorCode: 'MAX_LLM_CALLS_EXCEEDED', message: 'quota' },
  );
  check(padded.length === 3, '补齐到完整批大小', padded.length);
  check((padded[0] as any)?.aiModeRunId === 101, '已完成项原样保留');
  check(
    (padded[1] as any)?._error?.errorCode === 'MAX_LLM_CALLS_EXCEEDED'
      && (padded[2] as any)?._error?.errorCode === 'MAX_LLM_CALLS_EXCEEDED',
    '未启动项补成带真实错误码的失败占位',
    padded.slice(1),
  );

  section('5. LLM 供应商错误归类');
  const originalRun = (aiModeService as any).run;
  const node = { nodeKey: 'watchLlm', nodeType: 'llm', config: { modeId: 1, modelId: 1 } } as any;
  const ctx = { input: {}, prevOutput: { prompt: 'x' }, vars: {}, resolvedInputs: {} } as any;

  try {
    (aiModeService as any).run = async () => ({
      run: { id: 900001, status: 'error' },
      parseStatus: 'failed',
      responseLog: '',
      errorMessage: 'HTTP 402：Insufficient Balance (request_id: smoke)',
    });
    await executeLlmNode(node, ctx);
    check(false, 'HTTP 402 应抛错');
  } catch (error: any) {
    check(error?.errorCode === 'LLM_PROVIDER_ERROR', 'HTTP 402 归类为 LLM_PROVIDER_ERROR', error?.errorCode);
    check(String(error?.message || '').includes('HTTP 402'), '错误消息保留原始 HTTP 402 原因', error?.message);
  }

  try {
    (aiModeService as any).run = async () => ({
      run: { id: 900002, status: 'error' },
      parseStatus: 'failed',
      responseLog: 'not-json',
      errorMessage: '模型未返回有效 JSON',
    });
    await executeLlmNode(node, ctx);
    check(false, '无效 JSON 应抛错');
  } catch (error: any) {
    check(error?.errorCode === 'LLM_OUTPUT_INVALID', '无效 JSON 仍归类为 LLM_OUTPUT_INVALID', error?.errorCode);
  } finally {
    (aiModeService as any).run = originalRun;
  }

  console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('回归脚本异常:', error);
  process.exit(1);
});
