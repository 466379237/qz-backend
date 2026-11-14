-- ============================================================
-- 199 修正渠道商名称错别字：早盘之心 → 早盘之星
-- 背景：渠道商名称被录成「早盘之心」，与 stock_source 字典标签
--       「早盘之星」（MORNING_STAR）不一致，个人复盘按渠道商名称
--       反查来源字典失败，弹出未注册告警且无法自动回填股票来源。
-- 幂等：仅在旧名存在、且同用户不存在未删的同名目标渠道商时更新，
--       重复执行影响 0 行。
-- ============================================================

UPDATE channels AS ch
SET ch.name = '早盘之星',
    ch.updated_at = NOW()
WHERE ch.name = '早盘之心'
  AND ch.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM (
      SELECT id, user_id, name
      FROM channels
      WHERE deleted_at IS NULL
    ) AS sib
    WHERE sib.user_id = ch.user_id
      AND sib.name = '早盘之星'
      AND sib.id <> ch.id
  );
