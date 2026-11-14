-- ============================================================
-- 200 修正渠道商名称与 stock_source 字典不一致：北向大师5号 → 北向大师
-- 背景：渠道商名称被录成「北向大师5号」，与 stock_source 字典标签
--       「北向大师」（NORTH_MASTER）不一致，个人复盘按渠道商名称
--       反查来源字典失败，弹出未注册告警且无法自动回填股票来源。
-- 幂等：仅在旧名存在、且同用户不存在未删的同名目标渠道商时更新，
--       重复执行影响 0 行。
-- ============================================================

UPDATE channels AS ch
SET ch.name = '北向大师',
    ch.updated_at = NOW()
WHERE ch.name = '北向大师5号'
  AND ch.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM (
      SELECT id, user_id, name
      FROM channels
      WHERE deleted_at IS NULL
    ) AS sib
    WHERE sib.user_id = ch.user_id
      AND sib.name = '北向大师'
      AND sib.id <> ch.id
  );
