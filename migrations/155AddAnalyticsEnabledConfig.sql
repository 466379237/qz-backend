-- ============================================================
-- 迁移脚本 155: 埋点总开关配置
-- 用途：在「系统设置 → 常用设置」里可视化开关前端行为采集
-- 幂等性：INSERT ... ON DUPLICATE KEY UPDATE，重复执行安全
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description)
VALUES (
  UUID(),
  'analytics_enabled',
  '1',
  '使用分析埋点',
  'system',
  '开启后采集页面访问、停留时长与关键操作，用于「使用分析」页。关闭后前端立即停止上报，后端也不再入库。'
)
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  description = VALUES(description);
