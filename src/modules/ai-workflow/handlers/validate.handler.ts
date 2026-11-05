import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeExecutionResult,
  type WorkflowNodeDef,
} from '../types.js';

/**
 * validate 节点（P0 B3）
 *
 * 定位：对上游输出做「结构层」校验，属于 B4 `outputContractValidate` 的通用前置形态。
 * 只读、无副作用；不通过即抛 2001，由引擎把 run 置 FAILED。
 *
 * 支持的配置（全部为标量/数组白名单，不允许写代码或表达式）：
 *   - requiredKeys: string[]    必需字段，存在且非空（null/undefined/''/空数组都不算）
 *   - enums: { [key]: any[] }   指定字段的取值必须落在枚举内
 *   - expectArrayKey: string    指定字段必须是数组
 */

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

export async function executeValidateNode(
  node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> {
  const config = (node.config || {}) as Record<string, any>;
  const target = ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;

  if (target === null || typeof target !== 'object' || Array.isArray(target)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `validate 节点 ${node.nodeKey} 的上游输出不是对象，无法校验`);
  }

  const payload = target as Record<string, any>;
  const checkedKeys: string[] = [];

  const requiredKeys = Array.isArray(config.requiredKeys) ? config.requiredKeys.map((key: unknown) => String(key)) : [];
  for (const key of requiredKeys) {
    checkedKeys.push(key);
    if (isEmptyValue(payload[key])) {
      throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `validate 节点 ${node.nodeKey} 缺少必需字段: ${key}`);
    }
  }

  if (config.enums && typeof config.enums === 'object' && !Array.isArray(config.enums)) {
    for (const [key, allowed] of Object.entries(config.enums as Record<string, unknown>)) {
      if (!Array.isArray(allowed)) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `validate 节点 ${node.nodeKey} 的 enums.${key} 必须是数组`);
      }
      checkedKeys.push(key);
      const value = payload[key];
      if (value !== undefined && value !== null && !(allowed as unknown[]).includes(value)) {
        throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `validate 节点 ${node.nodeKey} 字段 ${key} 取值不在枚举内: ${String(value)}`);
      }
    }
  }

  const expectArrayKey = config.expectArrayKey ? String(config.expectArrayKey) : '';
  if (expectArrayKey) {
    checkedKeys.push(expectArrayKey);
    if (!Array.isArray(payload[expectArrayKey])) {
      throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `validate 节点 ${node.nodeKey} 字段 ${expectArrayKey} 必须是数组`);
    }
  }

  return { output: { valid: true, checkedKeys } };
}
