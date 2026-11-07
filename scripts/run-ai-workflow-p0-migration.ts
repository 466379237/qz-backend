/**
 * AI 工作流 P0 B1 迁移单跑脚本（只执行 162~165，绝不重跑全量 db:migrate）
 *
 * 为什么要单跑：`src/migrate.ts` 是逐文件显式注册的执行器，历史上出现过
 * 全量迁移在早期文件受阻、后续文件被静默跳过的事故。本脚本只跑本批，
 * 并在结束时用 information_schema 校验「表 / 列 / 索引 / 配置 / 只读不变量」是否真的落地。
 *
 * 用法：
 *   npm run migrate:ai-workflow -- --check-only   # 只跑迁移覆盖率自检（只读）
 *   npm run migrate:ai-workflow                   # 执行 162~165 并做结构与连通性校验
 *
 * 幂等性：4 个文件全部是 CREATE TABLE IF NOT EXISTS + INSERT ... ON DUPLICATE KEY UPDATE，
 * 连续执行两遍不会报错、不会产生重复行（seed 以 uk_ai_tool_key / uk_config_key 收敛）。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../src/config/index.js';
import { checkMigrationCoverage, formatCoverage } from '../src/utils/migrationCoverage.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CHECK_ONLY = process.argv.includes('--check-only');

/** 本批迁移文件（按编号顺序） */
const MIGRATION_FILES = [
  '162CreateAiWorkflowTables.sql',
  '163CreateAiWorkflowRunTables.sql',
  '164CreateAiTools.sql',
  '165SeedAiWorkflowConfigs.sql',
  // B5 追加：stock_eval_v1 工作流定义 seed（编号从 167 起，166 留作灰度补充）
  '167SeedStockEvalWorkflow.sql',
  // C-D 追加：shadow_mode / 迭代列 / 变量快照表 / 幂等表
  '168AddAiWorkflowRuntimeColumns.sql',
  // M1 追加：投资事件解读工作流定义 seed + 单流程开关
  '169SeedInvestmentEventWorkflow.sql',
  // M1 追加：定时 AI 盯盘工作流定义 seed + 单流程开关
  '170SeedScheduledAiWatchWorkflow.sql',
  // 缺口修复：scheduled_ai_runs 同日唯一约束（软删感知），并发 check-then-act 双写兜底
  '171AddScheduledAiRunsActiveUnique.sql',
  '172SeedHotspotWeeklyReviewWorkflow.sql',
  '173AddAiWorkflowWriteLedger.sql',
  // M2 缺口 1：stock_pool 有效行唯一约束（软删感知），跨 run 并发写兜底
  '174AddStockPoolActiveUnique.sql',
  // C-F：人工确认待办（approval）
  '175CreateAiWorkflowApprovals.sql',
  // C-F：提示词资产库 + step trace 提示词版本列（prompt）
  '176CreateAiPromptAssets.sql',
  // M2 第 1 条：热点风向查询工作流 seed + 写节点业务批次幂等表 + 双开关
  '180SeedHotspotQueryWorkflow.sql',
  '181AddWriteClaimsCleanupConfig.sql',
  // M2 第 2 条：关注股购入检查工作流 seed + 单流程开关
  '182SeedWatchlistPurchaseWorkflow.sql',
  // M2 第 3 条：渠道商持仓检查工作流 seed + 单流程开关
  '183SeedChannelHoldingWorkflow.sql',
  // M3 第 1 条：复盘总览工作流 seed + 单流程开关
  '184SeedReviewOverviewWorkflow.sql',
  // M3 第 2 条：复盘逐股工作流 seed + 单流程开关
  '185SeedReviewStockWorkflow.sql',
  // U3 后端：工作流操作审计表
  '186CreateAiWorkflowAuditLogs.sql',
  // 日级配额闸门配置项（默认空 = 不限）
  '187SeedDailyQuotaConfigs.sql',
  // 审计表 TTL 配置（默认保留 365 天）
  '188SeedAiWorkflowAuditRetention.sql',
  // 日级配额建议值（1000 次 / 15 元，仅填空值）
  '189SeedDailyQuotaValues.sql',
  // 周计划模板去掉目标价占位片段
  '190CleanWeeklyPlanTemplateTargetPrice.sql',
  // 试运行标记 + 细分错误码承载
  '191AddAiWorkflowTrialAndStepErrorCode.sql',
];

