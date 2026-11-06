import { aiModeService } from '../../data-analysis/providers/aiMode.provider.js';
import { ENGINE_ERRORS, WorkflowError, type NodeContext, type NodeHandler } from '../types.js';
import { buildHotspotPoolBatchKey, extractStockAnalysisText } from '../hotspotQueryText.js';
import { buildAiModeRunOutput } from './weeklyReview.handlers.js';

/**
 * 热点风向查询链路的 rule 节点（M2 第 1 条）
 *
 * 边界说明：
 *   - 刷新快照、抓逐股权威行情、概念板块落库仍留在 service（会写文件 / 打行情接口），
 *     工作流内只做「纯计算 + LLM + 股池写节点」，保证影子执行零业务表写入；
 *   - `hotspotStockPrompt` 只是把 service 预先拼好的逐股提示词透传给同容器内的 llm 节点，
 *     提示词内容与 legacy 完全一致（含权威实时行情块）；
 *   - `hotspotQueryAggregate` 按输入下标回填，保证 array 聚合顺序与 input.stocks 一致。
 */

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

/** batch 容器内：把当前迭代项的提示词原样交给下游 llm 节点 */
export const hotspotStockPromptHandler: NodeHandler = async (_node, ctx) => {
  const item = isPlainObject(ctx.iteration?.item) ? ctx.iteration.item : {};
  const prompt = typeof item.prompt === 'string' ? item.prompt : '';
  if (!prompt.trim()) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `热点风向逐股分析缺少提示词（第 ${ctx.iteration?.index ?? '?'} 项）`);
  }
  return { output: prompt };
};

interface PoolItem {
  code: string;
  name: string;
  type: 'STOCK' | 'ETF';
  note: string;
  industry: string | null;
}

/**
 * 聚合逐股分析与股池行
 *
 * 输入：
 *   - input.sectors  归一化后的板块（与 service 落盘结构一致）
 *   - input.stocks   逐股分析项（顺序必须与 sectors 展开顺序一致）
 *   - input.industryByCode 上游预取的本地/行情行业（写节点事务内不再打东财）
 *   - vars.stockAnalyses  batch 聚合结果（成功项为 llm 输出，失败项为 {_error}）
 * 输出：recommends（带 analysis 的板块） / stockAnalysis（analyzed+failed） / poolItems
 */
export const hotspotQueryAggregateHandler: NodeHandler = async (_node, ctx) => {
  const input = isPlainObject(ctx.input) ? ctx.input : {};
  const sectors = Array.isArray(input.sectors) ? input.sectors : [];
  const stocks = Array.isArray(input.stocks) ? input.stocks : [];
  const analyses = Array.isArray(ctx.vars?.stockAnalyses) ? ctx.vars.stockAnalyses : [];
  const industryByCode = isPlainObject(input.industryByCode) ? input.industryByCode : {};
  const periodLabel = typeof input.periodLabel === 'string' && input.periodLabel.trim() ? input.periodLabel : '今天';

  // 先按 aiModeRunId 回读整行，抽取口径与 legacy extractStockAnalysis 完全一致
  const runIds = Array.from(new Set(
    analyses
      .map((item: any) => (isPlainObject(item) && !item._error ? positiveInt(item.aiModeRunId) : null))
      .filter((id: number | null): id is number => !!id),
  ));
  const runById = new Map<number, any>();
  await Promise.all(runIds.map(async (id) => {
    const run = await aiModeService.getRunById(id);
    if (run) runById.set(id, run);
  }));

  let cursor = 0;
  let analyzed = 0;
  let failed = 0;
  const failures: Array<{ code: string; name: string; sectorName: string; error: string }> = [];
  const poolItems: PoolItem[] = [];
  const seenPoolCodes = new Set<string>();

  const recommends = sectors.map((sector: any) => {
    const sectorName = String(sector?.sectorName ?? '');
    const sectorCode = sector?.sectorCode ?? null;

    const mappedStocks = (Array.isArray(sector?.stocks) ? sector.stocks : []).map((stock: any) => {
      const index = cursor;
      const batchItem = analyses[index];
      cursor += 1;

      let analysis: string | null = null;
      let errorText: string | null = null;

      if (isPlainObject(batchItem) && batchItem._error) {
        const err = batchItem._error as Record<string, any>;
        errorText = String(err.message || err.errorCode || '逐股分析失败');
      } else if (isPlainObject(batchItem)) {
        const runId = positiveInt(batchItem.aiModeRunId);
        const run = runId ? runById.get(runId) : null;
        if (run) {
          analysis = extractStockAnalysisText({
            runStatus: (run as any).status ?? null,
            errorMessage: (run as any).errorMessage ?? null,
            parseResult: (run as any).parseResult ?? batchItem.data ?? null,
            responseLog: (run as any).responseLog ?? null,
          });
        } else if (isPlainObject(batchItem.data)) {
          analysis = extractStockAnalysisText({ parseResult: batchItem.data });
        }
      }

      if (analysis) analyzed += 1;
      else failed += 1;
      if (!analysis) {
        failures.push({
          code: String(stock?.code ?? ''),
          name: String(stock?.name ?? ''),
          sectorName,
          error: errorText || '模型未返回可用点评',
        });
      }

      const code = String(stock?.code ?? '');
      if (code && stock?.name && !seenPoolCodes.has(code)) {
        seenPoolCodes.add(code);
        poolItems.push({
          code,
          name: String(stock.name),
          type: 'STOCK',
          note: `热点·${sectorName}${sectorCode ? `(${sectorCode})` : ''}`,
          industry: industryByCode[code] ? String(industryByCode[code]) : null,
        });
      }

      return { ...stock, analysis };
    });

    for (const etf of Array.isArray(sector?.etfs) ? sector.etfs : []) {
      const code = String(etf?.code ?? '');
      if (!code || !etf?.name || seenPoolCodes.has(code)) continue;
      seenPoolCodes.add(code);
      poolItems.push({
        code,
        name: String(etf.name),
        type: 'ETF',
        note: `热点ETF·${sectorName}${sectorCode ? `(${sectorCode})` : ''}`,
        industry: null,
      });
    }

    return { ...sector, stocks: mappedStocks };
  });

  // 防御：batch 结果多于输入项说明下标错位，直接失败而不是静默截断
  if (cursor !== stocks.length || analyses.length > stocks.length) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INTERNAL,
      `热点风向聚合下标错位：stocks=${stocks.length}, 已消费=${cursor}, analyses=${analyses.length}`,
    );
  }

  // ② 业务幂等键：同交易日 + 同一批次（代码/名称/类型/行业）复算同一键，
  //    写节点据此识别「这批行已经写过」，重跑不会让股池与账本增长。
  const tradeDate = typeof input.tradeDate === 'string' && input.tradeDate.trim()
    ? input.tradeDate.trim()
    : new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const poolBatchKey = poolItems.length
    ? buildHotspotPoolBatchKey({ period: String(input.period ?? 'today'), tradeDate, rows: poolItems })
    : null;

  return {
    output: {
      recommends,
      stockAnalysis: { analyzed, failed, failures },
      poolItems,
      poolBatchKey,
    },
  };
};

