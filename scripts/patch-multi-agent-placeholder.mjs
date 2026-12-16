/**
 * 幂等补丁：强化「股票AI测评（多角色）」模式的提示词，防止模型复刻示例占位文案。
 *
 * 背景：模式示例 JSON 的字段「值」是字段含义说明（如「建议理由（白话）」「综合评估（白话，先结论）」），
 * 部分股票 AI 直接把这些占位文字原样当作结果返回，导致复盘页展示「建议理由（白话）」。
 * 本脚本在 system_prompt 最前面插入一段「最高优先级——防复刻示例」约束（含 suggest 以任务额外约束为准），
 * 已包含该标记则跳过（幂等）。
 *
 * 运行：node scripts/patch-multi-agent-placeholder.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const MODE_ID = 8;
const MODE_NAME = '股票AI测评（多角色）';
const MARK = '【最高优先级——防复刻示例】';

const HARDENING =
`【最高优先级——防复刻示例】
1. 下方示例 JSON 中的中文字符串（如「建议理由（白话）」「综合评估（白话，先结论）」「多头观点摘要（白话）」「操作建议（白话，仅参考）」等）仅为字段含义的示意说明，并非可用的字段值。禁止把这些说明文字原样作为任何字段的值输出。
2. 所有叙述性字段（roleViews、assessment、advice、reason、summary、sectorAnalysis、trendAnalysis、mainForceAnalysis 等）必须针对当前股票写出 ≥1 句真实的白话分析；数据缺失时写「缺少<具体数据名>数据，无法判断」（禁止照抄 XX 等占位词），不得复刻示例占位文字。
3. suggest 的取值以本次任务最后给出的额外约束为准；若任务额外要求把 suggest 改为「继续持有/减仓/卖出」等其它枚举，必须遵守任务约束，忽略本示例中的 suggest 值。

`;

async function main() {
  const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL });
  try {
    const [[row]] = await conn.execute(
      'SELECT id, mode_name, system_prompt FROM ai_modes WHERE id = ? AND deleted_at IS NULL',
      [MODE_ID],
    );
    if (!row) throw new Error(`未找到 ai_modes id=${MODE_ID}`);
    if (String(row.mode_name) !== MODE_NAME) {
      console.warn(`⚠ 注意：ai_modes id=${MODE_ID} 模式名与预期不符（实际「${row.mode_name}」），以实际数据为准。`);
    }
    const prompt = String(row.system_prompt || '');
    if (prompt.includes(MARK)) {
      console.log(`⏭ 已包含「${MARK}」，跳过（幂等）。`);
      return;
    }
    const next = HARDENING + prompt;
    await conn.execute('UPDATE ai_modes SET system_prompt = ?, updated_at = NOW() WHERE id = ?', [next, MODE_ID]);
    console.log(`✔ 已为 ai_modes id=${MODE_ID}（${row.mode_name}）前置防复刻约束，共 ${prompt.length} 字符 → ${next.length} 字符。`);
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});