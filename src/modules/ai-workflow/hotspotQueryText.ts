import { createHash } from 'crypto';

/**
 * 热点风向查询链路的纯文本/键工具（M2 第 1 条）
 *
 * 为什么单独成文件：
 *   1) 逐股短评的抽取口径必须与 legacy `extractStockAnalysis` 完全一致，
 *      迁到工作流后由 rule 节点复用同一函数，避免两套实现漂移；
 *   2) 「同交易日同批次」的业务幂等键需要可离线复算（sha1 摘要），便于核对。
 */

/** 与 stockPool.service.create 的默认备注保持一致（工作流写入节点不会覆盖用户已有备注） */
export const HOTSPOT_POOL_NOTE = '热点风向自动入库';

/** 从 AI 运行结果抽取短评文本（镜像 hotspot.service#extractStockAnalysis） */
export function extractStockAnalysisText(run: {
  runStatus?: string | null;
  errorMessage?: string | null;
  parseResult?: unknown;
  responseLog?: string | null;
}): string | null {
  if (run.runStatus === 'error' || run.errorMessage) return null;

  const parsed = run.parseResult;
  if (parsed && typeof parsed === 'object') {
    for (const key of ['analysis', 'summary', 'assessment', '点评', '分析']) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }

  let text = String(run.responseLog || '').trim();
  if (!text) return null;
  text = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj.analysis === 'string' && obj.analysis.trim()) {
      return obj.analysis.trim();
    }
  } catch {
    // 非 JSON，按正文处理
  }
  return text || null;
}

/**
 * 业务幂等键：workflowKey : period : 交易日 : 批次摘要
 *
 * 批次摘要只取「真正会落库的字段」（代码/名称/类型/行业），排序后再 hash：
 *   - 同一天、同一批股票重跑 → 键相同 → 写节点识别为 REPLAYED，业务表与账本都不增长；
 *   - 股票集合或名称/行业发生变化 → 键不同 → 视为新批次，正常 upsert。
 */
export function buildHotspotPoolBatchKey(params: {
  period: string;
  tradeDate: string;
  rows: Array<{ code: string; name: string; type: string; industry?: string | null }>;
}): string {
  const canonical = params.rows
    .map((row) => [row.code, row.name, row.type, row.industry ?? ''].join('|'))
    .sort()
    .join('\n');
  const digest = createHash('sha1').update(canonical).digest('hex').slice(0, 16);
  return `hotspot_query_v1:${params.period}:${params.tradeDate}:${digest}`;
}

/** 从快照 fetchedAt 提取交易日（YYYY-MM-DD）；非法/缺失时回落到当天（Asia/Shanghai 由调用方保证） */
export function resolveHotspotTradeDate(fetchedAt: string | null | undefined, now = new Date()): string {
  const matched = String(fetchedAt ?? '').match(/(\d{4}-\d{2}-\d{2})/);
  if (matched) return matched[1];
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}
