-- 202：交易前复习（内容表 / 已读回执 / 内容版本） + 总开关
--
-- 【维护提醒】交易日判定复用 src/utils/tradingDays.ts，其节假日数据目前只覆盖 2025-2027：
--   2027 年为按放假规律推算值，官方通知发布后须校正；
--   2028 年起必须补数据，否则节假日会被误判为交易日（遮罩与 11:30 退出都会误触发）。

CREATE TABLE IF NOT EXISTS pre_trade_review_items (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  category ENUM('LESSON','RULE') NOT NULL DEFAULT 'RULE' COMMENT 'LESSON=惨案教训，RULE=交易规则',
  title VARCHAR(128) NOT NULL,
  content TEXT NOT NULL COMMENT '纯文本，保留换行',
  sort_order INT NOT NULL DEFAULT 0,
  scope ENUM('ALL','USER') NOT NULL DEFAULT 'ALL' COMMENT '适用范围，预留按账号',
  user_id BIGINT NULL COMMENT 'scope=USER 时生效，预留',
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_by BIGINT NULL,
  updated_by BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by BIGINT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ptr_items_uuid (uuid),
  KEY idx_ptr_items_list (enabled, category, sort_order, deleted_at),
  KEY idx_ptr_items_scope (scope, user_id, enabled, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='交易前复习内容';

CREATE TABLE IF NOT EXISTS pre_trade_review_reads (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  user_id BIGINT NOT NULL,
  trade_date DATE NOT NULL,
  session ENUM('AM','PM') NOT NULL,
  content_version INT UNSIGNED NOT NULL,
  read_at DATETIME NOT NULL COMMENT '由服务端按北京时间显式写入',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ptr_reads_user_date_session_ver (user_id, trade_date, session, content_version),
  KEY idx_ptr_reads_trade_date (trade_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='交易前复习已读回执（事实记录，不做软删除）';

CREATE TABLE IF NOT EXISTS pre_trade_review_meta (
  id TINYINT UNSIGNED NOT NULL,
  content_version INT UNSIGNED NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='交易前复习内容版本（单行）';

-- 单行版本记录；重复执行不重置版本号
INSERT INTO pre_trade_review_meta (id, content_version)
VALUES (1, 1)
ON DUPLICATE KEY UPDATE id = id;

-- 总开关放在「常用设置」的 system 分组，CommonSetting.vue 会自动展示
INSERT INTO sys_configs
  (uuid, config_key, config_name, config_value, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'pre_trade_review_enabled', '交易前复习总开关', 'true', 'system',
       '关闭后不显示交易前复习遮罩，也不执行 11:30 自动退出', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'pre_trade_review_enabled'
);
