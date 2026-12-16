/**
 * 多角色提示词兼容层（P0 提示词收敛）
 *
 * 背景：
 *   1) 单请求四角色 / 两段式会把 4 个角色的 system prompt 拼进同一个请求，
 *      而角色模板自身还带一份完整输出 JSON 示例（role/stance/view/overall），
 *      与统一输出契约冲突，既浪费 token 也提高结构漂移与截断概率；
 *   2) 多空角色原先互相要求「替对方辩解」，导致四视角同质化。
 *
 * 本模块只做纯文本处理，不依赖数据库/LLM：
 *   - extractRolePerspective：合并模式下只取「角色视角」段，丢弃输出示例；
 *   - upgradeStoredRolePrompt：补丁脚本按模板原文升级存量提示词，自定义内容不覆盖；
 *   - upgradeStoredSystemPrompt：统一缺数据表达，并移除服务端权威字段输出要求。
 */

/** 新模板中「视角段」的结束标记；其后的输出说明仅在并行模式使用 */
export const MERGE_ROLE_PERSPECTIVE_END = '【视角段结束】';

/** 合并模式下的共同要求（整份 system 只出现一次，替代每个角色各自的输出示例） */
export const MERGED_ROLE_RULES = `## 多角色共同要求（输出结构只按末尾统一契约）
1. 每个角色只给本视角结论，不替其它角色发言；不要输出 role、stance、overall 等字段。
2. 只引用输入中的【权威…】数据块；数据缺失时写「缺少<具体数据名>数据，无法判断」，禁止编造数值。
3. 观点用白话：先结论后依据；专业词首次出现用括号解释。`;

/** 并行模式的角色输出契约（角色提示词尾部保留，合并模式会在标记处截断） */
export function parallelRoleOutputBlock(roleKey: string): string {
  return `## 输出（仅并行模式使用）
只输出合法 JSON（不要 markdown、不要工具调用/DSML/tool_used/函数调用）：
{"role":"${roleKey}","stocks":[{"code":"600519","name":"贵州茅台","stance":"看多|中性|看空","view":"本视角观点（白话，≤80字）"}],"overall":"本视角整体看法（白话）"}
规则：有持仓行时 name 用用户输入名称；单股测评时尽量解析出 code/name；严禁编造数值；本环境无法执行技能，禁止尝试调用 mx-data 等工具。`;
}

/** 删除多空跨角色义务与「暂无法确认」许可，并让约束可执行 */
export function stripCrossRoleObligations(text: string): string {
  return String(text ?? '')
    .replace(/；即使看空也要给出多头会怎么辩解。/g, '。')
    .replace(/；即使看空也要给出多头会怎么辩解/g, '')
    .replace(/；即使看多也要指出空头担忧。/g, '。')
    .replace(/；即使看多也要指出空头担忧/g, '')
    .replace(/stance 倾向看多或中性。/g, '')
    .replace(/stance 倾向看空或中性。/g, '')
    .replace(/缺少外部数据时在 view 中说明需查询项，/g, '缺少<具体数据名>数据时写「缺少<具体数据名>数据，无法判断」，')
    .replace(/无数据时明确说明并给出观察口径，/g, '无数据时写「缺少<具体数据名>数据，无法判断」，')
    .replace(/无成交量数据时明确说明并给出假设性观察，/g, '无成交量数据时写「缺少成交量数据，无法判断」，')
    .replace(/用白话写 view。/g, '用白话，先结论后依据；只给本视角结论，不替其它角色发言。');
}

