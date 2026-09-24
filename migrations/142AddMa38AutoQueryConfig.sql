-- ============================================================
-- 142 登录后自动查询板块38评分开关（sys_configs.ma38_auto_query）
-- 背景：板块复盘迁至「投资板块」页后，登录即由后端后台小批量慢速预热，
--       避免切页才开始算导致长时间等待；受妙想批量/限频限制，全量需数分钟。
-- 分组：sector（常用设置「投资板块」分组）
-- 幂等：INSERT ... SELECT ... WHERE NOT EXISTS
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'ma38_auto_query',
  '1',
  '登录后自动查询板块评分',
  'sector',
  '开启后用户登录即由后端后台按小批量慢速查询板块38评分（受妙想批量/限频限制，全量约需数分钟）；关闭则仅在打开「投资板块」页时按需查询',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'ma38_auto_query');