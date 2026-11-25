import 'dotenv/config';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { aiTools, aiWorkflows, aiWorkflowVersions, dataSources } from '../src/db/schema.js';
import { resolveMarketDataRollout, type MarketDataType } from '../src/modules/ai-workflow/rollout.service.js';
import { runMarketDataCleanupOnce } from '../src/jobs/tasks/marketDataRunCleanup.task.js';

/**
 * 行情数据获取工作流冒烟
 *
 * 只做「静态 + 配置」校验，不访问外网、不创建 run：
 *   1) data_sources 7 条本域种子存在且默认启用；
 *   2) 3 个 data.* 只读工具已登记且 READ / read_only=1；
 *   3) 3 条 market_* 工作流已发布且 current_version_id 指向 PUBLISHED 版本；
 *   4) 每条工作流都有 tool 节点 + branch 默认边（否则 branch 无法降级）；
 *   5) 系统级开关默认关闭（不走用户白名单）；
 *   6) 清理任务可执行（无数据时 deleted=0）。
 */

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
  }
}

function section(title: string) {
  console.log(`\n===== ${title} =====`);
}

const SOURCE_KEYS = [
  'sina-hq',
  'eastmoney-push2',
  'eastmoney-push2delay',
  'tencent-ifzq',
  'tencent-qq-proxy',
  'sina-kline',
  'mx-data',
];

const WORKFLOW_KEYS = ['market_quote_v1', 'market_kline_v1', 'market_sector_v1'];
const TOOL_KEYS = ['data.quote.fetch', 'data.kline.fetch', 'data.sector.fetch'];

async function main() {
  await initDatabase();
  const db = getDb();

  section('1. data_sources 种子');
  const sources = await db
    .select({ sourceKey: dataSources.sourceKey, enabled: dataSources.enabled })
    .from(dataSources)
    .where(and(inArray(dataSources.sourceKey, SOURCE_KEYS), isNull(dataSources.deletedAt)));
  check(sources.length === SOURCE_KEYS.length, `本域种子 ${sources.length}/${SOURCE_KEYS.length} 条`, sources);
  check(sources.every((row) => Boolean(Number(row.enabled))), '种子默认全部启用');

  section('2. data.* 只读工具登记');
  const tools = await db
    .select({ toolKey: aiTools.toolKey, riskLevel: aiTools.riskLevel, readOnly: aiTools.readOnly, aiEnabled: aiTools.aiEnabled })
    .from(aiTools)
    .where(inArray(aiTools.toolKey, TOOL_KEYS));
  check(tools.length === TOOL_KEYS.length, `工具登记 ${tools.length}/${TOOL_KEYS.length} 条`, tools);
  check(tools.every((row) => row.riskLevel === 'READ' && Boolean(Number(row.readOnly))), '全部 READ 且 read_only=1');
  check(tools.every((row) => Boolean(Number(row.aiEnabled))), '全部已放开给模型/工作流');

  section('3. 工作流发布态');
  for (const workflowKey of WORKFLOW_KEYS) {
    const [workflow] = await db
      .select({ id: aiWorkflows.id, status: aiWorkflows.status, currentVersionId: aiWorkflows.currentVersionId })
      .from(aiWorkflows)
      .where(and(eq(aiWorkflows.workflowKey, workflowKey), isNull(aiWorkflows.deletedAt)))
      .limit(1);
    check(Boolean(workflow), `${workflowKey} 存在`);
    if (!workflow) continue;
    check(workflow.status === 'PUBLISHED', `${workflowKey} 状态 PUBLISHED`, workflow.status);
    check(Number(workflow.currentVersionId) > 0, `${workflowKey} 已设置 current_version_id`, workflow.currentVersionId);
    if (!workflow.currentVersionId) continue;

    const [version] = await db
      .select({ status: aiWorkflowVersions.status, definition: aiWorkflowVersions.definition })
      .from(aiWorkflowVersions)
      .where(eq(aiWorkflowVersions.id, Number(workflow.currentVersionId)))
      .limit(1);
    check(version?.status === 'PUBLISHED', `${workflowKey} 当前版本 PUBLISHED`, version?.status);
    const definition: any = version?.definition ?? {};
    const nodes: any[] = Array.isArray(definition.nodes) ? definition.nodes : [];
    const edges: any[] = Array.isArray(definition.edges) ? definition.edges : [];
    check(nodes.some((node) => node.nodeType === 'tool'), `${workflowKey} 含 tool 节点`);
    check(nodes.some((node) => node.nodeType === 'branch'), `${workflowKey} 含 branch 节点`);
    const branchKeys = nodes.filter((node) => node.nodeType === 'branch').map((node) => node.nodeKey);
    const everyBranchHasDefault = branchKeys.every((key) =>
      edges.some((edge) => edge.from === key && edge.isDefault === true));
    check(everyBranchHasDefault, `${workflowKey} 每个 branch 都有 default 边`);
    const toolNodes = nodes.filter((node) => node.nodeType === 'tool');
    check(
      toolNodes.every((node) => String(node.config?.paramsFrom ?? '').startsWith('input.paramsBySource.')),
      `${workflowKey} tool 节点参数来自 input.paramsBySource.*（节点不写源参数）`,
      toolNodes.map((node) => node.config),
    );
  }

  section('4. 系统级路由（全量走工作流，无灰度开关）');
  for (const type of ['QUOTE', 'KLINE', 'SECTOR'] as MarketDataType[]) {
    const decision = await resolveMarketDataRollout(type);
    // 现状：行情数据恒走工作流（legacy 回落已移除），失败策略固定 fail_fast
    check(decision.reason === 'enabled', `${type} 恒走工作流`, decision);
    check(decision.fallbackPolicy === 'fail_fast', `${type} 失败不回落 legacy`, decision);
    check(decision.workflowKey === `market_${type.toLowerCase()}_v1`, `${type} workflowKey 映射正确`, decision.workflowKey);
  }

  section('5. 清理任务可执行');
  const cleanup = await runMarketDataCleanupOnce();
  check(cleanup.deleted >= 0, `清理任务执行成功（deleted=${cleanup.deleted}, retention=${cleanup.retentionDays}d）`);

  console.log(`\n结果：PASS ${passed} / FAIL ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('冒烟执行失败:', error);
  process.exit(1);
});
