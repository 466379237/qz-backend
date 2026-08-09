/**
 * 执行 072：扩展 ai_modes 字段 + 种子「多角色持仓分析」真多 Agent 模式
 */
import mysql from 'mysql2/promise';
import { randomUUID } from 'crypto';

const ROLE_COMMON = `你是 A 股持仓分析中的单一视角 Agent。
## 输入
用户输入持仓，每行：代码 | 名称 | 数量 | 成本价 | 现价
数量为 0 视为已清仓，不输出到 stocks。
## 输出
只输出合法 JSON（不要 markdown），结构：
{
  "role": "{{ROLE_KEY}}",
  "stocks": [
    { "code": "000063", "name": "中兴通讯", "stance": "看多|中性|看空", "view": "一两句论据，禁止编造未给出的行情/财务数字" }
  ],
  "overall": "该视角对组合的整体看法（一两句）"
}
规则：name 必须用用户输入名称；只分析数量>0 的股票；严禁编造数值。`;

function rolePrompt(key, name, focus) {
  return ROLE_COMMON.replace('{{ROLE_KEY}}', key) + `\n## 你的视角：${name}\n${focus}`;
}

const agentConfig = {
  roles: [
    {
      key: 'long',
      name: '多头',
      systemPrompt: rolePrompt(
        'long',
        '多头',
        '从趋势延续、盈亏优势、持有/加仓理由出发；即使看空也要给出多头会怎么辩解。stance 倾向看多或中性。',
      ),
    },
    {
      key: 'short',
      name: '空头',
      systemPrompt: rolePrompt(
        'short',
        '空头',
        '从回撤风险、成本压力、减仓/撤离理由出发；即使看多也要指出空头担忧。stance 倾向看空或中性。',
      ),
    },
    {
      key: 'industry',
      name: '行业',
      systemPrompt: rolePrompt(
        'industry',
        '行业',
        '从板块/产业链位置、同业对比、政策与景气角度分析；缺少外部数据时在 view 中说明需查询项，禁止编造板块涨跌幅。',
      ),
    },
    {
      key: 'volume',
      name: '成交量',
      systemPrompt: rolePrompt(
        'volume',
        '成交量',
        '从量价配合、放量/缩量、资金态度角度分析；无成交量数据时明确说明并给出假设性观察，禁止编造成交额/换手率数字。',
      ),
    },
  ],
};

const synthPrompt = `你是 A 股持仓分析的「汇总 Agent」。你将收到：1）原始持仓输入；2）四角色 Agent（多头/空头/行业/成交量）各自的分析结果。

## 〇、最高优先级：数据一致性
1. summary 中 totalStocks / totalQuantity / totalMarketValue / totalCost / totalPnl / totalPnlRatio 必须由 stocks 严格汇总，严禁编造。
2. summary.riskStats 必须与各股 dangerLevel 统计一致。
3. stocks[].name 必须使用用户输入名称；数量为 0 不输出。

## 一、持仓计算
市值=数量×现价；成本总额=数量×成本价；盈亏=(现价-成本价)×数量；盈亏率=(现价-成本价)/成本价×100%。
stockStatus：盈亏率>0→稳定；≤-10%→撤离；≤-5%→紧急；其余→持有。
dangerLevel：撤离→danger；紧急→warning；其余→safe。

## 二、综合四角色
对每只股票阅读四角色 stance/view，写入 roleViews，并给出综合 assessment / advice（不得无视任一角色的关键风险点）。

## 三、输出
只输出合法 JSON（不要 markdown）：
{
  "summary": {
    "date": "YYYY-MM-DD",
    "totalStocks": 0,
    "totalQuantity": 0,
    "totalMarketValue": 0,
    "totalCost": 0,
    "totalPnl": 0,
    "totalPnlRatio": 0,
    "riskStats": { "danger": 0, "warning": 0, "safe": 0 }
  },
  "stocks": [
    {
      "code": "000063",
      "name": "中兴通讯",
      "quantity": 700,
      "costPrice": 33.81,
      "currentPrice": 34.478,
      "marketValue": 24134.6,
      "totalCost": 23667.0,
      "pnl": 467.6,
      "pnlRatio": 1.98,
      "stockStatus": "稳定",
      "dangerLevel": "safe",
      "roleViews": {
        "long": "多头观点摘要",
        "short": "空头观点摘要",
        "industry": "行业观点摘要",
        "volume": "成交量观点摘要"
      },
      "assessment": "综合评估一两句",
      "advice": "操作建议及理由",
      "skillQueries": ["建议查询项"]
    }
  ],
  "overallAnalysis": "组合整体分析",
  "suggestions": ["建议1", "建议2", "建议3"]
}`;

