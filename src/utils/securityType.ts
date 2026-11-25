/**
 * 证券类型识别（股票/ETF/可转债）
 * 基于证券代码前缀规则，口径与前端 utils/securityType.js、股池 security_type 数据字典（STOCK/ETF/CB）一致。
 * 为什么用代码规则而非查表：复盘持股（review_holdings）无类型字段，代码规则确定性高且零依赖。
 *
 * @param name 证券名称（可选）。新债申购/配售代码（如 713016 百龙发债）不在 1[12] 前缀规则内，
 *             只能靠名称里的「发债 / 配债 / 转债」识别为可转债，避免被误判为股票。
 */
export function classifySecurityType(
  code: string | number,
  name?: string | null,
): 'STOCK' | 'ETF' | 'CB' {
  const n = String(name ?? '');
  // ETF 优先：如「可转债ETF」应判为 ETF 而非 CB
  if (/ETF/i.test(n)) return 'ETF';
  // 新债申购/配售简称通常含「发债 / 配债 / 转债」，如 713016 百龙发债
  if (/转债|发债|配债/.test(n)) return 'CB';
  const c = String(code ?? '').trim();
  // ETF：沪市 51/56/58 开头（如 510300/560010/588000）、深市 159 开头（如 159915）
  if (/^(5[168]\d{4}|159\d{3})$/.test(c)) return 'ETF';
  // 债券/可转债：沪市 11 开头（110/113/118 转债）、深市 12 开头（123/127/128 转债）
  if (/^1[12]\d{4}$/.test(c)) return 'CB';
  // 其余（600/000/300/688 等）默认为股票
  return 'STOCK';
}

/**
 * 价格小数位：股票 2 位；ETF/可转债 3 位
 * 为什么按证券类型区分：ETF/转债单价金额小（如 1.234），统一 2 位会丢失有效精度
 * 注：数据库价格列仍为 DECIMAL(10,3)（单列无法按行变精度），落库时按此位数舍入
 */
export function priceDigitsOf(code: string | number | null | undefined): number {
  return classifySecurityType(String(code ?? '')) === 'STOCK' ? 2 : 3;
}

/** 按证券类型舍入价格（decimal 列需传字符串，非法值原样返回） */
export function roundPriceByType(
  value: number | string | null | undefined,
  code: string | number | null | undefined,
): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? '');
  return n.toFixed(priceDigitsOf(code));
}

/**
 * 按智能体名称推断其适配的证券类型。
 * 名称不含类型关键字（如「多角色持仓分析」）返回 null，表示不做类型限制。
 */
export function inferAiModeSecurityType(
  modeName: string | null | undefined,
): 'STOCK' | 'ETF' | 'CB' | null {
  const name = String(modeName ?? '');
  if (!name) return null;
  if (name.includes('可转债')) return 'CB';
  if (/ETF/i.test(name)) return 'ETF';
  if (name.includes('股票')) return 'STOCK';
  return null;
}

/** 类型中文名（AI 复盘 prompt 标注用） */export const SECURITY_TYPE_LABEL: Record<'STOCK' | 'ETF' | 'CB', string> = {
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
