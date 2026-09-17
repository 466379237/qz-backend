-- 140 备忘录表 memos
-- 个人复盘「添加计划」中的「备忘」类型：无固定日期的留存记录，与 weekly_plans（计划）分离。

CREATE TABLE IF NOT EXISTS memos (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  user_id BIGINT NOT NULL,
  stock_code VARCHAR(10) NOT NULL DEFAULT '',
  stock_name VARCHAR(32) NOT NULL DEFAULT '',
  title VARCHAR(128) NOT NULL DEFAULT '',
  content TEXT NULL,
  priority INT NOT NULL DEFAULT 2,
  is_done TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by VARCHAR(50) NULL,
  INDEX idx_memos_user (user_id),
  INDEX idx_memos_user_done (user_id, is_done)
);