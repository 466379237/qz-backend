/**
 * 多角色提示词兼容层（P0 提示词收敛）
 *
 * 背景：多角色模式的角色提示词是写给「单一视角 Agent」的完整任务，
 * 里面既有 role/stance/overall 的 JSON 输出要求，又有「即使看空也要给多头辩解」
 * 这类跨角色义务，还有「暂无法确认 / 暂无权威XX数据 / 缺少XX数据」多套缺数据口径。
 *   1) 合并调用（single_pass/two_pass）把四个角色塞进一次请求时，两套输出结构会互相打架，
 *      必须只拼「角色视角」；
 *   2) 跨角色义务会让四个视角互相替对方辩解，观点同质化，汇总价值被稀释；
 *   3) 多套缺数据口径会同时触发占位检测与重做。
 * 本文件把这三类收敛收敛成纯函数，运行时（aiMode.provider）与存量提示词补丁脚本
 * （scripts/patch-multi-agent-prompt-p0.ts）共用同一份实现，避免两处口径漂移。
 */

/** 已收敛标记：补丁脚本据此幂等跳过 */
export const P0_PROMPT_MARKER = '【P0-提示词收敛】';

/** 统一的缺数据表达（结构化字段仍要求输出 null） */
export const MISSING_DATA_WORDING = '缺少<具体数据名>数据，无法判断';

