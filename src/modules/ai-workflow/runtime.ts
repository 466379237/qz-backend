import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeOnErrorPolicy,
  type WorkflowDefinition,
  type WorkflowNodeDef,
} from './types.js';

/**
 * 工作流运行期纯函数（C-B3 / C-B4 / C-D1）
 *
 * 为什么单独抽文件：这些判定（变量路径解析、写冲突、onError 降级、影子写守卫）
 * 必须能脱库单测。engine.ts 一旦 import 数据库就无法离线验证，而它们恰好是
 * 「变量契约是否生效 / 影子是否零写入」这类验收点的证据来源。
 */

/** 变量三层作用域：run 级 vars / 迭代级 item,index / 执行入参 input */
export interface VariableScope {
  vars?: Record<string, any>;
  input?: Record<string, any>;
  iteration?: { item?: any; index?: number; key?: string };
}

export interface VariableLookup {
  found: boolean;
  value?: any;
  /** 命中的作用域名，仅用于报错定位 */
  scope?: 'vars' | 'input' | 'iteration';
}

/** 取值：对象自有属性 / 数组下标；任一环节缺失即 found=false */
function readSegment(base: any, segment: string): { found: boolean; value?: any } {
  if (base === null || base === undefined) return { found: false };
  if (Array.isArray(base)) {
    const index = Number(segment);
    if (!Number.isInteger(index) || index < 0 || index >= base.length) return { found: false };
    return { found: true, value: base[index] };
  }
  if (typeof base === 'object') {
    if (!Object.prototype.hasOwnProperty.call(base, segment)) return { found: false };
    return { found: true, value: (base as Record<string, any>)[segment] };
  }
  return { found: false };
}

/**
 * 读取变量路径（C-B3）
 *
 * 支持：
 *   vars.foo / vars.foo.bar   → run 级变量
 *   input.foo / input.a.b     → 执行入参
 *   item / item.foo           → 迭代项（C-C 注入）
 *   index                     → 迭代下标
 *   裸名 foo                  → 等价 vars.foo（与节点 outputs 声明一致）
 */
export function readVariablePath(path: string, scope: VariableScope): VariableLookup {
  const raw = String(path ?? '').trim();
  if (!raw) return { found: false };
  const segments = raw.split('.').map((item) => item.trim()).filter(Boolean);
  if (!segments.length) return { found: false };

  const head = segments[0];
  let current: any;
  let rest: string[];
  let scopeName: 'vars' | 'input' | 'iteration';

  if (head === 'vars') {
    current = scope.vars;
    rest = segments.slice(1);
    scopeName = 'vars';
  } else if (head === 'input') {
    current = scope.input;
    rest = segments.slice(1);
    scopeName = 'input';
  } else if (head === 'iteration') {
    current = scope.iteration;
    rest = segments.slice(1);
    scopeName = 'iteration';
  } else if (head === 'item' || head === 'index') {
    // item.foo / index 都先回到迭代作用域，再按原段取值
    current = scope.iteration;
    rest = segments;
    scopeName = 'iteration';
  } else {
    current = scope.vars;
    rest = segments;
    scopeName = 'vars';
  }

  for (const segment of rest) {
    const step = readSegment(current, segment);
    if (!step.found) return { found: false, scope: scopeName };
    current = step.value;
  }
  return { found: true, value: current, scope: scopeName };
}

/** 字段级 VAR_MISSING：node / var / source 三要素齐全，直接可定位 */
export function varMissingError(nodeKey: string, varName: string, source: string): WorkflowError {
  return WorkflowError.from(
    ENGINE_ERRORS.VAR_MISSING,
    'VAR_MISSING: node=' + nodeKey + ', var=' + varName + ', source=' + source,
  );
}

/**
 * 解析节点 inputs 白名单映射（C-B3）
 * 任一别名读不到 → 进入 handler 前抛 VAR_MISSING（不允许 handler 拿到 undefined 静默继续）
 */
export function resolveNodeInputs(node: WorkflowNodeDef, scope: VariableScope): Record<string, any> {
  const mapping = node.inputs ?? {};
  const resolved: Record<string, any> = {};
  for (const [alias, path] of Object.entries(mapping)) {
    const lookup = readVariablePath(String(path), scope);
    if (!lookup.found) throw varMissingError(node.nodeKey, alias, String(path));
    resolved[alias] = lookup.value;
  }
  return resolved;
}

