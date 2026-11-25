/**
 * 统一响应封装工具
 * 所有API响应统一使用此工具生成
 */

/**
 * 成功响应
 * @param data 响应数据
 * @param message 提示信息
 */
export function success<T = any>(data: T, message: string = 'success') {
  return {
    code: 0,
    data,
    message,
  };
}

/**
 * 分页成功响应
 * @param list 数据列表
 * @param total 总数量
 * @param page 当前页码
 * @param pageSize 每页数量
 */
export function paginated<T = any>(
  list: T[],
  total: number,
  page: number,
  pageSize: number
) {
  return {
    code: 0,
    data: {
      list,
      total,
      page,
      pageSize,
    },
    message: 'success',
  };
}

/**
 * 错误响应
 * @param code 错误码
 * @param message 错误信息
 * @param data 附加业务数据（如无行情证券清单），默认 null
 */
export function fail(code: number, message: string, data: any = null) {
  return {
    code,
    data,
    message,
  };
}
