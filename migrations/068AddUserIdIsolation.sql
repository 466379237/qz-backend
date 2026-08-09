-- 068: 核心业务表增加 user_id，存量回填为 admin，唯一约束改为含用户维度
-- 全局共享表（data_dicts/sys_configs/stock_prices/plan_templates/signal_sources/ai_*）不改

-- ========== 1. 加可空列 ==========
ALTER TABLE stock_pool ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE trades ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE trading_rounds ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE holding_snapshots ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE stop_loss_configs ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE stock_round_records ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE cleared_holdings_history ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE stock_assessment_conditions ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE review_records ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE calendar_events ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE sms_records ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE signals ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;
ALTER TABLE stock_version_rounds ADD COLUMN user_id BIGINT NULL COMMENT '所属用户ID' AFTER id;

-- ========== 2. 存量回填为 admin ==========
UPDATE stock_pool SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE trades SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE trading_rounds SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE holding_snapshots SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE stop_loss_configs SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE stock_round_records SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE cleared_holdings_history SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE stock_assessment_conditions SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE review_records SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE calendar_events SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE sms_records SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE signals SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;
UPDATE stock_version_rounds SET user_id = (SELECT id FROM users WHERE username = 'admin' LIMIT 1) WHERE user_id IS NULL;

-- ========== 3. 改为 NOT NULL ==========
ALTER TABLE stock_pool MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE trades MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE trading_rounds MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE holding_snapshots MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE stop_loss_configs MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE stock_round_records MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE cleared_holdings_history MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE stock_assessment_conditions MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE review_records MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE calendar_events MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE sms_records MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE signals MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';
ALTER TABLE stock_version_rounds MODIFY COLUMN user_id BIGINT NOT NULL COMMENT '所属用户ID';

-- ========== 4. 索引与唯一约束 ==========
-- stock_pool：软删后可能同码再建，仅建普通索引（业务层按 user_id + stock_code + deleted_at 保证）
ALTER TABLE stock_pool ADD INDEX idx_stock_pool_user_id (user_id);
ALTER TABLE stock_pool ADD INDEX idx_stock_pool_user_code (user_id, stock_code);

ALTER TABLE trades ADD INDEX idx_trades_user_id (user_id);
ALTER TABLE trading_rounds ADD INDEX idx_trading_rounds_user_id (user_id);
ALTER TABLE trading_rounds ADD INDEX idx_trading_rounds_user_code (user_id, stock_code);

ALTER TABLE holding_snapshots ADD INDEX idx_holding_snapshots_user_id (user_id);
ALTER TABLE holding_snapshots ADD INDEX idx_holding_snapshots_user_batch (user_id, batch_id);

-- stop_loss_configs：原 uk_stock_code → (user_id, stock_code)
ALTER TABLE stop_loss_configs DROP INDEX uk_stock_code;
ALTER TABLE stop_loss_configs ADD UNIQUE KEY uk_user_stock_code (user_id, stock_code);
ALTER TABLE stop_loss_configs ADD INDEX idx_stop_loss_configs_user_id (user_id);

-- stock_assessment_conditions：原 uk_stock_condition → 含 user_id
ALTER TABLE stock_assessment_conditions DROP INDEX uk_stock_condition;
ALTER TABLE stock_assessment_conditions ADD UNIQUE KEY uk_user_stock_condition (user_id, stock_code, condition_value);
ALTER TABLE stock_assessment_conditions ADD INDEX idx_assessment_user_id (user_id);

ALTER TABLE stock_round_records ADD INDEX idx_stock_round_records_user_id (user_id);
ALTER TABLE cleared_holdings_history ADD INDEX idx_cleared_holdings_user_id (user_id);
ALTER TABLE review_records ADD INDEX idx_review_records_user_id (user_id);
ALTER TABLE calendar_events ADD INDEX idx_calendar_events_user_id (user_id);

-- sms_records：原 uk_content_hash → (user_id, content_hash)
ALTER TABLE sms_records DROP INDEX uk_content_hash;
ALTER TABLE sms_records ADD UNIQUE KEY uk_user_content_hash (user_id, content_hash);
ALTER TABLE sms_records ADD INDEX idx_sms_records_user_id (user_id);

ALTER TABLE signals ADD INDEX idx_signals_user_id (user_id);

-- stock_version_rounds：原 uk_stock_round → 含 user_id
ALTER TABLE stock_version_rounds DROP INDEX uk_stock_round;
ALTER TABLE stock_version_rounds ADD UNIQUE KEY uk_user_stock_round (user_id, stock_code, round_number);
ALTER TABLE stock_version_rounds ADD INDEX idx_stock_version_rounds_user_id (user_id);
