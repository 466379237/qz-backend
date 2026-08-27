-- ============================================================
-- 111 待办计划提醒时间点配置
-- plan_remind_times：逗号分隔的 HH:mm 列表，如 "10:00,14:30"
-- 前端全局提示系统读取该配置，到点弹框提醒当日 PENDING 计划
-- 幂等：已存在（未删除）则跳过
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'plan_remind_times',
  '10:00,14:30',
  '待办计划提醒时间点',
  'plan',
  '待办计划弹框提醒时间点，逗号分隔的HH:mm列表（全局生效）',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'plan_remind_times' AND deleted_at IS NULL
);
