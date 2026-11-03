-- ============================================================
-- 迁移脚本 160: 做T 监听名单增加「监听时段」（1天 / 1周 / 1个月）
-- 功能：添加监听时必须选时长，到期自动失效，避免名单无限堆积。
--       到期时刻统一收敛到交易日收盘（do_t_watch_close_time，默认 15:00）。
--
-- 幂等性说明：
--   MySQL 不支持 ADD COLUMN IF NOT EXISTS，因此本文件按「先加可空列 → 回填 → 收紧 NOT NULL」拆开；
--   重复执行时 ADD COLUMN / ADD INDEX 会返回 1060（列已存在）/ 1061（索引已存在），
--   由迁移执行器（run-dot-p0-migration.ts / migrate.ts）识别并跳过，其余语句本身幂等。
--   UPDATE 只处理 monitor_start_at 仍为 NULL 的存量行，不会覆盖已有值。
-- ============================================================

ALTER TABLE do_t_watch_stocks
  ADD COLUMN monitor_duration ENUM('DAY','WEEK','MONTH') NULL COMMENT '监听档位：1天/1周/1个月',
  ADD COLUMN monitor_start_at DATETIME NULL COMMENT '监听起始时刻（添加/续期时写入=now）',
  ADD COLUMN monitor_end_at DATETIME NULL COMMENT '监听到期时刻（按档位计算，收敛到交易日收盘）',
  ADD COLUMN monitor_status ENUM('ACTIVE','EXPIRED') NOT NULL DEFAULT 'ACTIVE' COMMENT '监听状态（冗余列，调度以 monitor_end_at 为准）';

-- 存量行回填：按「创建时间 + 7 个自然日」给一个等价于 v1.4「加过就一直盯」的宽限窗口，
-- 避免升级瞬间已有名单集体过期。注意此处 NOW() 仅用于一次性回填；运行期到期判定一律用应用层时间。
UPDATE do_t_watch_stocks
SET monitor_duration = 'WEEK',
    monitor_start_at = created_at,
    monitor_end_at = DATE_ADD(created_at, INTERVAL 7 DAY),
    monitor_status = IF(DATE_ADD(created_at, INTERVAL 7 DAY) > NOW(), 'ACTIVE', 'EXPIRED')
WHERE monitor_start_at IS NULL
  AND monitor_end_at IS NULL;

-- 回填完成后收紧为 NOT NULL（新行由服务层显式写入，默认档位 DAY）
ALTER TABLE do_t_watch_stocks
  MODIFY COLUMN monitor_duration ENUM('DAY','WEEK','MONTH') NOT NULL DEFAULT 'DAY' COMMENT '监听档位：1天/1周/1个月',
  MODIFY COLUMN monitor_start_at DATETIME NOT NULL COMMENT '监听起始时刻（添加/续期时写入=now）',
  MODIFY COLUMN monitor_end_at DATETIME NOT NULL COMMENT '监听到期时刻（按档位计算，收敛到交易日收盘）';

-- 「取有效名单」索引：user + 状态 + 到期，支撑 P1 调度与列表的 ACTIVE 过滤
ALTER TABLE do_t_watch_stocks
  ADD INDEX idx_dot_watch_active (user_id, monitor_status, monitor_end_at);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'do_t_watch_close_time', '15:00', '做T监听到期时刻', 'do_t', '监听名单 1天/1周/1个月 到期的统一收敛时刻（交易日收盘）', 1, NOW(), NOW()),
  (UUID(), 'do_t_watch_week_trading_days', '5', '做T监听1周交易日数', 'do_t', '「1周」档按交易日计算的天数（默认 5 个交易日）', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  description = VALUES(description),
  updated_at = NOW();
