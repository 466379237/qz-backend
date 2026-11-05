/**
 * 只读工具入参校验（JSON Schema 子集）
 *
 * 为什么自己写而不用 ajv：
 *   1) 口径 A4 明确本批不新增依赖；
 *   2) 注册表里的 schema 只用 type/required/enum/pattern/minimum/maximum/minItems/maxItems/
 *      additionalProperties/format 这几个键，没必要引入完整 JSON Schema 实现；
 *   3) 校验错误需要转成项目统一的 1001，自带实现更容易保证错误文案稳定。
 *
 * 模型永远只提交 toolKey + 参数对象，本文件不参与任何路由/HTTP 语义。
 */

export interface SchemaValidationResult {
  ok: boolean;
  message?: string;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验入参对象是否符合注册表中的 input_schema
 * 只支持 P0 用到的 JSON Schema 子集；遇到未知关键字按「不校验」处理，避免误伤。
 */
export function validateToolParams(schema: any, params: unknown): SchemaValidationResult {
  // schema 缺失时只要求是对象，避免历史脏数据把工具完全锁死
  if (!schema || !isPlainObject(schema)) {
    return isPlainObject(params) ? { ok: true } : { ok: false, message: '参数必须是对象' };
  }

  if (schema.type === 'object' || schema.properties) {
    if (!isPlainObject(params)) return { ok: false, message: '参数必须是对象' };

    const required: string[] = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (params[key] === undefined || params[key] === null || params[key] === '') {
        return { ok: false, message: `缺少必填参数: ${key}` };
      }
    }

    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    // additionalProperties=false 时拒绝白名单外字段，防止模型塞入 url/method 之类的「路由意图」
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(params)) {
        if (params[key] === undefined) continue;
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          return { ok: false, message: `未知参数: ${key}` };
        }
      }
    }

    for (const [key, propSchema] of Object.entries(properties)) {
      const value = params[key];
      if (value === undefined || value === null) continue;
      const result = validateValue(propSchema as any, value, key);
      if (!result.ok) return result;
    }
    return { ok: true };
  }

  return validateValue(schema, params, 'params');
}

function validateValue(schema: any, value: unknown, path: string): SchemaValidationResult {
  if (!schema || !isPlainObject(schema)) return { ok: true };

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return { ok: false, message: `参数 ${path} 取值不在允许范围: ${String(value)}` };
  }

  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') return { ok: false, message: `参数 ${path} 必须是字符串` };
    if (schema.format === 'date' && !DATE_PATTERN.test(value)) {
      return { ok: false, message: `参数 ${path} 必须是 YYYY-MM-DD 日期` };
    }
    if (typeof schema.pattern === 'string' && schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          return { ok: false, message: `参数 ${path} 不匹配格式要求` };
        }
      } catch {
        // 正则本身非法时忽略该项校验，避免注册表笔误导致工具不可用
      }
    }
    return { ok: true };
  }

  if (type === 'integer' || type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, message: `参数 ${path} 必须是数字` };
    }
    if (type === 'integer' && !Number.isInteger(value)) {
      return { ok: false, message: `参数 ${path} 必须是整数` };
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return { ok: false, message: `参数 ${path} 不能小于 ${schema.minimum}` };
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return { ok: false, message: `参数 ${path} 不能大于 ${schema.maximum}` };
    }
    return { ok: true };
  }

  if (type === 'boolean') {
    return typeof value === 'boolean' ? { ok: true } : { ok: false, message: `参数 ${path} 必须是布尔值` };
  }

  if (type === 'array') {
    if (!Array.isArray(value)) return { ok: false, message: `参数 ${path} 必须是数组` };
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return { ok: false, message: `参数 ${path} 至少需要 ${schema.minItems} 项` };
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return { ok: false, message: `参数 ${path} 最多 ${schema.maxItems} 项` };
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const itemResult = validateValue(schema.items, value[i], `${path}[${i}]`);
        if (!itemResult.ok) return itemResult;
      }
    }
    return { ok: true };
  }

  if (type === 'object') {
    if (!isPlainObject(value)) return { ok: false, message: `参数 ${path} 必须是对象` };
    return validateToolParams(schema, value);
  }

  return { ok: true };
}
