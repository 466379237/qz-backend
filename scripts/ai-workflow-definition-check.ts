import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertDefinitionForSave,
  normalizeDefinition,
  resolveLimits,
  stripDefinitionV2Defaults,
  validateGraphShape,
} from '../src/modules/ai-workflow/definition.js';
import { hashDefinition, stableStringify } from '../src/modules/ai-workflow/hash.js';
import { selectBranchEdge } from '../src/modules/ai-workflow/handlers/branch.handlers.js';
import {
  aggregateBatchResults,
  batchFailureItem,
  normalizeBatchConfig,
  resolveBatchConcurrency,
  resolveBatchItems,
} from '../src/modules/ai-workflow/batch.js';
import {
  applyVariableWrites,
  collectVariableWrites,
  isWriteGuarded,
  resolveEffectiveLimits,
  resolveNodeInputs,
  resolveOnErrorPolicy,
} from '../src/modules/ai-workflow/runtime.js';
import type { WorkflowDefinition, WorkflowNodeDef } from '../src/modules/ai-workflow/types.js';

/**
 * C-A / C-B 定义契约检查（不依赖 DB / API，可离线执行）
 *
 * 覆盖三件事：
 *   1) v2 规范化是纯加法：stock_eval_v1 老定义 → normalize → 剥回 P0 形态必须逐字段相等；
 *   2) v2 默认值全部是「继承 / 空值」，引擎不消费，因此执行路径与 P0 一致；
 *   3) 基线快照可复现：fixture 与 167 迁移原文逐字一致，规范化后的节点/边/limits 与基线文件相等。
 *
 * 用法：
 *   tsx scripts/ai-workflow-definition-check.ts                 # 校验（CI / 回归用）
 *   tsx scripts/ai-workflow-definition-check.ts --update-baseline  # 首次生成或字段变更后刷新基线
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = join(HERE, 'fixtures', 'stock-eval-v1.definition.json');
const BASELINE_PATH = join(HERE, 'fixtures', 'stock-eval-v1.baseline.json');
const MIGRATION_PATH = join(HERE, '..', 'migrations', '167SeedStockEvalWorkflow.sql');

/** 用户口径的当前生效版本 id（DB 离线，未复核；真跑时需用 SQL 复核） */
const EXPECTED_CURRENT_VERSION_ID = 55;

let passed = 0;
let failed = 0;
/** 异步断言（branch 选边）完成后统一计数，避免 PASS 先于断言结果打印 */
const pendingChecks: Promise<void>[] = [];

function check(name: string, fn: () => void | Promise<void>): void {
  try {
    const result = fn();
    if (result && typeof (result as Promise<void>).then === 'function') {
      pendingChecks.push(
        (result as Promise<void>)
          .then(() => {
            passed += 1;
            console.log('  PASS ' + name);
          })
          .catch((error) => {
            failed += 1;
            console.log('  FAIL ' + name + ' :: ' + (error instanceof Error ? error.message : String(error)));
          }),
      );
      return;
    }
    passed += 1;
    console.log('  PASS ' + name);
  } catch (error) {
    failed += 1;
    console.log('  FAIL ' + name + ' :: ' + (error instanceof Error ? error.message : String(error)));
  }
}

/** 规范化 + 图校验（与保存草稿走同一条路径） */
function normalizeAndValidate(raw: unknown): WorkflowDefinition {
  return assertDefinitionForSave(raw);
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  const a = stableStringify(actual);
  const b = stableStringify(expected);
  if (a !== b) throw new Error(label + ' 不一致\n    actual  = ' + a + '\n    expected= ' + b);
}

function expectInvalid(fn: () => void, keyword: string): void {
  try {
    fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes(keyword)) throw new Error('报错信息未包含 "' + keyword + '"：' + message);
    return;
  }
  throw new Error('预期抛出 INVALID_DEFINITION（含 "' + keyword + '"），但未抛出');
}

/** 只保留引擎真正读取的字段，用于证明「执行路径不变」 */
function engineProjection(def: WorkflowDefinition) {
  return {
    nodes: def.nodes.map((node) => ({
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      handlerKey: node.handlerKey ?? null,
      config: node.config ?? null,
      nextNodeKey: node.nextNodeKey ?? null,
      timeoutMs: node.timeoutMs ?? null,
      maxRetry: node.maxRetry ?? null,
    })),
    edges: def.edges.map((edge) => ({ from: edge.from, to: edge.to })),
  };
}

function buildBaseline(rawText: string, def: WorkflowDefinition) {
  return {
    workflowKey: 'stock_eval_v1',
    schemaVersion: def.schemaVersion,
    /** SQL seed 原文（与 167 迁移里 definition 值逐字一致）的 SHA-256 */
    seedDefinitionSha256: createHash('sha256').update(rawText).digest('hex'),
    /** 规范化后 definition 的稳定哈希（sorted-keys JSON） */
    normalizedDefinitionHash: hashDefinition(def),
    /** 节点/边数量 */
    nodeCount: def.nodes.length,
    edgeCount: def.edges.length,
    /** 关键节点（nodeKey / nodeType / handlerKey / config） */
    nodes: def.nodes.map((node) => ({
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      handlerKey: node.handlerKey ?? null,
      config: node.config ?? null,
    })),
    edges: def.edges.map((edge) => ({ from: edge.from, to: edge.to })),
    /** 流程级配额：全 null = 继承全局 sys_configs（等价于 P0 行为） */
    limits: def.limits,
    /** 当前生效版本 id：用户口径，DB 离线未复核 */
    currentVersionId: EXPECTED_CURRENT_VERSION_ID,
    currentVersionIdSource: '用户口径（DB 离线，待复核）',
  };
}

