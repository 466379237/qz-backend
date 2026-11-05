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
import type { WorkflowDefinition } from '../src/modules/ai-workflow/types.js';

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

  // ② 老定义进 → 新定义出
  check('老定义读入后节点/边数量不变（7 节点 / 6 边）', () => {
    assertEqual(normalized.nodes.length, 7, 'nodeCount');
    assertEqual(normalized.edges.length, 6, 'edgeCount');
  });

  check('规范化后 schemaVersion=2 且 limits 全部为 null（继承全局）', () => {
    assertEqual(normalized.schemaVersion, 2, 'schemaVersion');
    assertEqual(normalized.limits, {
      maxLlmCalls: null, maxSteps: null, maxCostYuan: null, maxConcurrency: null, batchMaxItems: null,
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
    assertEqual(stripDefinitionV2Defaults(normalized), original, 'stripped vs original');
  });

  check('两版同一 stableStringify（hash 只差 v2 字段，剥回后 hash 恒等）', () => {
    const stripped = { nodes: stripDefinitionV2Defaults(normalized).nodes, edges: stripDefinitionV2Defaults(normalized).edges };
    assertEqual(stableStringify(stripped), stableStringify(original), 'stableStringify');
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
    assertEqual(resolveLimits(normalized, { maxSteps: 20, maxLlmCalls: 4 }), {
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
    const nodes = [{ nodeKey: 'x', nodeType: 'approval' }];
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
  console.log('  schemaVersion / limits   = ' + baseline.schemaVersion + ' / 全 null');
  console.log('  current_version_id       = ' + baseline.currentVersionId + '（' + baseline.currentVersionIdSource + '）');
  console.log('');
  console.log('结果：PASS ' + passed + ' / FAIL ' + failed);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