/** 6 张新表必须存在的列（与迁移 DDL 逐项对齐） */
const EXPECTED_COLUMNS: Record<string, string[]> = {
  ai_workflows: [
    'uuid', 'id', 'workflow_key', 'workflow_name', 'description', 'biz_scene', 'status',
    'current_version_id', 'enabled', 'created_by', 'updated_by', 'created_at', 'updated_at', 'deleted_at',
  ],
  ai_workflow_versions: [
    'uuid', 'id', 'workflow_id', 'version_no', 'definition', 'definition_hash', 'status',
    'published_at', 'published_by', 'remark', 'created_at', 'deleted_at',
  ],
  ai_workflow_nodes: [
    'uuid', 'id', 'version_id', 'node_key', 'node_type', 'node_name', 'handler_key', 'seq',
    'config', 'timeout_ms', 'max_retry', 'next_node_key', 'created_at',
  ],
  ai_workflow_runs: [
    'uuid', 'id', 'workflow_id', 'version_id', 'run_no', 'trigger_type', 'trigger_user_id', 'biz_key',
    'status', 'current_node_key', 'total_steps', 'llm_calls', 'tool_calls', 'prompt_tokens',
    'completion_tokens', 'cost_yuan', 'duration_ms', 'error_code', 'error_code_name', 'error_message', 'fallback_used',
    'shadow_mode', 'run_scene', 'started_at', 'finished_at', 'created_at',
  ],
  ai_workflow_step_runs: [
    'uuid', 'id', 'run_id', 'node_key', 'node_type', 'handler_key', 'seq', 'status', 'attempt_no',
    'input_summary', 'output_summary', 'input_json', 'output_json', 'error_message', 'error_code_name',
    'iteration_no', 'iteration_key', 'parent_step_id', 'edge_key', 'write_effect', 'shadow_blocked',
    'would_write_json', 'prompt_asset_key', 'prompt_asset_version_id', 'prompt_asset_version_no',
    'duration_ms', 'started_at', 'finished_at', 'created_at',
  ],
  ai_workflow_run_vars: [
    'uuid', 'id', 'run_id', 'var_name', 'value_json', 'source_node_key', 'created_at', 'updated_at',
  ],
  ai_workflow_idempotency: [
    'uuid', 'id', 'workflow_id', 'idem_key', 'run_id', 'created_at', 'updated_at',
  ],
  // 173（M2 写副作用）：写节点行级幂等账本
  ai_workflow_write_ledger: [
    'uuid', 'id', 'run_id', 'node_key', 'write_key', 'target_table', 'operation', 'action',
    'row_id', 'affected_rows', 'detail_json', 'created_at', 'updated_at',
  ],
  // 174（M2 缺口 1）：stock_pool 有效行唯一键（软删感知生成列）
  stock_pool: ['active_uniq_key'],
  // 175（C-F approval）：人工确认待办与审计
  ai_workflow_approvals: [
    'uuid', 'id', 'run_id', 'workflow_id', 'workflow_key', 'version_id', 'node_key', 'status',
    'approver_user_ids', 'approver_roles', 'requested_by', 'prompt_text', 'summary_json',
    'summary_preview', 'timeout_seconds', 'on_timeout', 'expires_at', 'decided_by', 'decided_at',
    'decision_comment', 'created_at', 'updated_at',
  ],
  // 176（C-F prompt）：提示词资产主表
  ai_prompt_assets: [
    'uuid', 'id', 'asset_key', 'asset_name', 'description', 'status', 'current_version_id',
    'current_version_no', 'variables_json', 'created_by', 'updated_by', 'created_at', 'updated_at',
    'deleted_at',
  ],
  // 176（C-F prompt）：提示词资产版本（内容不可变）
  ai_prompt_asset_versions: [
    'uuid', 'id', 'prompt_asset_id', 'version_no', 'content', 'variables_json', 'remark',
    'created_by', 'created_at',
  ],
  // 180（M2 第 1 条）：写节点业务批次幂等占位（跨 run 有效）
  ai_workflow_write_claims: [
    'uuid', 'id', 'batch_key', 'node_key', 'write_key', 'target_table', 'run_id', 'action',
    'row_id', 'created_at', 'updated_at',
  ],
  // 186（U3）：工作流操作审计（只存摘要 + 版本 id）
  ai_workflow_audit_logs: [
    'uuid', 'id', 'target_type', 'target_id', 'target_key', 'action', 'version_id', 'version_no',
    'from_version_id', 'from_version_no', 'definition_hash', 'operator_id', 'operator_name',
    'summary', 'created_at',
  ],
  ai_tools: [
    'uuid', 'id', 'tool_key', 'tool_name', 'tool_group', 'risk_level', 'status', 'ai_enabled',
    'read_only', 'audit_visible', 'owner_module', 'capability_brief', 'input_schema',
    'output_summary', 'created_at', 'updated_at',
  ],
};