/** 一个节点声明了多个 outputs 时，从 output 里按名字取；单 output 直接整体写入 */
function extractOutputValue(node: WorkflowNodeDef, output: any, name: string, total: number): any {
  if (output !== null && typeof output === 'object' && !Array.isArray(output)
    && Object.prototype.hasOwnProperty.call(output, name)) {
    return (output as Record<string, any>)[name];
  }
  if (total === 1) return output;
  throw varMissingError(node.nodeKey, name, 'node.output.' + name);
}

/**
 * 收集本节点要写入的 run 级变量（C-B3：写一次不可变）
 *
 * - 同名变量已被**其他**节点写过 → VAR_REDEFINED（同节点 resume 重跑允许）；
 * - 多 outputs 时 output 必须带同名字段，否则按 VAR_MISSING 报（避免把整个 output 复制成多个变量）。
 */
export function collectVariableWrites(
  node: WorkflowNodeDef,
  output: any,
  owners: Map<string, string>,
): Record<string, any> {
  const names = node.outputs ?? [];
  if (!names.length) return {};
  const writes: Record<string, any> = {};
  for (const name of names) {
    const owner = owners.get(name);
    if (owner && owner !== node.nodeKey) {
      throw WorkflowError.from(
        ENGINE_ERRORS.VAR_REDEFINED,
        'VAR_REDEFINED: node=' + node.nodeKey + ', var=' + name + ', owner=' + owner + '（run 内变量写一次不可变）',
      );
    }
    writes[name] = extractOutputValue(node, output, name, names.length);
  }
  return writes;
}

/** 应用变量写入：同步更新内存快照与归属表（持久化由调用方 UPSERT） */
export function applyVariableWrites(
  node: WorkflowNodeDef,
  writes: Record<string, any>,
  vars: Record<string, any>,
  owners: Map<string, string>,
): void {
  for (const [name, value] of Object.entries(writes)) {
    vars[name] = value;
    owners.set(name, node.nodeKey);
  }
}

/** onError=fallback 的静态兜底输出：缺省空对象，保证下游拿到可读的占位 */
export function fallbackOutputOf(node: WorkflowNodeDef): any {
  return node.fallbackOutput === undefined ? {} : node.fallbackOutput;
}

/** 解析生效的失败策略（C-D1：inherit 继承全局） */
export type EffectiveOnErrorPolicy = 'fail' | 'skip' | 'continue' | 'fallback';

export function resolveOnErrorPolicy(
  node: WorkflowNodeDef,
  globalPolicy: 'legacy_on_error' | 'fail_fast',
): EffectiveOnErrorPolicy {
  const policy: NodeOnErrorPolicy = node.onError ?? 'inherit';
  if (policy === 'inherit') {
    // 两种全局策略在引擎侧都表现为「节点失败即 run 失败」；是否回落旧路径由 rollout 层决定
    return globalPolicy === 'fail_fast' ? 'fail' : 'fail';
  }
  return policy;
}

/** 影子执行写守卫（C-D5）：只有显式 writeEffect 节点会被拦截 */
export function isWriteGuarded(node: WorkflowNodeDef, shadowMode: boolean): boolean {
  return Boolean(shadowMode) && node.writeEffect === true;
}

/** 生效配额：definition.limits > 全局 sys_configs > 内置默认（内置默认已在 EngineConfig 里） */
export interface EffectiveLimits {
  maxSteps: number;
  maxLlmCalls: number;
  maxCostYuan: number | null;
  /** C-C2：流程级并发上限；未配置为 null，由容器/执行器兜底 4 */
  maxConcurrency: number | null;
  /** C-C2：流程级批量项数上限；未配置为 null，由容器 maxItems 兜底 */
  batchMaxItems: number | null;
}

export function resolveEffectiveLimits(
  definition: WorkflowDefinition,
  global: { maxSteps: number; maxLlmCalls: number; maxCostYuan: number | null },
): EffectiveLimits {
  const limits = definition.limits ?? {};
  const pickInt = (local: number | null | undefined, globalValue: number): number => {
    if (typeof local === 'number' && Number.isFinite(local) && local >= 0) return local;
    return globalValue;
  };
  const pickNumber = (local: number | null | undefined, globalValue: number | null): number | null => {
    if (typeof local === 'number' && Number.isFinite(local) && local >= 0) return local;
    return globalValue;
  };
  return {
    maxSteps: pickInt(limits.maxSteps, global.maxSteps),
    maxLlmCalls: pickInt(limits.maxLlmCalls, global.maxLlmCalls),
    maxCostYuan: pickNumber(limits.maxCostYuan, global.maxCostYuan),
    maxConcurrency: pickNumber(limits.maxConcurrency, null),
    batchMaxItems: pickNumber(limits.batchMaxItems, null),
  };
}
