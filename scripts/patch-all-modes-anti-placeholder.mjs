/**
 * 幂等补丁：把「禁止输出占位说明文字」严格禁令固化进所有 AI 模式的 DB 提示词。
 *
 * 背景：模式提示词示例 JSON 的字段「值」是含义说明（如「综合评估一两句（白话，先结论）」），
 * 部分模型把占位说明原样复刻为结果透出到前端。运行期已有 注入+检测+整股重做+净化 防线，
 * 本脚本进一步把禁令直接写入 DB（system_prompt 与 multi_agent 角色 agent_config.roles[].systemPrompt），
 * 保证即使绕过服务层直接取提示词也带禁令；发现占位废话 → 该股票整体作废重新分析。
 *
 * 与 src/services/aiMode.service.ts 中 ANTI_PLACEHOLDER_RULE 文本保持一致（含整股重做条款）。
 * 已包含新/旧标记的提示词跳过（幂等）。
 *
 * 运行：node scripts/patch-all-modes-anti-placeholder.mjs（cwd 为 qz-backend）
 * 预览：node scripts/patch-all-modes-anti-placeholder.mjs --dry-run
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const MARKER = '【最高优先级——禁止输出占位说明文字】';
const LEGACY_MARKERS = ['【最高优先级——防复刻示例】'];

const RULE = `${MARKER}
1. 本提示词示例结构中的中文字符串（如「综合评估一两句（白话，先结论）」「操作建议及理由（白话，仅参考）」「多头观点摘要（白话）」「建议1（白话）」等）仅是字段含义的示意说明，不是可用值；严禁把这类说明文字原样作为任何字段的值输出。
2. 所有叙述性字段（assessment、advice、reason、roleViews、view、summary、overallAnalysis、suggestions、sectorAnalysis、trendAnalysis、mainForceAnalysis 等）必须针对当前股票写出真实、具体的白话分析；数据缺失时统一写「缺少<具体数据名>数据，无法判断」（如「缺少成交量数据，无法判断」），禁止写「暂无法确认」「暂无权威数据」「XX」「<具体数据名>」等占位说明。
3. 本约束为严格禁止项：任何字段出现占位说明文字，系统检测到后将把该只股票整体作废并强制重新分析，不会接受局部修补。

`;

function needsRule(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  if (s.includes(MARKER)) return false;
  return !LEGACY_MARKERS.some((m) => s.includes(m));
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL });
  let patchedModes = 0;
  let patchedPrompts = 0;
  let patchedRoles = 0;
  try {
    const [rows] = await conn.execute(
      'SELECT id, mode_name, run_mode, system_prompt, agent_config FROM ai_modes WHERE deleted_at IS NULL',
    );
    for (const row of rows) {
      let changed = false;
      const update = {};

      // 1. system_prompt 注入禁令
      if (needsRule(row.system_prompt)) {
        update.system_prompt = `${RULE}${row.system_prompt}`;
        changed = true;
        patchedPrompts += 1;
        console.log(`  · mode#${row.id}「${row.mode_name}」system_prompt 注入禁令`);
      }

      // 2. multi_agent 角色配置逐角色注入
      if (row.run_mode === 'multi_agent' && row.agent_config) {
        try {
          const cfg = JSON.parse(row.agent_config);
          if (Array.isArray(cfg?.roles)) {
            let roleChanged = false;
            for (const role of cfg.roles) {
              if (needsRule(role.systemPrompt)) {
                role.systemPrompt = `${RULE}${role.systemPrompt}`;
                roleChanged = true;
                patchedRoles += 1;
                console.log(`  · mode#${row.id}「${row.mode_name}」角色「${role.name || role.key}」注入禁令`);
              }
            }
            if (roleChanged) {
              update.agent_config = JSON.stringify(cfg);
              changed = true;
            }
          }
        } catch (e) {
          console.warn(`⚠ mode#${row.id}「${row.mode_name}」agent_config 解析失败，跳过角色注入：${e.message}`);
        }
      }

      if (changed) {
        patchedModes += 1;
        if (!dryRun) {
          const sets = Object.keys(update).map((k) => `\`${k}\` = ?`);
          await conn.execute(
            `UPDATE ai_modes SET ${sets.join(', ')}, updated_at = NOW() WHERE id = ?`,
            [...Object.values(update), row.id],
          );
        }
      }
    }
    console.log(
      `${dryRun ? '[dry-run] 预览：' : '完成：'}共 ${rows.length} 个模式，` +
      `更新 ${patchedModes} 个模式（system_prompt ${patchedPrompts} 处，角色提示词 ${patchedRoles} 处）。` +
      (dryRun ? ' 当前为预览，去掉 --dry-run 即执行写入。' : ''),
    );
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('补丁执行失败:', e.message);
  process.exitCode = 1;
});
