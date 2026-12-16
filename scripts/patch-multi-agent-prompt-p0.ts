/**
 * 存量提示词 P0 收敛补丁（幂等，可 dry-run）
 *
 * 背景：多角色模式的 system_prompt 与 agent_config.roles[].systemPrompt 已落在 ai_modes 表里，
 * 单改脚本模板不会回溯存量数据。本补丁把 P0 的三处收敛直接写回 DB：
 *   1) 删除跨角色义务（“即使看空也要给多头辩解 / 即使看多也要指出空头担忧”）；
 *   2) 缺数据表达统一为「缺少<具体数据名>数据，无法判断」；
 *   3) 股票/ETF/可转债测评提示词移除服务端可回填字段
 *      （quantity/costPrice/currentPrice/marketValue/totalCost/pnl/pnlRatio/stockStatus/skillQueries）。
 *
 * 安全边界：
 *   - 只处理「模板原文」：未命中模板特征（疑似自定义）逐条打印原因并跳过；
 *   - 已含 P0 标记的模式/角色幂等跳过；
 *   - 不改角色数量、不改 roleViews 四键、不改 executionMode、不删任何模式；
 *   - 不是“一键可回滚”的迁移：执行前请先备份 ai_modes（见 PATCH-GUIDE 第 5.2 节）。
 *
 * 运行（cwd 为 qz-backend）：
 *   预览：npm run patch:multi-agent-prompt-p0 -- --dry-run
 *   执行：npm run patch:multi-agent-prompt-p0
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import {
  applyP0ToRolePrompt,
  applyP0ToSystemPrompt,
} from '../src/modules/data-analysis/providers/agentPromptCompat.js';

interface ModeRow {
  id: number;
  mode_name: string;
  run_mode: string | null;
  system_prompt: string | null;
  agent_config: string | null;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const uri = process.env.DATABASE_URL;
  if (!uri) {
    console.error('缺少 DATABASE_URL，无法连接数据库。');
    process.exit(1);
  }
  const conn = await mysql.createConnection({ uri });
  let updatedModes = 0;
  let updatedPrompts = 0;
  let updatedRoles = 0;
  const skipDetails: string[] = [];
  try {
    const [rows] = await conn.execute(
      'SELECT id, mode_name, run_mode, system_prompt, agent_config FROM ai_modes WHERE deleted_at IS NULL ORDER BY id',
    );
    const modes = rows as ModeRow[];
    for (const mode of modes) {
      const update: Record<string, string> = {};
      const label = `mode#${mode.id}「${mode.mode_name}」`;

      // 1) system_prompt 收敛
      const promptResult = applyP0ToSystemPrompt(String(mode.system_prompt || ''));
      if (promptResult.changed) {
        update.system_prompt = promptResult.prompt;
        updatedPrompts += 1;
        console.log(`  · ${label} system_prompt 已收敛${promptResult.reasons.length ? `（${promptResult.reasons.join('；')}）` : ''}`);
      } else if (promptResult.reasons.length) {
        skipDetails.push(`${label} system_prompt：${promptResult.reasons.join('；')}`);
      }

      // 2) 多角色角色提示词收敛（不剥离输出契约，并行模式仍按角色结构输出）
      if (mode.run_mode === 'multi_agent' && mode.agent_config) {
        try {
          const cfg = JSON.parse(mode.agent_config);
          if (Array.isArray(cfg?.roles)) {
            let roleChanged = false;
            for (const role of cfg.roles) {
              const roleLabel = `${label} 角色「${role?.name || role?.key || '未命名'}」`;
              const roleResult = applyP0ToRolePrompt(String(role?.systemPrompt || ''));
              if (roleResult.changed) {
                role.systemPrompt = roleResult.prompt;
                roleChanged = true;
                updatedRoles += 1;
                console.log(`  · ${roleLabel} 已收敛`);
              } else if (roleResult.reasons.length) {
                skipDetails.push(`${roleLabel}：${roleResult.reasons.join('；')}`);
              }
            }
            if (roleChanged) update.agent_config = JSON.stringify(cfg);
          }
        } catch (error: any) {
          skipDetails.push(`${label} agent_config 解析失败：${error?.message || error}`);
        }
      }

      if (Object.keys(update).length) {
        updatedModes += 1;
        if (!dryRun) {
          const sets = Object.keys(update).map((key) => `\`${key}\` = ?`);
          await conn.execute(
            `UPDATE ai_modes SET ${sets.join(', ')}, updated_at = NOW() WHERE id = ?`,
            [...Object.values(update), mode.id],
          );
        }
      }
    }

    console.log(
      `\n${dryRun ? '[dry-run] 预览：' : '完成：'}共 ${modes.length} 个模式，` +
      `更新 ${updatedModes} 个模式（system_prompt ${updatedPrompts} 处，角色提示词 ${updatedRoles} 处）。` +
      (dryRun ? ' 当前为预览，去掉 --dry-run 即执行写入。' : ''),
    );
    if (skipDetails.length) {
      console.log(`\n跳过明细（${skipDetails.length} 条）：`);
      for (const detail of skipDetails) console.log(`  - ${detail}`);
    }
  } finally {
    await conn.end();
  }
}

main().catch((error: any) => {
  console.error('补丁执行失败:', error?.message || error);
  process.exitCode = 1;
});