/** 每张表必须存在的索引（含唯一键） */
const EXPECTED_INDEXES: Record<string, string[]> = {
  ai_workflows: [
    'PRIMARY', 'uk_ai_wf_workflow_uuid', 'uk_ai_wf_workflow_key',
    'idx_ai_wf_workflow_status', 'idx_ai_wf_workflow_scene',
  ],
  ai_workflow_versions: [
    'PRIMARY', 'uk_ai_wf_version_uuid', 'uk_ai_wf_version_no',
    'idx_ai_wf_version_status', 'idx_ai_wf_version_published',
  ],
  ai_workflow_nodes: [
    'PRIMARY', 'uk_ai_wf_node_uuid', 'uk_ai_wf_node_key',
    'idx_ai_wf_node_type', 'idx_ai_wf_node_seq',
  ],
  ai_workflow_runs: [
    'PRIMARY', 'uk_ai_wf_run_uuid', 'uk_ai_wf_run_no',
    'idx_ai_wf_run_wf_started', 'idx_ai_wf_run_user_status_started', 'idx_ai_wf_run_status_started',
  ],
  ai_workflow_step_runs: [
    'PRIMARY', 'uk_ai_wf_step_uuid', 'idx_ai_wf_step_run_seq', 'idx_ai_wf_step_run_node',
    'idx_ai_wf_step_run_edge',
  ],
  ai_workflow_run_vars: [
    'PRIMARY', 'uk_ai_wf_run_var_uuid', 'uk_ai_wf_run_var_name', 'idx_ai_wf_run_var_run',
  ],
  ai_workflow_idempotency: [
    'PRIMARY', 'uk_ai_wf_idem_uuid', 'uk_ai_wf_idem_key', 'idx_ai_wf_idem_run',
  ],
  ai_workflow_write_ledger: [
    'PRIMARY', 'uk_ai_wf_write_uuid', 'uk_ai_wf_write_row', 'idx_ai_wf_write_run', 'idx_ai_wf_write_table',
  ],
  // M2 缺口 1：写节点并发兜底用的有效行唯一约束
  stock_pool: [
    'PRIMARY', 'idx_stock_pool_uuid', 'uk_stock_pool_active_user_code',
  ],
  // C-F approval：待办审计查询索引
  ai_workflow_approvals: [
    'PRIMARY', 'uk_ai_wf_approval_uuid', 'uk_ai_wf_approval_run_node',
    'idx_ai_wf_approval_status_expires', 'idx_ai_wf_approval_run', 'idx_ai_wf_approval_decided',
  ],
  // C-F prompt：资产 key 唯一 + 版本 (asset, version_no) 唯一
  ai_prompt_assets: [
    'PRIMARY', 'uk_ai_prompt_asset_uuid', 'uk_ai_prompt_asset_key', 'idx_ai_prompt_asset_status',
  ],
  ai_prompt_asset_versions: [
    'PRIMARY', 'uk_ai_prompt_ver_uuid', 'uk_ai_prompt_ver_asset_no', 'idx_ai_prompt_ver_asset',
  ],
  // 180：批次内 (batch_key, node_key, write_key) 唯一 → 同批次重跑可判定 REPLAYED
  ai_workflow_write_claims: [
    'PRIMARY', 'uk_ai_wf_claim_uuid', 'uk_ai_wf_claim_batch_row', 'idx_ai_wf_claim_run',
    'idx_ai_wf_claim_created',
  ],
  // 186：审计三种查询形态各一条 + 全局时间范围
  ai_workflow_audit_logs: [
    'PRIMARY', 'uk_ai_wf_audit_uuid', 'idx_ai_wf_audit_target_time',
    'idx_ai_wf_audit_operator_time', 'idx_ai_wf_audit_action_time', 'idx_ai_wf_audit_created',
  ],
  ai_tools: [
    'PRIMARY', 'uk_ai_tool_uuid', 'uk_ai_tool_key',
    'idx_ai_tool_group_enabled', 'idx_ai_tool_status',
  ],
};