/**
 * 股池写节点结果 → legacy 的 poolSync 计数
 * 影子模式（would_write）下没有真写，计数保持 0，结构键与 legacy 完全一致。
 */
export const hotspotPoolSummaryHandler: NodeHandler = async (_node, ctx) => {
  const prev = isPlainObject(ctx.prevOutput) ? ctx.prevOutput : {};
  const aggregate = isPlainObject(ctx.vars?.hotspotAggregate) ? ctx.vars.hotspotAggregate : {};
  const poolItems = Array.isArray(aggregate.poolItems) ? aggregate.poolItems : [];
  const typeByCode = new Map<string, string>();
  for (const item of poolItems) {
    if (isPlainObject(item) && item.code) typeByCode.set(String(item.code), String(item.type || 'STOCK'));
  }

  const summary = {
    poolStocksCreated: 0,
    poolEtfsCreated: 0,
    poolSkipped: 0,
    errors: [] as string[],
    shadow: prev.shadowBlocked === true,
  };

  if (prev.shadowBlocked === true) {
    const would = isPlainObject(prev.wouldWrite) ? prev.wouldWrite : {};
    return {
      output: {
        ...summary,
        shadowProposal: {
          wouldCreate: Number(would.wouldCreate ?? 0),
          wouldUpdate: Number(would.wouldUpdate ?? 0),
          proposedRows: Array.isArray(would.proposedRows) ? would.proposedRows.length : 0,
          blockReasons: Array.isArray(prev.writeBlockReasons) ? prev.writeBlockReasons : [],
        },
      },
    };
  }

  const rows = Array.isArray(prev.rows) ? prev.rows : [];
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const code = String(row.writeKey ?? '');
    if (row.action === 'CREATED') {
      if (typeByCode.get(code) === 'ETF') summary.poolEtfsCreated += 1;
      else summary.poolStocksCreated += 1;
    } else {
      summary.poolSkipped += 1;
    }
  }

  return { output: summary };
};

/** 主查询提示词透传：写节点输出是对象，不能直接喂给 llm 节点 */
export const hotspotMainInputHandler: NodeHandler = async (_node, ctx) => {
  const input = isPlainObject(ctx.input) ? ctx.input : {};
  const prompt = typeof input.mainInput === 'string' ? input.mainInput : '';
  if (!prompt.trim()) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '热点风向主查询缺少 mainInput（提示词未组装）');
  }
  return { output: prompt };
};

/** 主查询结果归一化（与周度复盘共用同一实现，保证 AiModeRunResult 形状一致） */
export const hotspotQueryNormalizeHandler: NodeHandler = async (_node, ctx) => {
  return { output: await buildAiModeRunOutput(ctx, '热点风向查询') };
};

/** 终态汇总：主查询结果 + 聚合推荐 + 股池计数（service 直接按此结构回前端） */
export const hotspotQueryFinalizeHandler: NodeHandler = async (_node, ctx) => {
  const prev = isPlainObject(ctx.prevOutput) ? ctx.prevOutput : {};
  const aggregate = isPlainObject(ctx.vars?.hotspotAggregate) ? ctx.vars.hotspotAggregate : {};
  const pool = isPlainObject(ctx.vars?.poolSync) ? ctx.vars.poolSync : {};
  return {
    output: {
      result: prev.result ?? null,
      aiModeRunId: prev.aiModeRunId ?? null,
      recommends: Array.isArray(aggregate.recommends) ? aggregate.recommends : [],
      stockAnalysis: isPlainObject(aggregate.stockAnalysis) ? aggregate.stockAnalysis : null,
      // 只回 legacy 的 4 个键，影子模式的 shadowProposal 留在 step trace 里供审计
      poolSync: {
        poolStocksCreated: Number(pool.poolStocksCreated ?? 0),
        poolEtfsCreated: Number(pool.poolEtfsCreated ?? 0),
        poolSkipped: Number(pool.poolSkipped ?? 0),
        errors: Array.isArray(pool.errors) ? pool.errors : [],
      },
    },
  };
};
