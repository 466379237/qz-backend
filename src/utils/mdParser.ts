/**
 * Markdown 表格解析工具
 * 解析 data.md 格式的持仓数据表格
 * 输入格式：
 *   证券代码 | 证券名称 | 持仓数量 | 最新价格（元） | 成本价（元）
 *   000333   | 美的集团 | 300      | 77.010         | 76.456
 */

export interface ParsedHoldingRow {
  stockCode: string
  stockName: string
  quantity: number
  latestPrice: number
  costPrice: number
}

/**
 * 解析 Markdown 表格文本内容
 * @param content 表格文本
 * @returns 解析后的持仓行数组
 */
export function parseMdTable(content: string): ParsedHoldingRow[] {
  const lines = content.trim().split('\n')
  const results: ParsedHoldingRow[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue

    // 跳过表头行（第1行）：包含"证券代码"等字段名
    if (i === 0 && /证券/.test(line)) continue

    // 跳过分隔行（第2行）：包含 "---|---" 等
    if (/^[\s\|\.\-]+$/.test(line)) continue

    // 按 | 分割字段
    const parts = line.split('|').map(s => s.trim())
    if (parts.length < 5) continue

    const stockCode = parts[0]
    const stockName = parts[1]
    const quantity = parseInt(parts[2], 10)
    const latestPrice = parseFloat(parts[3])
    const costPrice = parseFloat(parts[4])

    if (isNaN(quantity) || isNaN(latestPrice) || isNaN(costPrice)) continue
    if (!stockCode || !stockName) continue

    results.push({ stockCode, stockName, quantity, latestPrice, costPrice })
  }

  return results
}
