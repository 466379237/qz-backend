-- ============================================================
-- 083 定时计划表 + weekly_plans.scheduled_plan_id
-- 周期性规则到期后写入 weekly_plans（意图待办，非成交）
-- ============================================================

CREATE TABLE IF NOT EXISTS scheduled_plans (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  user_id BIGINT NOT NULL COMMENT '所属用户',
  name VARCHAR(64) NOT NULL COMMENT '规则名称',
  enabled TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否启用',
  recur_type VARCHAR(16) NOT NULL COMMENT 'WEEKLY / MONTHLY / DELIVERY',
  recur_value VARCHAR(64) NOT NULL DEFAULT '' COMMENT 'WEEKLY:1,3,5 周一=1…周日=7; MONTHLY:日号; DELIVERY:空',
  action ENUM('BUY', 'SELL', 'WATCH') NOT NULL DEFAULT 'WATCH' COMMENT '生成周计划的操作意图',
  stock_code VARCHAR(10) NOT NULL DEFAULT '' COMMENT '股票代码（可空串）',
  stock_name VARCHAR(32) NOT NULL DEFAULT '' COMMENT '股票名称',
  content TEXT NULL COMMENT '计划内容',
  priority INT NOT NULL DEFAULT 2 COMMENT '1高 2中 3低',
  color VARCHAR(10) NOT NULL DEFAULT '#409eff' COMMENT '颜色',
  note TEXT NULL COMMENT '备注',
  last_run_date DATE NULL COMMENT '上次成功生成日期 YYYY-MM-DD',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by VARCHAR(50) NULL,
  INDEX idx_scheduled_plans_user (user_id),
  INDEX idx_scheduled_plans_enabled (enabled, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='定时计划规则';

-- weekly_plans 溯源字段（幂等：列已存在则跳过需人工处理，此处按新增列执行）
ALTER TABLE weekly_plans
  ADD COLUMN scheduled_plan_id BIGINT NULL COMMENT '来源定时规则 ID' AFTER source;