/** 统一缺数据表达：删除「暂无法确认」许可，避免与防占位规则冲突 */
export function unifyMissingDataWording(text: string): string {
  return String(text ?? '')
    .replace(/缺数据可说「暂无法确认」并点明缺什么/g, '数据缺失时写「缺少<具体数据名>数据，无法判断」，禁止使用「暂无法确认」')
    .replace(/缺数据说「暂无法确认」并点明缺什么/g, '数据缺失时写「缺少<具体数据名>数据，无法判断」，禁止使用「暂无法确认」')
    .replace(/禁止输出「暂无权威XX数据」「暂无法确认」等占位文案/g, '禁止输出「暂无法确认」等占位文案')
    .replace(/禁止用「暂无权威XX数据」「暂无法确认」等占位文案代替/g, '禁止用「暂无法确认」等占位文案代替')
    .replace(/缺少权威数字时说「暂无法确认」并点明缺什么/g, '缺少<具体数据名>数据时写「缺少<具体数据名>数据，无法判断」')
    .replace(/数据缺失时明确写「缺少XX数据，无法判断」/g, '数据缺失时写「缺少<具体数据名>数据，无法判断」（禁止照抄 XX 等占位词）')
    .replace(/缺少XX数据，无法判断/g, '缺少<具体数据名>数据，无法判断（禁止照抄 XX 等占位词）');
}

/**
 * 合并模式取角色视角：
 *   - 新模板：从「## 你的视角」到【视角段结束】；
 *   - 旧模板：视角段在提示词末尾，取最后一个「## 你的视角」到结尾；
 *   - 自定义结构：去掉代码围栏后原样返回（由统一契约覆盖输出结构）。
 */
export function extractRolePerspective(prompt: string): string {
  const text = String(prompt ?? '').trim();
  if (!text) return '';
  const markerIndex = text.indexOf(MERGE_ROLE_PERSPECTIVE_END);
  const headingIndex = text.lastIndexOf('## 你的视角');
  if (markerIndex >= 0) {
    const beforeMarker = text.slice(0, markerIndex);
    const heading = beforeMarker.lastIndexOf('## 你的视角');
    return (heading >= 0 ? beforeMarker.slice(heading) : beforeMarker).trim();
  }
  if (headingIndex >= 0) {
    // 旧模板：公共说明/输出示例在前，视角段在最后
    return text.slice(headingIndex).trim();
  }
  return text.replace(/```[\s\S]*?```/g, '').trim();
}

/** 需要服务端权威回填、模型不应输出的字段 */
export const SERVER_BACKFILL_FIELDS = [
  'quantity',
  'costPrice',
  'currentPrice',
  'marketValue',
  'totalCost',
  'pnl',
  'pnlRatio',
  'stockStatus',
  'skillQueries',
] as const;

const SERVER_BACKFILL_TIP = `## 服务端权威回填字段（模型不要输出）
quantity、costPrice、currentPrice、marketValue、totalCost、pnl、pnlRatio、stockStatus、skillQueries 由服务端从持仓/行情/规则引擎权威回填；模型不要输出这些字段，也不要据此编造 summary 中的数量/市值/成本/盈亏汇总值。`;

export interface UpgradeResult {
  status: 'changed' | 'already' | 'custom';
  value: string;
  reason: string;
}

/** 升级存量角色提示词：仅处理模板原文，自定义内容跳过并说明原因 */
export function upgradeStoredRolePrompt(
  prompt: string,
  roleKey: string,
): UpgradeResult {
  const text = String(prompt ?? '');
  if (!text.trim()) return { status: 'custom', value: text, reason: '角色提示词为空' };
  if (text.includes(MERGE_ROLE_PERSPECTIVE_END)) {
    return { status: 'already', value: text, reason: '已是新版格式' };
  }
  const heading = text.indexOf('## 你的视角');
  const hasLegacyOutput = text.includes('只输出合法 JSON（不要 markdown）')
    || text.includes('只输出合法 JSON（不要 markdown、不要工具调用');
  const looksTemplate = text.includes('你是 A 股')
    && heading >= 0
    && hasLegacyOutput
    && text.includes('"stance"')
    && text.includes('"overall"');
  if (!looksTemplate) {
    return { status: 'custom', value: text, reason: '非四视角模板结构（可能已自定义）' };
  }
  const focus = text.slice(heading);
  const templateTokens = [
    '即使看空也要给出多头会怎么辩解',
    '即使看多也要指出空头担忧',
    'stance 倾向看多或中性',
    'stance 倾向看空或中性',
    '用白话写 view。',
  ];
  if (!templateTokens.some((token) => focus.includes(token))) {
    return { status: 'custom', value: text, reason: '视角段无模板原文标记（已自定义）' };
  }
  const rulePrefix = unifyMissingDataWording(text.slice(0, text.indexOf('你是 A 股')));
  const nextFocus = stripCrossRoleObligations(focus);
  const value = `${rulePrefix}${nextFocus}\n${MERGE_ROLE_PERSPECTIVE_END}\n${parallelRoleOutputBlock(roleKey)}`;
  return { status: 'changed', value, reason: '按模板原文升级角色提示词' };
}

