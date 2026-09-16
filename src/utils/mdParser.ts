/**
 * Markdown 表格 / CSV 解析工具
 * 解析持仓数据表格，支持两种格式：
 *
 * 格式一（Markdown 管道分隔）：
 *   证券代码 | 证券名称 | 持仓数量 | 最新价格（元） | 成本价（元）
 *   000333   | 美的集团 | 300      | 77.010         | 76.456
 *
 * 格式二（CSV/逗号分隔）：
 *   代码,名称,数量,最新价,成本价,市值,盈亏,盈亏率
 *   000001,平安银行,1000,11.20,10.50,11200,700,6.67
 *
 * 两种格式列顺序一致：第4列=最新价，第5列=成本价
 */

export interface ParsedHoldingRow {
  stockCode: string
  stockName: string
  quantity: number
  latestPrice: number
  costPrice: number
}

/** CSV 表头关键词，用于跳过表头行 */
const CSV_HEADER_PATTERN = /^(代码|证券|stock|名称|数量|成本|最新|现价|市值|盈亏|价格)/i;

/**
 * 判断一行是否为 CSV 分隔行（纯数字/标点，如 "------,------,------"）
 */
function isCsvSeparatorLine(line: string): boolean {
  return /^[\s\-,\.\t]+$/.test(line);
}

/**
 * 从证券名称字段提取纯名称：
 * - 名称可能是 Markdown 链接（如 [科远智慧](encyclopedia://xxx)），只取链接文本「科远智慧」
 * - 链接后若粘连源数据残留（如 [机器人](encyclopedia://xxx)PH），一并丢弃残留只取链接文本
 */
function extractStockName(raw: string): string {
  const linkMatch = raw.match(/\[([^\]]+)\]\([^)]*\)/)
  const name = linkMatch ? linkMatch[1] : raw
  // 统一处理 \*ST → *ST（如 \*ST闻泰 → *ST闻泰）
  return name.replace(/\\\*/g, '*').trim()
}

/**
 * 解析 Markdown 表格或 CSV 文本内容
 * @param content 表格文本
 * @returns 解析后的持仓行数组
 */
export function parseMdTable(content: string): ParsedHoldingRow[] {
  const lines = content.trim().split('\n')
  const results: ParsedHoldingRow[] = []

  // 检测格式：如果第一行数据行包含 | 则视为 Markdown 管道格式，否则视为 CSV 格式
  const isPipeFormat = lines.some(line => line.includes('|'))

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue

    if (isPipeFormat) {
      // === Markdown 管道格式 ===
      // 跳过表头行：包含"证券"等字段名
      if (/证券/.test(line)) continue
      // 跳过分隔行：包含 "---|---" 等
      if (/^[\s\|\.\-]+$/.test(line)) continue

      const parts = line.split('|').map(s => s.trim())
      if (parts.length < 5) continue

      // 管道格式列顺序：stockCode | stockName | quantity | latestPrice | costPrice
      const stockCode = parts[0]
      const stockName = extractStockName(parts[1])
      const quantity = parseInt(parts[2], 10)
      const latestPrice = parseFloat(parts[3])
      const costPrice = parseFloat(parts[4])

      if (isNaN(quantity) || isNaN(latestPrice) || isNaN(costPrice)) continue
      if (!stockCode || !stockName) continue

      results.push({ stockCode, stockName, quantity, latestPrice, costPrice })
    } else {
      // === CSV / 逗号/空格/制表符分隔格式 ===
      // 跳过表头行
      if (CSV_HEADER_PATTERN.test(line)) continue
      // 跳过分隔行
      if (isCsvSeparatorLine(line)) continue

      // 按逗号、制表符、或多个空白字符分割
      const parts = line.split(/[,\t，\s]+/).filter(p => p.length > 0)
      if (parts.length < 3) continue

      const stockCode = parts[0].replace(/\D/g, '').padStart(6, '0')
      const stockName = extractStockName(parts[1])
      const quantity = parseInt(parts[2], 10)

      // CSV 格式列顺序：stockCode | stockName | quantity | latestPrice | costPrice | ...
      // 与管道格式保持一致，第4列=最新价，第5列=成本价
      // 至少需要前 5 列才有价格数据；不足 5 列时 latestPrice/costPrice 设为 0
      const latestPrice = parts.length >= 4 ? parseFloat(parts[3]) || 0 : 0
      const costPrice = parts.length >= 5 ? parseFloat(parts[4]) || 0 : 0

      if (isNaN(quantity) || quantity <= 0) continue
      if (!stockCode || !stockName) continue

      results.push({ stockCode, stockName, quantity, latestPrice, costPrice })
    }
  }

  return results
}
