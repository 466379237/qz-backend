/**
 * 一次性优化「多角色测评」AI 模式提示词（ai_modes id=8/12/13，个人复盘逐股链路实际使用）
 *
 * 背景：系统提示词表达规则「缺数据说『暂无法确认/暂无权威数据』」与逐股输入的
 * 「结构化 analysis 快照不可用输出 null」规则冲突，模型在数据齐全时也输出
 * 「暂无权威支撑位数据」类占位文案并落库展示，误导为数据源缺失。
 *
 * 改动：
 * 1. system_prompt 表达规则拆分：叙述性字段可说「暂无法确认」，结构化分析字段必须输出 null；
 * 2. agent_config 角色提示词示例「缺少权威数字时写『暂无权威数据』」→「说『暂无法确认』并点明缺什么」；
 * 3. 追加【结构化字段输出规范】最高优先级规则。
 *
 * 幂等：system_prompt 已含「结构化字段输出规范」标记时跳过该模式。
 * 运行：node scripts/optimize-multi-agent-mode-prompts.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const TARGET_IDS = [8, 12, 13];
const MARKER = '结构化字段输出规范';

// 表达规则拆分：仅 PLAIN_LANG 中这一行，DB 与种子脚本原文一致
const OLD_PLAIN_LINE = '- 少堆黑话；缺数据说「暂无法确认」并点明缺什么；';
const NEW_PLAIN_LINES = [
  '- 少堆黑话；叙述性字段（assessment/advice/reason/roleViews/view/overall）缺数据可说「暂无法确认」并点明缺什么；',
  '- 结构化分析字段（indicatorAnalysis/strategyAnalysis 的 analysis）缺数据必须输出 null，禁止输出「暂无权威XX数据」「暂无法确认」等占位文案；',
].join('\n');

// 角色提示词 view 示例（存在于 agent_config 各 role.systemPrompt）
const OLD_VIEW_EXAMPLE = '缺少权威数字时写「暂无权威数据」，禁止编造行情/财务数字';
const NEW_VIEW_EXAMPLE = '缺少权威数字时说「暂无法确认」并点明缺什么，禁止编造行情/财务数字';

// 追加的最高优先级规则（插入在「## 一、输出结构」小节标题前）
const STRUCT_RULE =
  '8. 【结构化字段输出规范】indicatorAnalysis 固定 6 维（trend|support|reversal|volatility|volume|divergence）、strategyAnalysis 按启用战法维度输出；每项 analysis ≤50 字白话且只能基于输入中的权威快照判断；快照不可用 → null，禁止用「暂无权威XX数据」「暂无法确认」等占位文案代替；signal/values 由服务端回写，禁止输出。';
const SECTION_ANCHOR = '## 一、输出结构（字段名不可增删改名）';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('缺少 DATABASE_URL 环境变量');
  const conn = await mysql.createConnection(url);

  try {
    for (const id of TARGET_IDS) {
      const [rows] = await conn.execute(
        'SELECT id, mode_name, system_prompt, agent_config FROM ai_modes WHERE id = ? AND deleted_at IS NULL',
        [id],
      );
      if (!rows.length) {
        console.warn(`⏭ 模式 id=${id} 不存在，跳过`);
        continue;
      }
      const row = rows[0];
      let sp = row.system_prompt || '';
      let agentConfigRaw = row.agent_config || '';
      const changes = [];

      if (sp.includes(MARKER)) {
        console.log(`⏭ 模式 id=${id}（${row.mode_name}）已优化过，跳过`);
        continue;
      }

      // 1. 表达规则拆分
      if (sp.includes(OLD_PLAIN_LINE)) {
        sp = sp.split(OLD_PLAIN_LINE).join(NEW_PLAIN_LINES);
        changes.push('表达规则已拆分');
      } else {
        console.warn(`  ⚠ 模式 id=${id} 未找到表达规则原文，跳过该替换`);
      }

      // 2. 追加结构化字段输出规范（插在小节标题前，保留原编号节奏）
      if (sp.includes(SECTION_ANCHOR)) {
        sp = sp.replace(SECTION_ANCHOR, `${STRUCT_RULE}\n\n${SECTION_ANCHOR}`);
        changes.push('已追加结构化字段输出规范');
      } else {
        console.warn(`  ⚠ 模式 id=${id} 未找到输出结构小节锚点，跳过追加`);
      }

      // 3. 角色提示词 view 示例改写（agent_config JSON 内各 role.systemPrompt）
      if (agentConfigRaw.includes(OLD_VIEW_EXAMPLE)) {
        try {
          const cfg = JSON.parse(agentConfigRaw);
          for (const role of cfg.roles || []) {
            if (typeof role.systemPrompt === 'string') {
              role.systemPrompt = role.systemPrompt.split(OLD_VIEW_EXAMPLE).join(NEW_VIEW_EXAMPLE);
            }
          }
          agentConfigRaw = JSON.stringify(cfg);
          changes.push('角色示例已改写');
        } catch (e) {
          console.warn(`  ⚠ 模式 id=${id} agent_config 解析失败，跳过角色改写: ${e.message}`);
        }
      }

      if (!changes.length) {
        console.log(`⏭ 模式 id=${id}（${row.mode_name}）无可应用改动`);
        continue;
      }

      await conn.execute('UPDATE ai_modes SET system_prompt = ?, agent_config = ? WHERE id = ?', [
        sp,
        agentConfigRaw,
        id,
      ]);
      console.log(`✅ 模式 id=${id}（${row.mode_name}）：${changes.join('，')}`);
    }
    console.log('\n✔ 完成：多角色测评模式提示词优化结束');
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});