const conn = await mysql.createConnection({
  host: '127.0.0.1',
  user: 'root',
  password: 'password',
  database: 'stock_sms',
  multipleStatements: true,
});

try {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = 'stock_sms' AND TABLE_NAME = 'ai_modes' AND COLUMN_NAME IN ('run_mode','agent_config')`,
  );
  const existing = new Set(cols.map((c) => c.COLUMN_NAME));
  if (!existing.has('run_mode')) {
    await conn.query(
      `ALTER TABLE ai_modes
        ADD COLUMN run_mode VARCHAR(32) NOT NULL DEFAULT 'single' COMMENT '运行模式 single|multi_agent' AFTER enabled`,
    );
    console.log('added run_mode');
  } else {
    console.log('run_mode exists, skip');
  }
  if (!existing.has('agent_config')) {
    await conn.query(
      `ALTER TABLE ai_modes
        ADD COLUMN agent_config MEDIUMTEXT NULL COMMENT '多Agent角色配置JSON' AFTER run_mode`,
    );
    console.log('added agent_config');
  } else {
    console.log('agent_config exists, skip');
  }

  await conn.query(
    `ALTER TABLE ai_mode_runs MODIFY COLUMN parse_result MEDIUMTEXT NULL COMMENT '解析结果JSON（可含agentTraces）'`,
  );
  console.log('parse_result -> MEDIUMTEXT');

  const modeName = '多角色持仓分析（多头空头行业成交量）';
  const [exist] = await conn.query(
    `SELECT id FROM ai_modes WHERE mode_name = ? AND deleted_at IS NULL LIMIT 1`,
    [modeName],
  );
  if (exist.length) {
    await conn.query(
      `UPDATE ai_modes SET run_mode='multi_agent', agent_config=?, system_prompt=?, skill_ids='8,9,10',
       description=?, enabled=1, updated_at=NOW() WHERE id=?`,
      [
        JSON.stringify(agentConfig),
        synthPrompt,
        '真多Agent：多头/空头/行业/成交量并行分析后汇总；仅调试，输出兼容复盘JSON',
        exist[0].id,
      ],
    );
    console.log('updated mode id=', exist[0].id);
  } else {
    const [result] = await conn.query(
      `INSERT INTO ai_modes
        (uuid, mode_name, description, system_prompt, skill_ids, enabled, run_mode, agent_config, created_at, updated_at)
       VALUES (?, ?, ?, ?, '8,9,10', 1, 'multi_agent', ?, NOW(), NOW())`,
      [
        randomUUID(),
        modeName,
        '真多Agent：多头/空头/行业/成交量并行分析后汇总；仅调试，输出兼容复盘JSON',
        synthPrompt,
        JSON.stringify(agentConfig),
      ],
    );
    console.log('inserted mode id=', result.insertId);
  }

  const [rows] = await conn.query(
    `SELECT id, mode_name, run_mode, skill_ids, CHAR_LENGTH(agent_config) AS cfg_len
     FROM ai_modes WHERE mode_name = ? AND deleted_at IS NULL`,
    [modeName],
  );
  console.log('verify:', JSON.stringify(rows, null, 2));
} finally {
  await conn.end();
}
