-- ============================================================
-- 迁移脚本 159: 日内做T 监听名单（do_t_watch_stocks）+ 名单上限配置
-- 功能：把「准备做T」的股票提前纳入监听池；即使当日没有做T记录，也会进入
--       P1 调度器的候选集合（P0 阶段只落数据，不实际拉行情）。
-- 唯一约束：uk_dot_watch_user_stock (user_id, stock_code)
--   - 软删后重新添加同一代码时，服务层「恢复原行」（deleted_at=NULL 并刷新字段），
--     因此唯一键无需包含 deleted_at，也不会出现「软删后无法重新添加」的问题。
-- 幂等性：CREATE TABLE IF NOT EXISTS + INSERT ... ON DUPLICATE KEY UPDATE，
--         重复执行安全；配置冲突时只刷新名称/说明，不覆盖用户已改的 config_value。
-- ============================================================

CREATE TABLE IF NOT EXISTS do_t_watch_stocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL COMMENT '所属用户ID（所有查询按此隔离）',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码（6 位数字）',
  stock_name VARCHAR(32) NOT NULL COMMENT '证券名称（缺失时由后端解析）',
  note VARCHAR(128) NULL COMMENT '备注（如：等回调 / 盯突破）',
  target_price DECIMAL(10,3) NULL COMMENT '目标买入价（可选，仅展示用，P0 不触发提醒）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL COMMENT '软删除时间（重新添加时恢复该行）',
  UNIQUE KEY uk_dot_watch_user_stock (user_id, stock_code),
  KEY idx_dot_watch_user (user_id, deleted_at, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='日内做T 监听名单';

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'do_t_watch_max', '50', '做T监听名单上限', 'do_t', '单个用户做T监听名单的最大股票数（超出按业务错误拒绝）', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  description = VALUES(description),
  updated_at = NOW();