/** 删除 JSON 示例中的服务端权威字段（独立行 + 可能的同行内联写法） */
function removeFieldLines(text: string, field: string): string {
  const linePattern = new RegExp(`^\\s*"${field}"\\s*:\\s*.*(,)?\\s*$\\n?`, 'gm');
  const inlinePattern = new RegExp(`"${field}"\\s*:\\s*(null|0|""|\\[[^\\]]*\\]|"[^"]*")\\s*,?`, 'g');
  return text.replace(linePattern, '').replace(inlinePattern, '');
}

/** 升级存量汇总 system_prompt：统一缺数据表达；技术指标型模板额外移除权威字段 */
export function upgradeStoredSystemPrompt(prompt: string): UpgradeResult {
  const text = String(prompt ?? '');
  if (!text.trim()) return { status: 'custom', value: text, reason: 'system_prompt 为空' };
  if (text.includes('服务端权威回填字段')) {
    return { status: 'already', value: text, reason: '已包含服务端回填说明' };
  }
  const isIndicatorTemplate = text.includes('【硬性】技术指标字段')
    && text.includes('## 一、输出结构（字段名不可增删改名）');
  // 非测评类模板只统一措辞，没有回填段落：以新短语判断是否已升级（保证幂等）
  if (!isIndicatorTemplate && text.includes('缺少<具体数据名>数据')) {
    return { status: 'already', value: text, reason: '已统一缺数据表达' };
  }
  const hasTemplateWording = text.includes('暂无法确认') || text.includes('缺少XX数据');
  if (!isIndicatorTemplate && !hasTemplateWording) {
    return { status: 'custom', value: text, reason: '非模板结构（可能已自定义）' };
  }
  let next = unifyMissingDataWording(text);
  if (isIndicatorTemplate) {
    for (const field of SERVER_BACKFILL_FIELDS) {
      if (field === 'totalCost') continue;
      next = removeFieldLines(next, field);
    }
    // totalCost 同时存在于 summary（汇总值，保留）与 stocks（服务端回填，移除 null 行）
    next = next.replace(/^\s*"totalCost"\s*:\s*null\s*,?\s*$\n?/gm, '');
    next = next.replace(/(^|\n)- stockStatus：[^\n]*/g, '$1');
    // 删除字段行后清理示例 JSON 的尾逗号（多行与同行内联），保持示例仍是合法结构
    next = next.replace(/,\s*\n(\s*[}\]])/g, '\n$1');
    next = next.replace(/,\s*([}\]])/g, '$1');
    next = next.replace(
      /持仓复盘优先保证数量\/成本与输入现价一致/g,
      '持仓复盘的数量/成本/市值/盈亏由服务端按持仓权威回填，AI 只需基于输入现价分析，禁止编造',
    );
    next = `${next.trimEnd()}\n\n${SERVER_BACKFILL_TIP}`;
  }
  return {
    status: 'changed',
    value: next,
    reason: isIndicatorTemplate ? '统一缺数据表达并移除服务端权威字段输出要求' : '仅统一缺数据表达',
  };
}
