-- ============================================================
-- 迁移脚本 157: 日内做T 条件单标记操作流水
-- 功能：intraday_t_condition_logs —— 每次单条/批量标记「是否已挂条件单」都追加一条流水，
--       主表只保留最新状态供列表筛选，流水满足「操作时间与操作人可追溯」。
-- 说明：批量标记共用同一 batch_id，且必须整批事务（任一条非法则全部回滚）。
-- 幂等性：CREATE TABLE IF NOT EXISTS，重复执行安全
-- ============================================================

CREATE TABLE IF NOT EXISTS intraday_t_condition_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  user_id BIGINT NOT NULL COMMENT '所属用户ID',
  record_id BIGINT NOT NULL COMMENT '关联 intraday_t_records.id',
  from_status VARCHAR(16) NOT NULL COMMENT '变更前 NONE/PENDING/PLACED/CANCELLED',
  to_status VARCHAR(16) NOT NULL COMMENT '变更后 NONE/PENDING/PLACED/CANCELLED',
  note VARCHAR(128) NULL COMMENT '备注',
  batch_id VARCHAR(32) NULL COMMENT '批量操作批次（单条为空）',
  operated_by BIGINT NOT NULL COMMENT '操作人 user_id',
  operated_at DATETIME NOT NULL COMMENT '操作时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_dot_condition_uuid (uuid),
  KEY idx_dot_condition_log (record_id, operated_at),
  KEY idx_dot_condition_user (user_id, operated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='日内做T 条件单标记流水';
