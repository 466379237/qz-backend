/**
 * 一次性数据修复：清除渠道商持仓检查 review JSON 中「模型复刻示例」留下的占位文案。
 *
 * 背景：部分股票 AI 把示例字段说明（如「建议理由（白话）」）原样当值返回并已落库，
 * 导致复盘页展示「尚未分析 + 建议理由（白话）」。此脚本把命中占位特征的 aiReason 置空，
 * 并同步清理 aiAssessment 中对应占位字段，避免误导展示。
 *
 * 用法：node scripts/clean-channel-holding-placeholders.mjs [reviewId]
 *   传 reviewId 则只清理该复盘；不传则清理全部（memory-safe，逐条处理）。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const reviewId = process.argv[2] ? Number(process.argv[2]) : null;

// 与 stockEval.service.cleanPlaceholderText 保持一致的占位判定
const PLACEHOLDER_VERBATIM = [
  '建议理由（白话）',
  '建议理由（白话，先结论再原因）',
  '操作建议（白话，仅参考）',
  '综合评估（白话，先结论）',
  '一句话摘要（白话，先结论）',
  '多头观点摘要（白话）',
  '空头观点摘要（白话）',
  '行业观点摘要（白话）',
  '成交量观点摘要（白话）',
  '板块分析与是否联动说明（白话）',
  '趋势分析（白话）',
  '主力分析（白话）',
  '成交量分析（白话）',
];

function isPlaceholder(v) {
  const s = String(v ?? '').trim();
  if (!s) return false;
  if (PLACEHOLDER_VERBATIM.includes(s)) return true;
  return /^[\u4e00-\u9fa5A-Za-z（）·]+（白话[^）]*）$/.test(s) && !/[，。；：！？0-9%]/.test(s);
}

const reel = {
  reason: ['reason', 'analysis', 'advice'],
  advice: ['advice'],
  assessment: ['assessment', 'summary'],
  summary: ['assessment', 'summary'],
  long: ['long'],
  short: ['short'],
  industry: ['industry'],
  volume: ['volume'],
};

function cleanAssessmentKeys(assessment) {
  if (!assessment || typeof assessment !== 'object') return;
  for (const key of Object.keys(reel)) {
    const cur = assessment[key];
    if (typeof cur === 'string' && isPlaceholder(cur)) {
      assessment[key] = null;
    }
  }
  if (assessment.roleViews && typeof assessment.roleViews === 'object') {
    for (const rk of Object.keys(reel)) {
      const cur = assessment.roleViews[rk];
      if (typeof cur === 'string' && isPlaceholder(cur)) {
        assessment.roleViews[rk] = null;
      }
    }
  }
}

async function main() {
  const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL });
  try {
    const where = reviewId ? 'AND id = ?' : '';
    const params = reviewId ? [reviewId] : [];
    const [rows] = await conn.query(
      `SELECT id, channel_holding_check FROM review_records WHERE deleted_at IS NULL AND channel_holding_check IS NOT NULL ${where}`,
      params,
    );
    if (rows.length === 0) {
      console.log('⏭ 未找到需要处理的复盘记录。');
      return;
    }
    let fixedReviews = 0;
    let fixedItems = 0;
    for (const row of rows) {
      let raw = row.channel_holding_check;
      // mysql2 可能把 JSON 列解析为对象，也可能返回原始字符串/Buffer；统一归一为对象
      if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
        try {
          raw = JSON.parse(String(raw));
        } catch {
          continue;
        }
      }
      let check = raw;
      if (!check || typeof check !== 'object' || !Array.isArray(check.items)) continue;
      let changed = false;
      for (const item of check.items) {
        let itemChanged = false;
        if (typeof item.aiReason === 'string' && isPlaceholder(item.aiReason)) {
          item.aiReason = '';
          itemChanged = true;
        }
        if (typeof item.advice === 'string' && isPlaceholder(item.advice)) {
          item.advice = '';
          itemChanged = true;
        }
        if (item.aiAssessment) {
          const before = JSON.stringify(item.aiAssessment);
          cleanAssessmentKeys(item.aiAssessment);
          if (JSON.stringify(item.aiAssessment) !== before) itemChanged = true;
        }
        if (itemChanged) {
          changed = true;
          fixedItems++;
        }
      }
      if (changed) {
        await conn.query('UPDATE review_records SET channel_holding_check = ?, updated_at = NOW() WHERE id = ?', [
          JSON.stringify(check),
          row.id,
        ]);
        fixedReviews++;
      }
    }
    console.log(`✔ 处理完成：检查 ${rows.length} 条复盘，修复 ${fixedReviews} 条中的 ${fixedItems} 个股票项。`);
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('❌', e.message || e);
  process.exit(1);
});