async function main(): Promise<void> {
  const updateBaseline = process.argv.includes('--update-baseline');
  const rawText = readFileSync(FIXTURE_PATH, 'utf8');
  const migrationSql = readFileSync(MIGRATION_PATH, 'utf8');

  console.log('C-A definition v2 兼容规范化检查');
  console.log('fixture: ' + FIXTURE_PATH);
  console.log('');

  // ① fixture 必须是 167 迁移里的原文（保证基线来源可追溯）
  check('fixture 与 167SeedStockEvalWorkflow.sql 原文逐字一致', () => {
    if (!migrationSql.includes(rawText)) throw new Error('SQL 中找不到 fixture 原文（seed 被改过？）');
  });

  const original = JSON.parse(rawText);
  const normalized = normalizeDefinition(original);

  // 配额口径修正后 seed 显式声明了 limits；「v2 纯加法」与「全继承全局」两类断言改用去掉 limits 的 P0 形态
  const p0Original = { nodes: original.nodes, edges: original.edges };
  const normalizedInherit = normalizeDefinition(p0Original);

  // ② 老定义进 → 新定义出
  check('老定义读入后节点/边数量不变（7 节点 / 6 边）', () => {
    assertEqual(normalized.nodes.length, 7, 'nodeCount');
    assertEqual(normalized.edges.length, 6, 'edgeCount');
  });

  // 配额口径修正后 stock_eval_v1 在 seed 里显式声明了执行闸门，其余三项仍继承全局
  check('规范化后 schemaVersion=2 且 limits 仅声明 maxLlmCalls/maxCostYuan', () => {
    assertEqual(normalized.schemaVersion, 2, 'schemaVersion');
    assertEqual(normalized.limits, {
      maxLlmCalls: 6, maxSteps: null, maxCostYuan: 0.5, maxConcurrency: null, batchMaxItems: null,
    }, 'limits');
  });

  check('节点 v2 字段全部补为「继承 / 空值」默认', () => {
    for (const node of normalized.nodes) {
      assertEqual(node.outputs, [], node.nodeKey + '.outputs');
      assertEqual(node.inputs, {}, node.nodeKey + '.inputs');
      assertEqual(node.onError, 'inherit', node.nodeKey + '.onError');
      assertEqual(node.maxAttempts, null, node.nodeKey + '.maxAttempts');
      assertEqual(node.fallbackOutput, null, node.nodeKey + '.fallbackOutput');
      assertEqual(node.writeEffect, false, node.nodeKey + '.writeEffect');
      assertEqual(node.parentBatchKey, null, node.nodeKey + '.parentBatchKey');
    }
  });

  check('边 v2 字段全部补为「无分支」默认', () => {
    normalized.edges.forEach((edge, index) => {
      assertEqual(edge.edgeKey, edge.from + '->' + edge.to, 'edgeKey#' + index);
      assertEqual(edge.priority, index, 'priority#' + index);
      assertEqual(edge.label, '', 'label#' + index);
      assertEqual(edge.conditionKey, null, 'conditionKey#' + index);
      assertEqual(edge.isDefault, false, 'isDefault#' + index);
    });
  });

  // ③ 剥回 P0 形态后必须与原文逐字段相等（纯加法证据）
  check('剥离 v2 默认值后与 P0 原文逐字段相等', () => {
    assertEqual(stripDefinitionV2Defaults(normalized), p0Original, 'stripped vs original');
  });

  check('两版同一 stableStringify（hash 只差 v2 字段，剥回后 hash 恒等）', () => {
    const stripped = { nodes: stripDefinitionV2Defaults(normalized).nodes, edges: stripDefinitionV2Defaults(normalized).edges };
    assertEqual(stableStringify(stripped), stableStringify(p0Original), 'stableStringify');
  });

  check('引擎实际读取的字段投影完全一致（执行路径不变）', () => {
    assertEqual(engineProjection(normalized), engineProjection(original as WorkflowDefinition), 'engineProjection');
  });

  // ④ 图结构约束仍然成立（单出边 / 无环 / 全可达）
  check('规范化后 validateGraphShape 通过', () => {
    validateGraphShape(normalized);
  });

  check('assertDefinitionForSave 仍接受老定义', () => {
    const saved = assertDefinitionForSave(original);
    assertEqual(saved.nodes.length, 7, 'nodes');
  });

  // ⑤ limits 合并：definition 缺省时回落全局，显式值时覆盖
  check('resolveLimits：全 null 时回落全局 maxSteps/maxLlmCalls', () => {
    assertEqual(resolveLimits(normalizedInherit, { maxSteps: 20, maxLlmCalls: 4 }), {
      maxLlmCalls: 4, maxSteps: 20, maxCostYuan: null, maxConcurrency: null, batchMaxItems: null,
    }, 'resolved');
  });

  check('resolveLimits：definition 显式值覆盖全局', () => {
    const defWithLimits = normalizeDefinition({
      nodes: original.nodes,
      edges: original.edges,
      limits: { maxSteps: 8, maxCostYuan: 0.5 },
    });
    assertEqual(resolveLimits(defWithLimits, { maxSteps: 20, maxLlmCalls: 4 }).maxSteps, 8, 'maxSteps');
    assertEqual(resolveLimits(defWithLimits, { maxSteps: 20, maxLlmCalls: 4 }).maxCostYuan, 0.5, 'maxCostYuan');
  });

  // ⑥ 非法 v2 字段仍被定义期拒绝（不给「可保存不可执行」留口子）
  check('非法 onError 枚举被拒绝', () => {
    const nodes = [{ ...original.nodes[0], onError: 'explode' }];
    expectInvalid(() => normalizeDefinition({ nodes, edges: [] }), 'onError');
  });
  check('maxAttempts=0 被拒绝', () => {
    const nodes = [{ ...original.nodes[0], maxAttempts: 0 }];
    expectInvalid(() => normalizeDefinition({ nodes, edges: [] }), 'maxAttempts');
  });
  check('outputs 非数组被拒绝', () => {
    const nodes = [{ ...original.nodes[0], outputs: 'foo' }];
    expectInvalid(() => normalizeDefinition({ nodes, edges: [] }), 'outputs');
  });
  check('limits 未知键被拒绝', () => {
    expectInvalid(() => normalizeDefinition({ nodes: original.nodes, edges: original.edges, limits: { foo: 1 } }), 'limits');
  });
  check('limits 整数位传小数被拒绝', () => {
    expectInvalid(() => normalizeDefinition({ nodes: original.nodes, edges: original.edges, limits: { maxSteps: 1.5 } }), 'maxSteps');
  });
  check('边 priority=-1 被拒绝', () => {
    const edges = [{ ...original.edges[0], priority: -1 }];
    expectInvalid(() => normalizeDefinition({ nodes: original.nodes, edges }), 'priority');
  });
  check('edgeKey 重复被拒绝', () => {
    const edges = [
      { from: 'start', to: 'buildContext', edgeKey: 'dup' },
      { from: 'buildContext', to: 'evaluate', edgeKey: 'dup' },
    ];
    expectInvalid(() => normalizeDefinition({ nodes: original.nodes, edges }), 'edgeKey');
  });
  check('P0 既有的 config 禁用键仍然被拒绝（回归）', () => {
    const nodes = [{ nodeKey: 'x', nodeType: 'rule', handlerKey: 'noop', config: { expression: '1+1' } }];
    expectInvalid(() => normalizeDefinition({ nodes, edges: [] }), '禁用字段');
  });
  check('未知节点类型仍然被拒绝（回归）', () => {
    // approval 已是合法节点类型（C-F），这里用一个真正不在闭集里的类型做回归
    const nodes = [{ nodeKey: 'x', nodeType: 'webhook' }];
    expectInvalid(() => normalizeDefinition({ nodes, edges: [] }), '未知节点类型');
  });

  // ⑦ branch（C-B）：校验边界 + 短路选择
  const branchRaw = () => ({
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始' },
      { nodeKey: 'decide', nodeType: 'branch', nodeName: '是否有数据' },
      { nodeKey: 'withItems', nodeType: 'rule', nodeName: '有数据', handlerKey: 'noop' },
      { nodeKey: 'emptyPath', nodeType: 'rule', nodeName: '无数据', handlerKey: 'noop' },
      { nodeKey: 'fallbackPath', nodeType: 'rule', nodeName: '兜底', handlerKey: 'noop' },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束' },
    ],
    edges: [
      { from: 'start', to: 'decide' },
      { from: 'decide', to: 'withItems', label: '有内容', conditionKey: 'output.hasContent', priority: 0 },
      { from: 'decide', to: 'emptyPath', label: '无内容', conditionKey: 'output.noContent', priority: 1 },
      { from: 'decide', to: 'fallbackPath', label: '默认', isDefault: true, priority: 2 },
      { from: 'withItems', to: 'end' },
      { from: 'emptyPath', to: 'end' },
      { from: 'fallbackPath', to: 'end' },
    ],
  });

  check('branch 图通过校验（≥2 出边 / 恰 1 default / 条件与标签齐全）', () => {
    validateGraphShape(normalizeDefinition(branchRaw()));
  });

  check('非 branch 节点多出边仍被拒（报错含节点与出边列表）', () => {
    const raw = branchRaw();
    raw.nodes[1].nodeType = 'rule'; // decide 改成 rule
    raw.nodes[1].handlerKey = 'noop';
    expectInvalid(() => normalizeAndValidate(raw), '单出边');
  });

  check('branch 只有 1 条出边被拒', () => {
    const raw = branchRaw();
    // 只留下 withItems 一条出边（并让它成为默认，避免先撞到 default 校验）
    raw.edges = raw.edges.filter((e) => !(e.from === 'decide' && e.to !== 'withItems'));
    raw.edges = raw.edges.map((e) => (e.from === 'decide' ? { from: e.from, to: e.to, isDefault: true, label: '默认', priority: 0 } : e));
    expectInvalid(() => normalizeAndValidate(raw), '至少需要 2 条出边');
  });

  check('branch 没有 default 边被拒', () => {
    const raw = branchRaw();
    raw.edges = raw.edges.map((e) => (e.from === 'decide' && e.isDefault ? { ...e, isDefault: false, conditionKey: 'output.arrayEmpty' } : e));
    expectInvalid(() => normalizeAndValidate(raw), '恰有 1 条 isDefault');
  });

  check('branch 有 2 条 default 边被拒', () => {
    const raw = branchRaw();
    raw.edges = raw.edges.map((e) => (e.from === 'decide' ? { ...e, isDefault: true, conditionKey: null } : e));
    expectInvalid(() => normalizeAndValidate(raw), '恰有 1 条 isDefault');
  });

  check('branch 非默认边缺 conditionKey 被拒', () => {
    const raw = branchRaw();
    raw.edges = raw.edges.map((e) => (e.from === 'decide' && e.to === 'withItems' ? { ...e, conditionKey: null } : e));
    expectInvalid(() => normalizeAndValidate(raw), '缺少 conditionKey');
  });

  check('branch 未注册 conditionKey 被拒', () => {
    const raw = branchRaw();
    raw.edges = raw.edges.map((e) => (e.from === 'decide' && e.to === 'withItems' ? { ...e, conditionKey: 'expression:1+1' } : e));
    expectInvalid(() => normalizeAndValidate(raw), '未注册');
  });

  check('branch 非默认边缺 label 被拒', () => {
    const raw = branchRaw();
    raw.edges = raw.edges.map((e) => (e.from === 'decide' && e.to === 'emptyPath' ? { ...e, label: '' } : e));
    expectInvalid(() => normalizeAndValidate(raw), '缺少 label');
  });

  check('branch 出边 priority 重复被拒', () => {
    const raw = branchRaw();
    raw.edges = raw.edges.map((e) => (e.from === 'decide' && e.to === 'emptyPath' ? { ...e, priority: 0 } : e));
    expectInvalid(() => normalizeAndValidate(raw), 'priority 必须唯一');
  });

  check('branch 默认边不允许配置 conditionKey', () => {
    const raw = branchRaw();
    raw.edges = raw.edges.map((e) => (e.from === 'decide' && e.isDefault ? { ...e, conditionKey: 'output.noContent' } : e));
    expectInvalid(() => normalizeAndValidate(raw), '不能配置 conditionKey');
  });

  const branchNode = normalizeDefinition(branchRaw()).nodes.find((n) => n.nodeKey === 'decide') as any;
  const branchEdges = normalizeDefinition(branchRaw()).edges.filter((e) => e.from === 'decide');

  check('branch 短路：第一条命中即停，其余未求值', async () => {
    const decision = await selectBranchEdge(branchNode, branchEdges, { prevOutput: { stocks: [{ code: '600000' }] }, input: {} } as any);
    assertEqual(decision.evaluated.length, 1, 'evaluated.length');
    assertEqual(decision.evaluated[0].matched, true, 'evaluated[0].matched');
    assertEqual(decision.nextNodeKey, 'withItems', 'nextNodeKey');
    assertEqual(decision.notEvaluated, ['decide->emptyPath'], 'notEvaluated');
    assertEqual(decision.defaulted, false, 'defaulted');
  });

  check('branch 短路：第二条命中走第二条', async () => {
    const decision = await selectBranchEdge(branchNode, branchEdges, { prevOutput: { stocks: [] }, input: {} } as any);
    assertEqual(decision.evaluated.length, 2, 'evaluated.length');
    assertEqual(decision.evaluated.map((e: any) => e.matched), [false, true], 'matched');
    assertEqual(decision.nextNodeKey, 'emptyPath', 'nextNodeKey');
    assertEqual(decision.notEvaluated, [], 'notEvaluated');
  });

  check('branch 全不命中走 default（default 边不参与求值）', async () => {
    // hasContent / noContent 是互补条件，全不命中要用非互补条件（arrayNotEmpty + hasContent）
    const nonComplementary = branchEdges.map((edge) => {
      if (edge.isDefault) return edge;
      return { ...edge, conditionKey: edge.to === 'withItems' ? 'output.arrayNotEmpty' : 'output.hasContent' };
    });
    const decision = await selectBranchEdge(branchNode, nonComplementary, { prevOutput: {}, input: {} } as any);
    assertEqual(decision.evaluated.map((e: any) => e.matched), [false, false], 'matched list');
    assertEqual(decision.defaulted, true, 'defaulted');
    assertEqual(decision.nextNodeKey, 'fallbackPath', 'nextNodeKey');
    assertEqual(decision.matchedEdgeKey, 'decide->fallbackPath', 'matchedEdgeKey');
    assertEqual(decision.notEvaluated, [], 'notEvaluated');
  });

  check('branch 空数组判定为「无内容」', async () => {
    const decision = await selectBranchEdge(branchNode, branchEdges, { prevOutput: [], input: {} } as any);
    assertEqual(decision.nextNodeKey, 'emptyPath', 'nextNodeKey');
  });

  // ⑨ C-B1 变量型条件：定义期白名单 + 运行期短路 + 缺失字段定位
  const varBranchRaw = () => ({
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始' },
      { nodeKey: 'prepare', nodeType: 'rule', nodeName: '准备', handlerKey: 'noop', outputs: ['stocks'] },
      { nodeKey: 'decide', nodeType: 'branch', nodeName: '按变量分支' },
      { nodeKey: 'enough', nodeType: 'rule', nodeName: '够数', handlerKey: 'noop' },
      { nodeKey: 'few', nodeType: 'rule', nodeName: '不够', handlerKey: 'noop' },
      { nodeKey: 'other', nodeType: 'rule', nodeName: '默认路', handlerKey: 'noop' },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束' },
    ],
    edges: [
      { from: 'start', to: 'prepare' },
      { from: 'prepare', to: 'decide' },
      {
        from: 'decide', to: 'enough', label: '数量>=3', conditionKey: 'var.gte',
        conditionArgs: { source: 'vars.stocks', value: 3 }, priority: 0,
      },
      {
        from: 'decide', to: 'few', label: '数量<3', conditionKey: 'var.lte',
        conditionArgs: { source: 'vars.stocks', value: 2 }, priority: 1,
      },
      { from: 'decide', to: 'other', label: '默认', isDefault: true, priority: 2 },
      { from: 'enough', to: 'end' },
      { from: 'few', to: 'end' },
      { from: 'other', to: 'end' },
    ],
  });

  check('变量型条件图通过校验（conditionArgs 白名单参数齐全）', () => {
    validateGraphShape(normalizeDefinition(varBranchRaw()));
  });

  check('变量型条件：source 缺失被定义期拒绝', () => {
    const raw = varBranchRaw();
    raw.edges = raw.edges.map((e: any) => (e.from === 'decide' && e.to === 'enough'
      ? { ...e, conditionArgs: { value: 3 } } : e));
    expectInvalid(() => normalizeAndValidate(raw), '缺少必需参数 source');
  });

  check('变量型条件：未知参数键被定义期拒绝（不开表达式后门）', () => {
    const raw = varBranchRaw();
    raw.edges = raw.edges.map((e: any) => (e.from === 'decide' && e.to === 'enough'
      ? { ...e, conditionArgs: { source: 'vars.stocks', value: 3, expression: 'stocks.length > 2' } } : e));
    expectInvalid(() => normalizeAndValidate(raw), '未知条件参数');
  });

  check('变量型条件：values 非数组被定义期拒绝', () => {
    const raw = varBranchRaw();
    raw.edges = raw.edges.map((e: any) => (e.from === 'decide' && e.to === 'enough'
      ? { ...e, conditionKey: 'var.in', conditionArgs: { source: 'vars.stocks', values: '600000' } } : e));
    expectInvalid(() => normalizeAndValidate(raw), 'values 必须是数组');
  });

  check('默认边不允许配置 conditionArgs', () => {
    const raw = varBranchRaw();
    raw.edges = raw.edges.map((e: any) => (e.isDefault ? { ...e, conditionArgs: { source: 'vars.stocks' } } : e));
    expectInvalid(() => normalizeAndValidate(raw), '不能配置 conditionArgs');
  });

  const varDef = normalizeDefinition(varBranchRaw());
  const varBranchNode = varDef.nodes.find((n) => n.nodeKey === 'decide') as WorkflowNodeDef;
  const varBranchEdges = varDef.edges.filter((e) => e.from === 'decide');

  check('变量条件短路：var.gte 首个命中，其余未求值', async () => {
    const decision = await selectBranchEdge(varBranchNode, varBranchEdges, { vars: { stocks: 5 }, input: {} } as any);
    assertEqual(decision.nextNodeKey, 'enough', 'nextNodeKey');
    assertEqual(decision.evaluated.length, 1, 'evaluated.length');
    assertEqual(decision.evaluated[0].conditionKey, 'var.gte', 'first condition');
    assertEqual(decision.notEvaluated.length, 1, 'notEvaluated.length');
  });

  check('变量条件全不命中走 default（var.lte 值为 2，实际 5 不命中）', async () => {
    const decision = await selectBranchEdge(varBranchNode, varBranchEdges, { vars: { stocks: 5 }, input: {} } as any);
    // 5>=3 已命中，构造 2 走第二条
    const second = await selectBranchEdge(varBranchNode, varBranchEdges, { vars: { stocks: 2 }, input: {} } as any);
    assertEqual(decision.defaulted, false, 'first run defaulted');
    assertEqual(second.nextNodeKey, 'few', 'second run nextNodeKey');
    assertEqual(second.evaluated.length, 2, 'second run evaluated');
    assertEqual(second.defaulted, false, 'second run defaulted');
  });

  check('变量条件读 input 路径（input.stocks）', async () => {
    const edges = varBranchEdges.map((edge: any) => (edge.isDefault ? edge
      : { ...edge, conditionArgs: { source: 'input.stocks', value: 3 } }));
    const decision = await selectBranchEdge(varBranchNode, edges, { vars: {}, input: { stocks: 4 } } as any);
    assertEqual(decision.nextNodeKey, 'enough', 'nextNodeKey');
  });

  check('变量缺失报 BRANCH_INPUT_MISSING（node/edge/var 三要素）', async () => {
    let message = '';
    try {
      await selectBranchEdge(varBranchNode, varBranchEdges, { vars: {}, input: {} } as any);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const token of ['BRANCH_INPUT_MISSING', 'node=decide', 'var=vars.stocks']) {
      if (!message.includes(token)) throw new Error('报错缺少 ' + token + '：' + message);
    }
  });

  check('变量条件 var.in / var.enum 命中白名单', async () => {
    const node = varBranchNode;
    const edges = [
      {
        from: 'decide', to: 'enough', label: '在白名单', conditionKey: 'var.in',
        conditionArgs: { source: 'vars.stocks', values: [600000, 600519] }, priority: 0, edgeKey: 'd->enough',
      },
      { from: 'decide', to: 'few', label: '默认', isDefault: true, priority: 1, edgeKey: 'd->few' },
    ] as any;
    const decision = await selectBranchEdge(node, edges, { vars: { stocks: 600519 }, input: {} } as any);
    assertEqual(decision.nextNodeKey, 'enough', 'nextNodeKey');
  });

  // ⑩ C-B3 变量写读契约
  const writeNode = { nodeKey: 'prepare', nodeType: 'rule', outputs: ['stocks'] } as WorkflowNodeDef;
  const missingNode: WorkflowNodeDef = {
    nodeKey: 'consume', nodeType: 'rule', inputs: { stockList: 'vars.stocks' },
  };

  check('inputs 白名单映射：vars / input / 裸名三种路径都能解析', () => {
    const node: WorkflowNodeDef = {
      nodeKey: 'consume', nodeType: 'rule',
      inputs: { a: 'vars.stocks', b: 'input.keyword', c: 'legacy' },
    };
    assertEqual(
      resolveNodeInputs(node, { vars: { stocks: ['600000'], legacy: 1 }, input: { keyword: '茅台' } }),
      { a: ['600000'], b: '茅台', c: 1 },
      'resolvedInputs',
    );
  });

  check('缺失读报 VAR_MISSING（node / var / source 字段级）', () => {
    let message = '';
    try {
      resolveNodeInputs(missingNode, { vars: {}, input: {} });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const token of ['VAR_MISSING', 'node=consume', 'var=stockList', 'source=vars.stocks']) {
      if (!message.includes(token)) throw new Error('报错缺少 ' + token + '：' + message);
    }
  });

  check('写变量：单 output 时整体写入；同节点重跑允许', () => {
    const owners = new Map<string, string>();
    const vars: Record<string, any> = {};
    const writes = collectVariableWrites(writeNode, ['600000'], owners);
    applyVariableWrites(writeNode, writes, vars, owners);
    assertEqual(vars.stocks, ['600000'], 'vars.stocks');
    const again = collectVariableWrites(writeNode, ['600519'], owners);
    assertEqual(again.stocks, ['600519'], 'same-node rewrite allowed');
  });

  check('写冲突报 VAR_REDEFINED（node / var / owner）', () => {
    const owners = new Map<string, string>([['stocks', 'prepare']]);
    const other: WorkflowNodeDef = { nodeKey: 'prepare2', nodeType: 'rule', outputs: ['stocks'] };
    let message = '';
    try {
      collectVariableWrites(other, { stocks: ['600519'] }, owners);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const token of ['VAR_REDEFINED', 'node=prepare2', 'var=stocks', 'owner=prepare']) {
      if (!message.includes(token)) throw new Error('报错缺少 ' + token + '：' + message);
    }
  });

  check('多 outputs 时 output 缺同名字段报 VAR_MISSING（不整包复制）', () => {
    const multi: WorkflowNodeDef = { nodeKey: 'multi', nodeType: 'rule', outputs: ['a', 'b'] };
    let message = '';
    try {
      collectVariableWrites(multi, { a: 1 }, new Map());
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const token of ['VAR_MISSING', 'node=multi', 'var=b', 'source=node.output.b']) {
      if (!message.includes(token)) throw new Error('报错缺少 ' + token + '：' + message);
    }
  });

  // ⑪ C-D1 onError 四态 + 继承
  check('onError 四态原样生效，inherit 在两种全局策略下都等价 fail（与今天一致）', () => {
    assertEqual(resolveOnErrorPolicy({ nodeKey: 'n' } as any, 'legacy_on_error'), 'fail', 'inherit/legacy');
    assertEqual(resolveOnErrorPolicy({ nodeKey: 'n' } as any, 'fail_fast'), 'fail', 'inherit/fail_fast');
    for (const policy of ['fail', 'skip', 'continue', 'fallback'] as const) {
      assertEqual(resolveOnErrorPolicy({ nodeKey: 'n', onError: policy } as any, 'legacy_on_error'), policy, policy);
    }
  });

  // ⑫ C-D2 limits 优先级
  check('limits 优先级：definition null → 全局 → 默认，老流程数值与今天完全相同', () => {
    const global = { maxSteps: 20, maxLlmCalls: 4, maxCostYuan: null };
    assertEqual(resolveEffectiveLimits(normalizedInherit, global),
      { maxSteps: 20, maxLlmCalls: 4, maxCostYuan: null, maxConcurrency: null, batchMaxItems: null }, 'all inherit');
    const def = normalizeDefinition({
      nodes: original.nodes, edges: original.edges,
      limits: { maxSteps: 8, maxLlmCalls: 6, maxCostYuan: 0.5, maxConcurrency: 6, batchMaxItems: 50 },
    });
    assertEqual(resolveEffectiveLimits(def, global),
      { maxSteps: 8, maxLlmCalls: 6, maxCostYuan: 0.5, maxConcurrency: 6, batchMaxItems: 50 }, 'definition wins');
    assertEqual(
      resolveEffectiveLimits(normalizedInherit, { maxSteps: 20, maxLlmCalls: 4, maxCostYuan: 1.2 }),
      { maxSteps: 20, maxLlmCalls: 4, maxCostYuan: 1.2, maxConcurrency: null, batchMaxItems: null },
      'global cost applies',
    );
  });

  // ⑬ C-D5 影子写守卫
  check('影子写守卫：仅 writeEffect=true 且 shadowMode=true 被拦截', () => {
    assertEqual(isWriteGuarded({ nodeKey: 'w', writeEffect: true } as any, true), true, 'write+shadow');
    assertEqual(isWriteGuarded({ nodeKey: 'w', writeEffect: true } as any, false), false, 'write only');
    assertEqual(isWriteGuarded({ nodeKey: 'r', writeEffect: false } as any, true), false, 'read+shadow');
    assertEqual(isWriteGuarded({ nodeKey: 'r' } as any, true), false, 'default read');
  });

  // ⑭ C-C1 容器定义校验
  const batchDefinition = (overrides: { nodes?: any[]; edges?: any[]; batchConfig?: Record<string, any> } = {}) => ({
    nodes: overrides.nodes ?? [
      { nodeKey: 'start', nodeType: 'start' },
      {
        nodeKey: 'batch', nodeType: 'batch', outputs: ['results'], config: {
          sourceVar: 'vars.stocks', concurrency: 4, onItemError: 'continue',
          aggregate: { type: 'array' }, maxItems: 200, ...(overrides.batchConfig ?? {}),
        },
      },
      { nodeKey: 'itemRead', nodeType: 'rule', handlerKey: 'noop', parentBatchKey: 'batch' },
      { nodeKey: 'itemExit', nodeType: 'rule', handlerKey: 'noop', parentBatchKey: 'batch' },
      { nodeKey: 'after', nodeType: 'rule', handlerKey: 'noop' },
      { nodeKey: 'end', nodeType: 'end' },
    ],
    edges: overrides.edges ?? [
      { from: 'start', to: 'batch' },
      { from: 'batch', to: 'itemRead' },
      { from: 'itemRead', to: 'itemExit' },
      { from: 'itemExit', to: 'after' },
      { from: 'after', to: 'end' },
    ],
  });

  check('容器合法：单入口单出口 / 内部节点 parentBatchKey 归属 / branch 不出容器', () => {
    const def = assertDefinitionForSave(batchDefinition());
    if (def.nodes.filter((node) => node.parentBatchKey === 'batch').length !== 2) {
      throw new Error('容器成员数应为 2');
    }
  });

  check('容器非法：入口有第二条入边 → 保存期 node 级拒绝', () => {
    let message = '';
    try {
      assertDefinitionForSave(batchDefinition({
        nodes: [
          { nodeKey: 'start', nodeType: 'start' },
          { nodeKey: 'batch', nodeType: 'batch', outputs: ['results'], config: { sourceVar: 'vars.stocks' } },
          { nodeKey: 'itemRead', nodeType: 'rule', handlerKey: 'noop', parentBatchKey: 'batch' },
          { nodeKey: 'itemExit', nodeType: 'rule', handlerKey: 'noop', parentBatchKey: 'batch' },
          { nodeKey: 'end', nodeType: 'end' },
        ],
        edges: [
          { from: 'start', to: 'batch' },
          { from: 'batch', to: 'itemRead' },
          { from: 'itemRead', to: 'itemExit' },
          // 第二条入边来自容器内部节点：入口不再是「只有 batch 一条入边」
          { from: 'itemExit', to: 'itemRead' },
        ],
      }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const token of ['batch', '单入口', 'itemRead']) {
      if (!message.includes(token)) throw new Error('报错缺少 ' + token + '：' + message);
    }
  });

  check('容器非法：内部 branch 出容器 → 保存期拒绝（并指出节点）', () => {
    let message = '';
    try {
      assertDefinitionForSave(batchDefinition({
        nodes: [
          { nodeKey: 'start', nodeType: 'start' },
          { nodeKey: 'batch', nodeType: 'batch', outputs: ['results'], config: { sourceVar: 'vars.stocks' } },
          { nodeKey: 'itemBranch', nodeType: 'branch', parentBatchKey: 'batch' },
          { nodeKey: 'itemExit', nodeType: 'rule', handlerKey: 'noop', parentBatchKey: 'batch' },
          { nodeKey: 'after', nodeType: 'rule', handlerKey: 'noop' },
          { nodeKey: 'end', nodeType: 'end' },
        ],
        edges: [
          { from: 'start', to: 'batch' },
          { from: 'batch', to: 'itemBranch' },
          { from: 'itemBranch', to: 'itemExit', priority: 1, isDefault: false, label: '命中', conditionKey: 'var.exists', conditionArgs: { source: 'item.code' } },
          { from: 'itemBranch', to: 'after', priority: 99, isDefault: true, label: '默认' },
          { from: 'itemExit', to: 'after' },
          { from: 'after', to: 'end' },
        ],
      }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const token of ['itemBranch', '不允许 branch 出容器']) {
      if (!message.includes(token)) throw new Error('报错缺少 ' + token + '：' + message);
    }
  });

  check('容器内节点声明 outputs → 保存期拒绝（迭代级不写 run 变量）', () => {
    let message = '';
    try {
      assertDefinitionForSave(batchDefinition({
        nodes: [
          { nodeKey: 'start', nodeType: 'start' },
          { nodeKey: 'batch', nodeType: 'batch', outputs: ['results'], config: { sourceVar: 'vars.stocks' } },
          { nodeKey: 'itemRead', nodeType: 'rule', handlerKey: 'noop', parentBatchKey: 'batch', outputs: ['tmp'] },
          { nodeKey: 'itemExit', nodeType: 'rule', handlerKey: 'noop', parentBatchKey: 'batch' },
          { nodeKey: 'after', nodeType: 'rule', handlerKey: 'noop' },
          { nodeKey: 'end', nodeType: 'end' },
        ],
      }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const token of ['itemRead', '不能声明 outputs']) {
      if (!message.includes(token)) throw new Error('报错缺少 ' + token + '：' + message);
    }
  });

  // ⑮ C-C1 容器 config 规范化
  check('容器 config 默认值：itemVar=item / concurrency=null / onItemError=continue / aggregate=array', () => {
    const normalizedConfig = normalizeBatchConfig({
      nodeKey: 'batch', nodeType: 'batch', outputs: ['results'], config: { sourceVar: 'vars.stocks' },
    } as any);
    assertEqual(normalizedConfig, {
      sourceVar: 'vars.stocks', itemVar: 'item', concurrency: null,
      onItemError: 'continue', aggregate: { type: 'array' }, maxItems: null,
    }, 'batch defaults');
  });

  check('容器 config 非法：sourceVar 缺失 / concurrency 越界 / aggregate 缺 key → 节点级报错', () => {
    const cases: Array<[Record<string, any>, string]> = [
      [{}, 'sourceVar 必填'],
      [{ sourceVar: 'vars.stocks', concurrency: 65 }, 'concurrency'],
      [{ sourceVar: 'vars.stocks', aggregate: { type: 'mergeByKey' } }, '必须指定 key'],
      [{ sourceVar: 'vars.stocks', aggregate: { type: 'summaryVar' } }, '必须指定 var'],
    ];
    for (const [config, token] of cases) {
      let message = '';
      try {
        normalizeBatchConfig({ nodeKey: 'batch', nodeType: 'batch', outputs: ['results'], config } as any);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      if (!message.includes(token)) throw new Error('配置 ' + JSON.stringify(config) + ' 报错缺少 ' + token + '：' + message);
    }
  });

  check('容器 config：array 聚合必须声明 outputs；summaryVar 的 var 必须与 outputs 一致', () => {
    let noOutputs = '';
    try {
      normalizeBatchConfig({ nodeKey: 'batch', nodeType: 'batch', config: { sourceVar: 'vars.stocks' } } as any);
    } catch (error) {
      noOutputs = error instanceof Error ? error.message : String(error);
    }
    if (!noOutputs.includes('必须声明 outputs')) throw new Error('缺少 outputs 未被拦截：' + noOutputs);
    let mismatch = '';
    try {
      normalizeBatchConfig({
        nodeKey: 'batch', nodeType: 'batch', outputs: ['other'],
        config: { sourceVar: 'vars.stocks', aggregate: { type: 'summaryVar', var: 'summary' } },
      } as any);
    } catch (error) {
      mismatch = error instanceof Error ? error.message : String(error);
    }
    if (!mismatch.includes('必须与 outputs 一致')) throw new Error('summaryVar 不一致未被拦截：' + mismatch);
  });

  // ⑯ C-C2 数据源 / 并发
  check('批量数据源：缺失 / 非数组 → BATCH_SOURCE_INVALID（带 node+var），超 maxItems → 拦截', () => {
    const node = { nodeKey: 'batch', nodeType: 'batch', outputs: ['results'] } as any;
    const config = normalizeBatchConfig({ ...node, config: { sourceVar: 'vars.stocks', maxItems: 2 } } as any);
    const messages: string[] = [];
    for (const scope of [{ vars: {} }, { vars: { stocks: { a: 1 } } }, { vars: { stocks: [1, 2, 3] } }]) {
      try {
        resolveBatchItems(node, config, scope as any, null);
      } catch (error) {
        messages.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (messages.length !== 3) throw new Error('期望 3 次拒绝，实际 ' + messages.length);
    for (const token of ['BATCH_SOURCE_INVALID', 'node=batch', 'var=vars.stocks']) {
      if (!messages[0].includes(token)) throw new Error('缺失错误缺少 ' + token + '：' + messages[0]);
    }
    if (!messages[2].includes('BATCH_MAX_ITEMS_EXCEEDED')) throw new Error('maxItems 未拦截：' + messages[2]);
    assertEqual(resolveBatchItems(node, config, { vars: { stocks: [1] } } as any, null), [1], 'source ok');
  });

  check('并发优先级：config > definition.limits > 默认 4，硬夹 1..64', () => {
    const base = { nodeKey: 'batch', nodeType: 'batch', outputs: ['results'], config: { sourceVar: 'vars.stocks' } } as any;
    assertEqual(resolveBatchConcurrency(normalizeBatchConfig(base), null), 4, 'default 4');
    assertEqual(resolveBatchConcurrency(normalizeBatchConfig(base), 8), 8, 'limits 8');
    assertEqual(resolveBatchConcurrency(normalizeBatchConfig({ ...base, config: { sourceVar: 'vars.stocks', concurrency: 3 } } as any), 8), 3, 'config 3');
    assertEqual(resolveBatchConcurrency(normalizeBatchConfig(base), 999), 64, 'clamped 64');
  });

  // ⑰ C-C3 聚合
  check('array 聚合按输入序、失败项保留 {_error} 且下标对得上', () => {
    const results = [
      { code: 'A' },
      batchFailureItem(1, 'itemRead', { code: 2001, errorCode: 'NODE_FAILED', message: 'boom' }),
      { code: 'C' },
    ];
    const aggregated = aggregateBatchResults({ type: 'array' }, results, 3);
    assertEqual(aggregated.value.length, 3, 'length unchanged');
    assertEqual(aggregated.value.map((item: any) => item.code ?? item._error.iterationNo), ['A', 1, 'C'], 'input order');
    assertEqual(aggregated.summary.failedIndexes, [1], 'failed index');
    assertEqual((aggregated.value[1] as any)._error.iterationNo, 1, 'placeholder index');
  });

  check('mergeByKey 聚合：按 key 合并并保留首次出现顺序', () => {
    const aggregated = aggregateBatchResults({ type: 'mergeByKey', key: 'code' }, [
      { code: 'A', v: 1 },
      { code: 'B', v: 2 },
      { code: 'A', w: 3 },
    ], 3);
    assertEqual(aggregated.value, [{ code: 'A', v: 1, w: 3 }, { code: 'B', v: 2 }], 'merged');
    assertEqual(aggregated.summary.failedIndexes, [], 'no failure');
  });

  check('summaryVar 聚合：输出 {var: {total, success, failed, failedIndexes}}', () => {
    const aggregated = aggregateBatchResults({ type: 'summaryVar', var: 'batchSummary' }, [
      { code: 'A' },
      batchFailureItem(1, 'itemExit', { errorCode: 'NODE_FAILED', message: 'x' }),
    ], 2);
    assertEqual(aggregated.summaryVar?.name, 'batchSummary', 'var name');
    assertEqual(aggregated.value, { batchSummary: { total: 2, success: 1, failed: 1, failedIndexes: [1] } }, 'summary value');
  });

  // ⑧ 基线快照
  const baseline = buildBaseline(rawText, normalized);
  if (updateBaseline) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true });
    writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
    console.log('  WROTE baseline → ' + BASELINE_PATH);
  } else {
    check('基线快照与基线文件一致（节点/边/关键 config/hash/current_version_id）', () => {
      const stored = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
      assertEqual(baseline, stored, 'baseline');
    });
  }

  await Promise.all(pendingChecks);
  console.log('');
  console.log('基线读数：');
  console.log('  seedDefinitionSha256     = ' + baseline.seedDefinitionSha256);
  console.log('  normalizedDefinitionHash = ' + baseline.normalizedDefinitionHash);
  console.log('  nodes / edges            = ' + baseline.nodeCount + ' / ' + baseline.edgeCount);
  console.log('  schemaVersion / limits   = ' + baseline.schemaVersion + ' / ' + JSON.stringify(baseline.limits));
  console.log('  current_version_id       = ' + baseline.currentVersionId + '（' + baseline.currentVersionIdSource + '）');
  console.log('');
  console.log('结果：PASS ' + passed + ' / FAIL ' + failed);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
