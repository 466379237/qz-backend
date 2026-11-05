/**
 * 股票测评输出枚举（单一事实源）
 *
 * 为什么单独抽文件：`outputContract.handler` 与 `stockEval.provider` 都需要这些枚举，
 * 而 provider 在 B5 引入了工作流引擎（engine → handlers → outputContract），
 * 若枚举仍定义在 provider 内会形成「模块初始化前访问」的循环依赖。
 * 本文件无任何业务依赖，作为叶子模块被双方引用。
 */

/** 固定建议枚举 */
export const STOCK_EVAL_SUGGEST_VALUES = ['关注', '观望', '不建议'] as const;
export type StockEvalSuggest = (typeof STOCK_EVAL_SUGGEST_VALUES)[number];

export const STOCK_EVAL_VOLUME_CHANGE_VALUES = ['放量', '缩量', '平量'] as const;
export const STOCK_EVAL_STABILIZED_VALUES = ['是', '否', '不适用'] as const;
export const STOCK_EVAL_SECTOR_LINKED_VALUES = ['是', '否', '弱联动'] as const;
