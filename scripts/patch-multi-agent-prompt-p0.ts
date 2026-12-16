/**
 * P0 提示词补丁：升级存量多角色模式（ai_modes.agent_config / system_prompt）
 *
 * 只处理「模板原文」：
 *   1) 角色提示词：删除多空跨角色义务与「暂无法确认」许可，统一缺数据表达，
 *      并在视角段后加【视角段结束】标记（合并模式据此剥离输出示例）；
 *   2) 汇总 system_prompt：统一缺数据表达；证券测评类模板移除服务端权威字段输出要求。
 * 已被自定义（找不到模板标记）的角色/提示词一律跳过并逐条打印原因，不整段覆盖。
 *
 * 幂等：已含【视角段结束】或「服务端权威回填字段」的提示词不会重复写入。
 * 运行：npx tsx scripts/patch-multi-agent-prompt-p0.ts
 * 预览：npx tsx scripts/patch-multi-agent-prompt-p0.ts --dry-run
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import {
  upgradeStoredRolePrompt,
  upgradeStoredSystemPrompt,
} from '../src/modules/data-analysis/providers/agentPromptCompat.js';

interface ModeRow {
  id: number;
  mode_name: string;
  system_prompt: string | null;
  agent_config: string | null;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL });
  let patchedModes = 0;
  let patchedSystemPrompts = 0;
  let patchedRoles = 0;
  const skipped: string[] = [];

  try {
    const [rows] = await conn.execute(
      `SELECT id, mode_name, system_prompt, agent_config
         FROM ai_modes
        WHERE run_mode = 'multi_agent' AND deleted_at IS NULL
        ORDER BY id`,
    );
    for (const row of rows as ModeRow[]) {
      const update: Record<string, string> = {};
      let changed = false;

      // 1) 汇总 system_prompt
      const systemResult = upgradeStoredSystemPrompt(row.system_prompt || '');
      if (systemResult.status === 'changed') {
        update.system_prompt = systemResult.value;
        changed = true;
        patchedSystemPrompts += 1;
        console.log(`  · mode#${row.id}「${row.mode_name}」system_prompt：${systemResult.reason}`);
      } else if (systemResult.status === 'custom') {
        skipped.push(`mode#${row.id}「${row.mode_name}」system_prompt：${systemResult.reason}`);
      }

      // 2) 四角色提示词
      if (row.agent_config) {
        try {
          const cfg = JSON.parse(row.agent_config);
          let roleChanged = false;
          if (Array.isArray(cfg?.roles)) {
            for (const role of cfg.roles) {
              const result = upgradeStoredRolePrompt(String(role?.systemPrompt || ''), String(role?.key || ''));
              if (result.status === 'changed') {
                role.systemPrompt = result.value;
                roleChanged = true;
                patchedRoles += 1;
                console.log(`  · mode#${row.id}「${row.mode_name}」角色「${role?.name || role?.key}」：${result.reason}`);
              } else if (result.status === 'custom') {
                skipped.push(
                  `mode#${row.id}「${row.mode_name}」角色「${role?.name || role?.key}」：${result.reason}`,
                );
              }
            }
          }
          if (roleChanged) {
            update.agent_config = JSON.stringify(cfg);
            changed = true;
          }
        } catch (error: any) {
          skipped.push(`mode#${row.id}「${row.mode_name}」agent_config 解析失败：${error?.message || error}`);
        }
      }

      if (changed) {
        patchedModes += 1;
        if (!dryRun) {
          const sets = Object.keys(update).map((key) => `\`${key}\` = ?`);
          await conn.execute(
            `UPDATE ai_modes SET ${sets.join(', ')}, updated_at = NOW() WHERE id = ?`,
            [...Object.values(update), row.id],
          );
        }
      }
    }

    console.log(
      `${dryRun ? '[dry-run] 预览：' : '完成：'}共 ${(rows as ModeRow[]).length} 个多角色模式，`
      + `更新 ${patchedModes} 个（system_prompt ${patchedSystemPrompts} 处，角色提示词 ${patchedRoles} 处），`
      + `跳过自定义 ${skipped.length} 处。`,
    );
    if (skipped.length) {
      console.log('跳过明细（未覆盖自定义内容）：');
      for (const item of skipped) console.log(`  ⏭ ${item}`);
    }
    if (dryRun) console.log(' 当前为预览，去掉 --dry-run 即执行写入。');
  } finally {
    await conn.end();
  }
}

main().catch((error) => {
  console.error('P0 提示词补丁执行失败:', error?.message || error);
  process.exitCode = 1;
});
