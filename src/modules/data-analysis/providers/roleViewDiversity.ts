/**
 * 角色观点差异度检测（与 AI provider 解耦的纯函数）
 *
 * 为什么单独成文件：等价性对照脚本需要在无数据库/无 LLM 的 dry-run 阶段复用同一套
 * 差异度算法，若从 aiMode.provider 导入会把数据库/配置启动链一起拉起（缺少环境变量时直接退出）。
 * 这里只保留纯计算，provider 与脚本共用，避免两处口径漂移。
 */

/** 角色观点字符 3-gram 两两 Jaccard 上限（超过即判同质化） */
export const ROLE_VIEW_DIVERSITY_MAX = 0.8;

/** 字符 3-gram 集合（去空白，中文按字符切分） */
function charTrigrams(text: string): Set<string> {
  const s = String(text ?? '').replace(/\s+/g, '');
  const out = new Set<string>();
  for (let i = 0; i + 2 < s.length; i++) out.add(s.slice(i, i + 3));
  return out;
}

/**
 * 角色观点差异度：任意两条观点的字符 3-gram Jaccard 取最大值。
 * 用于识别「多个角色互相复述」的同质化输出（越低越分散）。
 */
export function computeRoleViewDiversity(views: Record<string, string>): number {
  const texts = Object.values(views || {}).map((v) => String(v ?? '').trim()).filter(Boolean);
  let max = 0;
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = charTrigrams(texts[i]);
      const b = charTrigrams(texts[j]);
      if (!a.size || !b.size) continue;
      let inter = 0;
      for (const g of a) if (b.has(g)) inter += 1;
      const union = a.size + b.size - inter;
      const jaccard = union > 0 ? inter / union : 0;
      if (jaccard > max) max = jaccard;
    }
  }
  return max;
}
