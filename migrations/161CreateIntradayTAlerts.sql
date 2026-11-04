-- ============================================================
-- 迁移脚本 161: 做T 优先提醒账本 intraday_t_alerts + 提醒/调度配置
-- 功能：P1 doTMonitorRunner 交易时段 15s 轮询未完成做T（P0）与监听名单（P1），
--       命中 ENTER_ZONE / BELOW_SUGGEST / ABOVE_SUGGEST / LATE_DECISION /
--       KEY_PRICE_BREAK（监听名单目标买入价）等条件后写提醒账本；
--       去重键唯一索引 + 冷却/上限/静音全部落库，多端一致。
--
-- 幂等性说明：
--   CREATE TABLE / INSERT ... ON DUPLICATE KEY UPDATE 均可安全重复执行；
--   若表已存在，CREATE TABLE IF NOT EXISTS 跳过，不会报错。
-- ============================================================

CREATE TABLE IF NOT EXISTS intraday_t_alerts (
  id            BIGINT       NOT NULL AUTO_INCREMENT COMMENT '主键',
  uuid          VARCHAR(36)  NOT NULL COMMENT '对外暴露的 UUID（防枚举）',
  user_id       BIGINT       NOT NULL COMMENT '用户ID（所有查询带 user_id）',
  record_id     BIGINT       NULL COMMENT '关联做T记录（监听名单等无记录的条件提醒可空）',
  watch_id      BIGINT       NULL COMMENT '关联监听名单ID（KEY_PRICE_BREAK 时写入，便于静音/统计）',
  stock_code    VARCHAR(10)  NOT NULL COMMENT '证券代码',
  direction     VARCHAR(16)  NULL COMMENT '方向快照：BUY_FIRST 正T / SELL_FIRST 反T（监听名单提醒为空）',
  `condition`   VARCHAR(32)  NOT NULL COMMENT '触发条件：ENTER_ZONE/BELOW_SUGGEST/ABOVE_SUGGEST/LATE_DECISION/SUITABILITY_FLIP/KEY_PRICE_BREAK',
  `level`       VARCHAR(16)  NOT NULL COMMENT '级别：danger/warning/info',
  price         DECIMAL(10,3) NULL COMMENT '触发时价格（LATE_DECISION 可空）',
  target_price  DECIMAL(10,3) NULL COMMENT '触发对应阈值（建议区边界/目标买入价等）',
  message       VARCHAR(255) NOT NULL COMMENT '已渲染的中文提示（前端直接展示）',
  dedupe_key    VARCHAR(96)  NOT NULL COMMENT '去重键：stockCode|recordId/watchId|condition|priceBucket|timeBucket',
  alert_count   INT          NOT NULL DEFAULT 1 COMMENT '同条件当日累计次数（达到上限即静默）',
  triggered_at  DATETIME     NOT NULL COMMENT '触发时间',
  delivered_at  DATETIME     NULL COMMENT '首次下发时间（NULL=待下发，宿主弹窗消费；同 tick 非最高级/静音行写触发时刻表示不弹窗）',
  read_at       DATETIME     NULL COMMENT '用户已读时间',
  muted_until   DATETIME     NULL COMMENT '用户对该股该条件的静音截止',
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_dot_alert_uuid (uuid),
  UNIQUE KEY uk_dot_alert_dedupe (user_id, dedupe_key),
  KEY idx_dot_alert_user (user_id, delivered_at),
  KEY idx_dot_alert_record (record_id, `condition`, triggered_at),
  KEY idx_dot_alert_stock (user_id, stock_code, `condition`, triggered_at),
  KEY idx_dot_alert_triggered (user_id, triggered_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='做T优先提醒与去重账本';

-- 提醒与调度配置（group=do_t），默认值与 constants/doTParams.ts 保持同一事实源
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'do_t_late_time', '14:45', '做T尾盘决策提示时点', 'do_t', '尾盘决策提醒时点（HH:mm），两方向共用；此时仍 OPEN/PARTIAL 触发 LATE_DECISION', 1, NOW(), NOW()),
  (UUID(), 'do_t_alert_interval_sec', '15', '做T行情检查间隔(秒)', 'do_t', '未完成做T股票的行情检查间隔（秒），尾盘 14:45 后自动提速到 10s', 1, NOW(), NOW()),
  (UUID(), 'do_t_alert_cooldown_min', '10', '做T同条件提醒冷却(分钟)', 'do_t', '同股同条件提醒冷却时间（分钟），冷却期内不重复弹窗（去重键 10 分钟时间桶同源）', 1, NOW(), NOW()),
  (UUID(), 'do_t_alert_max_per_condition', '3', '做T同条件每日提醒上限', 'do_t', '同股同条件每个交易日最多提醒次数，达到上限当日静默', 1, NOW(), NOW()),
  (UUID(), 'do_t_alert_mute_min', '30', '做T提醒默认静音时长(分钟)', 'do_t', '用户点击「暂时静音」时的默认静音时长（分钟），期间只入库不下发', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  description = VALUES(description),
  updated_at = NOW();