/** 灰度/执行配置 key 的默认值（用于「默认值是否一致」提示，不强制失败） */
const EXPECTED_CONFIGS: Array<{ key: string; defaultValue: string }> = [
  { key: 'ai_workflow_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_rollout_user_ids', defaultValue: '' },
  { key: 'ai_workflow_stock_eval_v1_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_investment_event_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_scheduled_ai_watch_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_hotspot_query_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_watchlist_purchase_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_channel_holding_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_review_overview_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_hotspot_query_v1_write_enabled', defaultValue: 'false' },
  { key: 'ai_workflow_node_timeout_ms', defaultValue: '60000' },
  { key: 'ai_workflow_node_max_retry', defaultValue: '1' },
  { key: 'ai_workflow_max_steps', defaultValue: '20' },
  { key: 'ai_workflow_max_llm_calls', defaultValue: '4' },
  { key: 'ai_workflow_fallback_policy', defaultValue: 'legacy_on_error' },
  // 181（M2 缺口 1）：写批次占位保留天数
  { key: 'ai_workflow_write_claims_retention_days', defaultValue: '30' },
  // 187：日级配额闸门（187 默认空 = 不限；189 起采纳压测建议值）
  { key: 'ai_workflow_daily_max_llm_calls', defaultValue: '1000' },
  { key: 'ai_workflow_daily_max_cost_yuan', defaultValue: '15' },
  // 188：审计表 TTL（默认 365 天）
  { key: 'ai_workflow_audit_retention_days', defaultValue: '365' },
];

/** 按分号拆分 SQL 文件，移除整行 `--` 注释（与 migrate.ts 的解析口径一致） */
function parseSqlFile(filePath: string): string[] {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);
}

async function getColumns(connection: mysql.Connection, table: string): Promise<string[]> {
  const [rows] = await connection.query<any>(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [table],
  );
  return (rows as any[]).map((row) => String(row.COLUMN_NAME));
}

