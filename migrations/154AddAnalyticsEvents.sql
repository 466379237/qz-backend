-- ============================================================
-- 迁移脚本 154: 前端埋点事件表 analytics_events
-- 用途：前端行为埋点（PV / 停留时长 / 会话 / 关键动作 / 慢接口 / 报错）
-- 数据量：单用户约 300-500 条/天，保留 90 天（由 jobs/analyticsCleanupRunner 清理）
-- 幂等性：CREATE TABLE IF NOT EXISTS，重复执行安全
-- ============================================================

CREATE TABLE IF NOT EXISTS analytics_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_id VARCHAR(36) NOT NULL COMMENT '前端生成，用于幂等去重',
  user_id BIGINT NULL COMMENT '从 JWT 解出，不信前端传值，匿名上报为 NULL',
  session_id VARCHAR(36) NOT NULL COMMENT '会话ID，30分钟无操作算新会话',
  event VARCHAR(48) NOT NULL COMMENT '事件名，命名规则 模块_动作',
  page VARCHAR(128) NULL COMMENT '页面路径',
  page_title VARCHAR(64) NULL COMMENT '页面标题',
  target VARCHAR(64) NULL COMMENT '曝光或点击的目标标识',
  duration_ms INT UNSIGNED NULL COMMENT '停留时长或接口耗时，毫秒',
  props JSON NULL COMMENT '自定义属性，只放 id 与枚举，不放金额和正文',
  ua VARCHAR(255) NULL COMMENT '浏览器 UA 截断',
  screen VARCHAR(24) NULL COMMENT '屏幕尺寸，如 1920x1080',
  env VARCHAR(12) NOT NULL DEFAULT 'prod' COMMENT 'prod / dev',
  client_ts DATETIME(3) NOT NULL COMMENT '前端事件时间',
  server_ts DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '服务端接收时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_event_id (event_id),
  KEY idx_user_ts (user_id, client_ts),
  KEY idx_event_ts (event, client_ts),
  KEY idx_page_ts (page, client_ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='前端埋点事件';
