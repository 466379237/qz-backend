/**
 * 数据获取模块 — 通用工具（唯一事实来源）
 *
 * 收敛原先分散在 stockPrice/stockKline 内的重复实现：
 *  - getMarketPrefix：行情源主机前缀转换（新浪/腾讯/东财共用同一套市场前缀规则）
 *  - isLikelyGarbledName：外源中文名乱码检测（原定义于 stockPrice，迁入本模块统一管理）
 *  - classifySecurity：证券类型识别（复用 utils/securityType）
 *
 * 为什么收敛：多个服务各自维护一份相同前缀逻辑，改一处漏一处，曾因前缀判断不一致导致转债/ETF 请求打错主机。
 */

import { classifySecurityType } from '../../utils/securityType.js';
import type { SecurityType } from './types.js';

/**
 * 市场前缀转换（sh 沪 / sz 深 / bj 北）
 * 规则：11[0138] 沪市可转债 → sh；5/6 开头沪（A股/基金/ETF）→ sh；
 *       0/1/3 开头深（A股/ETF/深市转债）→ sz；其余（4/8/9）→ bj。
 */
export function getMarketPrefix(stockCode: string): string {
  if (/^11[0138]/.test(stockCode)) return 'sh'; // 沪市可转债（110/111/113/118 开头）
  if (/^[56]/.test(stockCode)) return 'sh';  // 沪市 A 股 + 沪市基金/ETF（510/512/513/515/588…）
  if (/^[013]/.test(stockCode)) return 'sz'; // 深市 A 股 + 深市基金/ETF（159…）+ 深市可转债（123/127/128）
  return 'bj';                               // 北交所（4/8/9 开头）
}

/**
 * 判断名称串是否疑似乱码（mojibake）
 * 允许的合法字符：CJK 汉字、全角标点、ASCII 字母/数字/常用符号；
 * 出现其他字符（替换符、希伯来/希腊/西里尔等由编码错乱产生的码点）即判定为乱码。
 * 用于拦截外部行情（如新浪 GBK 被按 UTF-8 解码）产生的乱码名称，防止其覆盖库表正确名称。
 */
export function isLikelyGarbledName(s: string | null | undefined): boolean {
  if (!s) return true; // 空串视为异常，交由调用方回退
  if (s.includes('\uFFFD')) return true; // U+FFFD 替换符必为乱码
  // eslint-disable-next-line no-misleading-character-class
  return /[^\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u0020-\u007E·—・（）()、，。！？：；《》％°×/]/g.test(s);
}

/**
 * 证券类型识别（股票/ETF/转债），缺省按代码规则推断
 * @param code 6 位证券代码
 * @param type 显式指定类型；缺省时经 classifySecurityType(code) 推断
 */
export function classifySecurity(code: string, type?: SecurityType): SecurityType {
  if (type && ['STOCK', 'ETF', 'CB'].includes(type)) return type;
  return classifySecurityType(code);
}