async function getIndexes(connection: mysql.Connection, table: string): Promise<string[]> {
  const [rows] = await connection.query<any>(
    `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table],
  );
  return (rows as any[]).map((row) => String(row.INDEX_NAME));
}

/**
 * 存量业务表：只校验本批「新增列是否落地」，不校验列清单是否完全一致。
 * 这类表由各自业务迁移演进，列集合不归本脚本维护，否则每次加列都会误判为「多列」。
 */
const COLUMN_PRESENCE_ONLY_TABLES = new Set(['stock_pool']);

function assertColumns(table: string, actual: string[], expected: string[]): void {
  const missing = expected.filter((col) => !actual.includes(col));
  if (missing.length > 0) throw new Error(`${table} 缺列：${missing.join(', ')}`);
  if (COLUMN_PRESENCE_ONLY_TABLES.has(table)) {
    console.log(`  ✔ ${table}：存量表，本批新增列 ${expected.length} 个均已落地（表共 ${actual.length} 列）`);
    return;
  }
  const extra = actual.filter((col) => !expected.includes(col));
  if (extra.length > 0) throw new Error(`${table} 多列（与文档不一致）：${extra.join(', ')}`);
  console.log(`  ✔ ${table}：${actual.length} 列，与字段清单一致`);
}

function assertIndexes(table: string, actual: string[], expected: string[]): void {
  const missing = expected.filter((idx) => !actual.includes(idx));
  if (missing.length > 0) throw new Error(`${table} 缺索引：${missing.join(', ')}`);
  console.log(`  ✔ ${table}：${expected.length} 个索引 → ${expected.join(', ')}`);
}

/** 用一次「插入 → 查询 → 回滚」验证 5 张关联表可写可读（不留下任何数据） */
async function verifyRoundTrip(connection: mysql.Connection): Promise<void> {
  const tag = `WFTEST-${Date.now()}`;
  await connection.beginTransaction();
  try {
    await connection.execute(
      `INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, biz_scene, status, enabled)
       VALUES (UUID(), ?, '连通性验证工作流', 'STOCK_EVAL', 'DRAFT', 0)`,
      [tag],
    );
    const [wfRows] = await connection.query<any>(`SELECT id FROM ai_workflows WHERE workflow_key = ?`, [tag]);
    const workflowId = Number((wfRows as any[])[0].id);

    await connection.execute(
      `INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status)
       VALUES (UUID(), ?, 1, '{"nodes":[],"edges":[]}', SHA2('{"nodes":[],"edges":[]}', 256), 'DRAFT')`,
      [workflowId],
    );
    const [verRows] = await connection.query<any>(
      `SELECT id FROM ai_workflow_versions WHERE workflow_id = ? AND version_no = 1`,
      [workflowId],
    );
    const versionId = Number((verRows as any[])[0].id);

    await connection.execute(
      `INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, seq)
       VALUES (UUID(), ?, 'start', 'start', '开始', 1)`,
      [versionId],
    );

    await connection.execute(
      `INSERT INTO ai_workflow_runs (uuid, workflow_id, version_id, run_no, trigger_type, trigger_user_id, started_at)
       VALUES (UUID(), ?, ?, ?, 'MANUAL', 0, NOW())`,
      [workflowId, versionId, tag],
    );
    const [runRows] = await connection.query<any>(`SELECT id FROM ai_workflow_runs WHERE run_no = ?`, [tag]);
    const runId = Number((runRows as any[])[0].id);

    await connection.execute(
      `INSERT INTO ai_workflow_step_runs (uuid, run_id, node_key, node_type, seq, status, input_json, output_json, started_at)
       VALUES (UUID(), ?, 'start', 'start', 1, 'SUCCESS', '{"in":1}', '{"out":1}', NOW())`,
      [runId],
    );
    const [stepRows] = await connection.query<any>(
      `SELECT id, status, JSON_LENGTH(input_json) AS inLen FROM ai_workflow_step_runs WHERE run_id = ?`,
      [runId],
    );
    if ((stepRows as any[]).length !== 1) throw new Error(`step_runs 连通性校验失败：期望 1 行，实际 ${(stepRows as any[]).length}`);

    // C-B4 / C-D3：变量快照表与幂等表也要可写可读
    await connection.execute(
      `INSERT INTO ai_workflow_run_vars (uuid, run_id, var_name, value_json, source_node_key)
       VALUES (UUID(), ?, 'stocks', '["600000"]', 'start')`,
      [runId],
    );
    await connection.execute(
      `INSERT INTO ai_workflow_idempotency (uuid, workflow_id, idem_key, run_id)
       VALUES (UUID(), ?, ?, ?)`,
      [workflowId, tag, runId],
    );
    const [varRows] = await connection.query<any>(
      `SELECT var_name FROM ai_workflow_run_vars WHERE run_id = ?`,
      [runId],
    );
    if ((varRows as any[]).length !== 1) throw new Error('run_vars 连通性校验失败');

    console.log('  ✔ 7 张关联表插入-查询连通性通过（含 JSON 大字段列），即将回滚测试数据');
  } finally {
    await connection.rollback();
  }

  const [left] = await connection.query<any>(`SELECT COUNT(*) AS cnt FROM ai_workflows WHERE workflow_key = ?`, [tag]);
  if (Number((left as any[])[0].cnt) !== 0) throw new Error('回滚后仍残留测试数据，请检查事务是否生效');
  console.log('  ✔ 回滚生效，测试数据 0 残留');
}

/**
 * 本次修复范围内必须注册的文件：161（历史缺口，本批一并补注册）+ 本批 162~165。
 *
 * 为什么不用「全量必须注册」做通过条件：migrate.ts 里还有约 50 个历史迁移从未注册
 * （属既存欠账，且其中部分文件已被改名/合并，贸然补注册会在下一次全量迁移时执行未知 SQL）。
 * 本批只对「本次范围内」的缺口做硬性通过判定，其余按历史欠账单独列出。
 */
const REQUIRED_REGISTERED = ['161CreateIntradayTAlerts.sql', ...MIGRATION_FILES];

async function main() {
  // ---- 1. 迁移覆盖率自检（只读） ----
  const coverage = checkMigrationCoverage();
  console.log('【迁移覆盖率自检】' + formatCoverage(coverage));

  const missingRequired = REQUIRED_REGISTERED.filter((name) => coverage.missing.includes(name));
  const legacyMissing = coverage.missing.filter((name) => !REQUIRED_REGISTERED.includes(name));

  if (missingRequired.length > 0) {
    console.log('  ✘ 本次范围内仍有未注册（这些文件不会被执行）：');
    for (const name of missingRequired) console.log(`    - ${name}`);
  } else {
    console.log(`  ✔ 本次范围（${REQUIRED_REGISTERED.map((name) => name.slice(0, 3)).join('、')}）全部已注册`);
  }

  if (legacyMissing.length > 0) {
    console.log(`  ⚠ 历史欠账 ${legacyMissing.length} 个（既存问题，不在本批范围；未注册即不会被执行）：`);
    for (const name of legacyMissing) console.log(`    - ${name}`);
  }
  if (coverage.orphaned.length > 0) {
    console.log(`  ⚠ migrate.ts 注册但磁盘缺失 ${coverage.orphaned.length} 个（执行时只会 warn 跳过）：`);
    for (const name of coverage.orphaned) console.log(`    - ${name}`);
  }

  // --check-only 下，本次范围有缺口即视为失败（便于 CI / 人工核对）
  if (CHECK_ONLY) {
    if (missingRequired.length > 0) process.exitCode = 1;
    return;
  }

  // ---- 2. 只执行本批 162~169 ----
  const connection = await mysql.createConnection(CONFIG.databaseUrl);
  console.log('\n已连接数据库，开始执行 AI 工作流迁移（162~169）');
  for (const file of MIGRATION_FILES) {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', file));
    for (const stmt of statements) {
      try {
        await connection.execute(stmt);
      } catch (error: any) {
        // 168 的 ADD COLUMN/ADD INDEX 在重复执行时返回 1060/1061，视为已落地跳过
        if (error?.errno === 1060 || error?.errno === 1061) {
          console.log(`  ⚠ 跳过已存在的列/索引：${error.message}`);
          continue;
        }
        throw error;
      }
    }
    console.log(`✔ ${file} 执行完成`);
  }

  // ---- 3. 结构校验：表 / 列 / 索引 ----
  console.log('\n【结构校验】');
  const tableNames = Object.keys(EXPECTED_COLUMNS);
  const [tables] = await connection.query<any>(
    `SELECT TABLE_NAME FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
    [tableNames],
  );
  const existing = (tables as any[]).map((row) => String(row.TABLE_NAME));
  const missingTables = tableNames.filter((name) => !existing.includes(name));
  if (missingTables.length > 0) throw new Error(`表不存在：${missingTables.join(', ')}`);
  console.log(`  ✔ ${tableNames.length} 张表全部存在：${tableNames.join(', ')}`);

  for (const table of tableNames) {
    assertColumns(table, await getColumns(connection, table), EXPECTED_COLUMNS[table]);
  }
  for (const table of tableNames) {
    assertIndexes(table, await getIndexes(connection, table), EXPECTED_INDEXES[table]);
  }

  // ---- 4. 大字段约束：runs 主表不得有 text/mediumtext/longtext ----
  const [blobCols] = await connection.query<any>(
    `SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ai_workflow_runs'
       AND DATA_TYPE IN ('text','mediumtext','longtext')`,
  );
  if ((blobCols as any[]).length > 0) {
    throw new Error(`ai_workflow_runs 存在大字段（会触发 ER_OUT_OF_SORTMEMORY）：${(blobCols as any[]).map((r) => r.COLUMN_NAME).join(', ')}`);
  }
  console.log('  ✔ ai_workflow_runs 无 text/mediumtext/longtext（列表可安全排序）');

  // ---- 5. 只读不变量 ----
  const [toolStats] = await connection.query<any>(
    `SELECT COUNT(*) AS total,
            SUM(ai_enabled = 1) AS enabled,
            SUM(risk_level <> 'READ') AS nonRead,
            SUM(read_only <> 1) AS notReadOnly
     FROM ai_tools`,
  );
  const stats = (toolStats as any[])[0];
  if (Number(stats.total) !== 12) throw new Error(`ai_tools 期望 12 条 seed，实际 ${stats.total}`);
  if (Number(stats.enabled) !== 7) throw new Error(`ai_tools 期望 7 条 ai_enabled=1，实际 ${stats.enabled}`);
  if (Number(stats.nonRead) !== 0) throw new Error(`ai_tools 存在非只读工具 ${stats.nonRead} 条（违反口径 A3）`);
  if (Number(stats.notReadOnly) !== 0) throw new Error(`ai_tools 存在 read_only<>1 的行 ${stats.notReadOnly} 条`);
  console.log(`  ✔ ai_tools：12 条登记 / 7 条开放 / 非 READ 0 条 / read_only<>1 共 0 条`);

  // ---- 6. 配置校验（列出实际值；与默认值不一致只提示不失败） ----
  console.log('\n【配置校验】');
  const [configRows] = await connection.query<any>(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_group = 'ai_workflow' AND deleted_at IS NULL
     ORDER BY config_key`,
  );
  const configMap = new Map<string, string>(
    (configRows as any[]).map((row) => [String(row.config_key), String(row.config_value)]),
  );
  const problems: string[] = [];
  for (const item of EXPECTED_CONFIGS) {
    const actual = configMap.get(item.key);
    if (actual === undefined) {
      problems.push(`${item.key} 缺失`);
      continue;
    }
    const drift = actual === item.defaultValue ? '' : `（与默认值 ${item.defaultValue} 不同，可能已被运营修改）`;
    console.log(`  - ${item.key} = "${actual}"${drift}`);
  }
  if (problems.length > 0) throw new Error(`配置缺失：${problems.join('；')}`);
  console.log(`  ✔ ${EXPECTED_CONFIGS.length} 个 key 全部就绪（实际条数 ${configMap.size}）`);

  // ---- 7. 连通性：插入-查询-回滚 ----
  console.log('\n【连通性校验】');
  await verifyRoundTrip(connection);

  await connection.end();
  console.log('\nAI 工作流 P0 B1 迁移全部完成，结构与不变量校验通过');
}

main().catch((err) => {
  console.error('AI 工作流 P0 B1 迁移失败：', err?.message || err);
  process.exit(1);
});
