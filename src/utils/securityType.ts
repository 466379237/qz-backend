/**
 * 证券类型识别（股票/ETF/可转债）
 * 基于证券代码前缀规则，口径与前端 utils/securityType.js、股池 security_type 数据字典（STOCK/ETF/CB）一致。
 * 为什么用代码规则而非查表：复盘持股（review_holdings）无类型字段，代码规则确定性高且零依赖。
 */
export function classifySecurityType(code: string | number): 'STOCK' | 'ETF' | 'CB' {
  const c = String(code ?? '').trim();
  // ETF：沪市 51/56/58 开头（如 510300/560010/588000）、深市 159 开头（如 159915）
  if (/^(5[168]\d{4}|159\d{3})$/.test(c)) return 'ETF';
  // 债券/可转债：沪市 11 开头（110/113/118 转债）、深市 12 开头（123/127/128 转债）
  if (/^1[12]\d{4}$/.test(c)) return 'CB';
  // 其余（600/000/300/688 等）默认为股票
  return 'STOCK';
}

/** 类型中文名（AI 复盘 prompt 标注用） */
export const SECURITY_TYPE_LABEL: Record<'STOCK' | 'ETF' | 'CB', string> = {
  STOCK: '股票',
  ETF: 'ETF',
  CB: '可转债',
};

/** 类型复盘关注点提示（逐股 prompt 标注用，引导模型按类型聚焦） */
export const SECURITY_TYPE_FOCUS: Record<'STOCK' | 'ETF' | 'CB', string> = {
  STOCK: '关注趋势形态、技术指标（DK/BOLL/SKDJ/MACD）、网格档位与警戒/撤离价、策略方案',
  ETF: '关注跟踪指数与板块联动、成交量/流动性、网格区间、溢价折价',
  CB: '关注价格区间（面值/强赎线）、溢价率、正股联动、网格博弈',
};