/** 服务端可权威回填、不再要求模型输出的股票测评字段 */
export const SERVER_BACKFILL_KEYS = [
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

/** 模板原文特征：命中其一才认为「还能被本补丁升级」，否则视为已被自定义 */
export function hasP0TemplateSignature(prompt: string): boolean {
  const text = String(prompt || '');
  return /暂无法确认|暂无权威XX数据|暂无权威数据|即使看空也要|即使看多也要|缺少XX数据|"skillQueries"|"stockStatus"|"quantity"\s*:/.test(text);
}

/** 从指定起点做括号计数，返回配对结束下标（找不到返回 -1） */
function findJsonEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 删除「包含指定字段名」的 JSON 对象（角色输出契约），保留其余正文 */
function removeJsonObjectsContaining(text: string, needles: string[]): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '{') {
      const probe = text.slice(i, i + 800);
      if (needles.some((needle) => probe.includes(needle))) {
        const end = findJsonEnd(text, i);
        if (end > 0) {
          i = end + 1;
          continue;
        }
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/**
 * 剥离角色提示词里的输出契约（role/stance/overall 的 JSON 示例与「结构：」要求）。
 * 合并调用由统一契约定义输出结构；并行模式不调用本函数，行为保持不变。
 */
export function stripRoleOutputContract(prompt: string): string {
  let text = String(prompt || '');
  if (!text.trim()) return '';
  // 1) 含角色契约字段的 fenced 代码块整块删除
  text = text.replace(/```[a-zA-Z]*\n[\s\S]*?```/g, (block) =>
    /"(?:role|stance|overall)"\s*:/.test(block) ? '' : block,
  );
  // 2) 「## 输出」标题与「只输出合法 JSON…结构：」这类引导句
  text = text.replace(/^##\s*输出[^\n]*\n/gm, '');
  text = text.replace(/^[^\n]*只输出(?:一个完整)?合法\s*JSON[^\n]*\n/gm, '');
  // 3) 其余散落的角色契约 JSON 对象
  text = removeJsonObjectsContaining(text, ['"role"', '"stance"', '"overall"']);
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 删除跨角色义务（“即使看空也要给多头辩解 / 即使看多也要指出空头担忧”）。
 * 每个角色只给本视角结论，是观点差异度的前提。
 */
export function removeCrossRoleObligations(prompt: string): string {
  return String(prompt || '')
    .replace(/[；;]?\s*即使看空也要[^。；\n]*[。；]?/g, '')
    .replace(/[；;]?\s*即使看多也要[^。；\n]*[。；]?/g, '')
    .replace(/[；;]?\s*stance\s*倾向[^。；\n]*[。；]?/g, '')
    .replace(/[ \t]+\n/g, '\n');
}

/**
 * 缺数据表达统一为「缺少<具体数据名>数据，无法判断」。
 * 只替换模板原文里的口径许可，不动「结构化字段输出 null」这条硬约束。
 */
export function unifyMissingDataWording(prompt: string): string {
  const text = String(prompt || '');
  if (!text.trim()) return '';
  return text
    // 具体句式优先（避免通用规则把整句改坏）
    .replace(/缺数据可说「暂无法确认」并点明缺什么/g, `数据缺失时写「${MISSING_DATA_WORDING}」`)
    .replace(/缺数据说「暂无法确认」并点明缺什么/g, `数据缺失时写「${MISSING_DATA_WORDING}」`)
    .replace(/缺少权威数字时说「暂无法确认」并点明缺什么/g, `缺少权威数字时写「${MISSING_DATA_WORDING}」`)
    .replace(/缺少权威数字时说「暂无法确认」并点明缺什么/g, `缺少权威数字时写「${MISSING_DATA_WORDING}」`)
    .replace(/不得用「暂无权威数据」冒充/g, '不得用占位说明文字冒充')
    .replace(/禁止用「暂无权威XX数据」「暂无法确认」等占位文案代替/g, '缺数据必须输出 null，禁止用占位说明文字代替')
    .replace(/禁止输出「暂无权威XX数据」「暂无法确认」等占位文案/g, '缺数据必须输出 null，禁止输出占位说明文字')
    .replace(/缺少\s*XX\s*数据，无法判断/g, MISSING_DATA_WORDING)
    // 兜底：残留的单句口径
    .replace(/「暂无法确认」/g, `「${MISSING_DATA_WORDING}」`)
    .replace(/「暂无权威XX数据」/g, `「${MISSING_DATA_WORDING}」`)
    .replace(/「暂无权威数据」/g, `「${MISSING_DATA_WORDING}」`);
}

/**
 * 合并调用用的角色提示词：只保留「本视角要求」，并收敛跨角色义务与缺数据口径。
 */
export function normalizeRolePromptForMerge(prompt: string): string {
  let text = stripRoleOutputContract(prompt);
  text = removeCrossRoleObligations(text);
  text = unifyMissingDataWording(text);
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 从股票/ETF/可转债测评提示词的示例结构中移除服务端可权威回填的字段。
 * 只删示例里的字段行与 stockStatus 枚举行，不动其余规则；返回被删字段供补丁脚本打印。
 */
export function sanitizeStockEvalPromptForServerBackfill(prompt: string): {
  prompt: string;
  removed: string[];
} {
  let text = String(prompt || '');
  const removed: string[] = [];
  if (!text.trim()) return { prompt: text, removed };
  for (const key of SERVER_BACKFILL_KEYS) {
    const lineRe = new RegExp(`^\\s*"${key}"\\s*:[^\\n]*\\n`, 'gm');
    if (lineRe.test(text)) {
      text = text.replace(lineRe, '');
      removed.push(key);
    }
  }
  if (removed.includes('stockStatus')) {
    text = text.replace(/^-\s*stockStatus[^\n]*\n/gm, '');
  }
  return { prompt: text, removed };
}

/**
 * 存量 system_prompt 的 P0 收敛：跨角色义务 + 缺数据口径 + 服务端回填字段。
 * 幂等：已含 P0 标记直接返回 unchanged。未命中模板特征（疑似自定义）也跳过并说明原因。
 */
export function applyP0ToSystemPrompt(prompt: string): {
  prompt: string;
  changed: boolean;
  reasons: string[];
} {
  const text = String(prompt || '');
  if (!text.trim()) return { prompt: text, changed: false, reasons: ['空提示词'] };
  if (text.includes(P0_PROMPT_MARKER)) {
    return { prompt: text, changed: false, reasons: ['已含 P0 标记（幂等跳过）'] };
  }
  if (!hasP0TemplateSignature(text)) {
    return { prompt: text, changed: false, reasons: ['未命中模板原文特征（疑似自定义），跳过'] };
  }
  const reasons: string[] = [];
  let next = removeCrossRoleObligations(text);
  next = unifyMissingDataWording(next);
  const backfill = sanitizeStockEvalPromptForServerBackfill(next);
  next = backfill.prompt;
  if (backfill.removed.length) reasons.push(`移除服务端回填字段：${backfill.removed.join('/')}`);
  if (next === text) {
    return { prompt: text, changed: false, reasons: ['模板特征命中但无可收敛内容，跳过'] };
  }
  return { prompt: `${P0_PROMPT_MARKER}\n${next}`, changed: true, reasons };
}

/**
 * 存量角色提示词的 P0 收敛：只做跨角色义务与缺数据口径，
 * 不剥离输出契约（并行模式仍按角色自己的 role/stance/overall 结构输出）。
 */
export function applyP0ToRolePrompt(prompt: string): {
  prompt: string;
  changed: boolean;
  reasons: string[];
} {
  const text = String(prompt || '');
  if (!text.trim()) return { prompt: text, changed: false, reasons: ['空提示词'] };
  if (text.includes(P0_PROMPT_MARKER)) {
    return { prompt: text, changed: false, reasons: ['已含 P0 标记（幂等跳过）'] };
  }
  if (!hasP0TemplateSignature(text)) {
    return { prompt: text, changed: false, reasons: ['未命中模板原文特征（疑似自定义），跳过'] };
  }
  let next = removeCrossRoleObligations(text);
  next = unifyMissingDataWording(next);
  if (next === text) return { prompt: text, changed: false, reasons: ['无可收敛内容，跳过'] };
  return { prompt: `${P0_PROMPT_MARKER}\n${next}`, changed: true, reasons: [] };
}
