-- ============================================================
-- 迁移：所有表新增 uuid 字段 (VARCHAR(36) NOT NULL UNIQUE)
-- 用于业务标识，内部 JOIN 继续用自增 PK
-- 执行：docker exec -i stock-sms-mysql mysql -uroot -p123456 stock_sms < 040AddUuidToAllTables.sql
-- ============================================================

-- 1. sms_records
ALTER TABLE sms_records ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE sms_records SET uuid = UUID();
ALTER TABLE sms_records MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_sms_records_uuid ON sms_records(uuid);

-- 2. stock_pool
ALTER TABLE stock_pool ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE stock_pool SET uuid = UUID();
ALTER TABLE stock_pool MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_stock_pool_uuid ON stock_pool(uuid);

-- 3. calendar_events
ALTER TABLE calendar_events ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE calendar_events SET uuid = UUID();
ALTER TABLE calendar_events MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_calendar_events_uuid ON calendar_events(uuid);

-- 4. trades
ALTER TABLE trades ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE trades SET uuid = UUID();
ALTER TABLE trades MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_trades_uuid ON trades(uuid);

-- 5. trading_rounds
ALTER TABLE trading_rounds ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE trading_rounds SET uuid = UUID();
ALTER TABLE trading_rounds MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_trading_rounds_uuid ON trading_rounds(uuid);

-- 6. stop_loss_configs
ALTER TABLE stop_loss_configs ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE stop_loss_configs SET uuid = UUID();
ALTER TABLE stop_loss_configs MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_stop_loss_configs_uuid ON stop_loss_configs(uuid);

-- 7. stock_round_records
ALTER TABLE stock_round_records ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE stock_round_records SET uuid = UUID();
ALTER TABLE stock_round_records MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_stock_round_records_uuid ON stock_round_records(uuid);

-- 8. signals
ALTER TABLE signals ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE signals SET uuid = UUID();
ALTER TABLE signals MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_signals_uuid ON signals(uuid);

-- 9. signal_sources
ALTER TABLE signal_sources ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE signal_sources SET uuid = UUID();
ALTER TABLE signal_sources MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_signal_sources_uuid ON signal_sources(uuid);

-- 10. users
ALTER TABLE users ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE users SET uuid = UUID();
ALTER TABLE users MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_users_uuid ON users(uuid);

-- 11. weekly_plans
ALTER TABLE weekly_plans ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE weekly_plans SET uuid = UUID();
ALTER TABLE weekly_plans MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_weekly_plans_uuid ON weekly_plans(uuid);

-- 12. watchlist
ALTER TABLE watchlist ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE watchlist SET uuid = UUID();
ALTER TABLE watchlist MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_watchlist_uuid ON watchlist(uuid);

-- 13. stock_prices
ALTER TABLE stock_prices ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE stock_prices SET uuid = UUID();
ALTER TABLE stock_prices MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_stock_prices_uuid ON stock_prices(uuid);

-- 14. holding_snapshots
ALTER TABLE holding_snapshots ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE holding_snapshots SET uuid = UUID();
ALTER TABLE holding_snapshots MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_holding_snapshots_uuid ON holding_snapshots(uuid);

-- 15. stock_assessment_conditions
ALTER TABLE stock_assessment_conditions ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE stock_assessment_conditions SET uuid = UUID();
ALTER TABLE stock_assessment_conditions MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_stock_assessment_conditions_uuid ON stock_assessment_conditions(uuid);

-- 16. sys_configs
ALTER TABLE sys_configs ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE sys_configs SET uuid = UUID();
ALTER TABLE sys_configs MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_sys_configs_uuid ON sys_configs(uuid);

-- 17. data_dicts
ALTER TABLE data_dicts ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE data_dicts SET uuid = UUID();
ALTER TABLE data_dicts MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_data_dicts_uuid ON data_dicts(uuid);

-- 18. review_records
ALTER TABLE review_records ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE review_records SET uuid = UUID();
ALTER TABLE review_records MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_review_records_uuid ON review_records(uuid);

-- 19. review_holdings
ALTER TABLE review_holdings ADD COLUMN uuid VARCHAR(36) FIRST;
UPDATE review_holdings SET uuid = UUID();
ALTER TABLE review_holdings MODIFY COLUMN uuid VARCHAR(36) NOT NULL;
CREATE UNIQUE INDEX idx_review_holdings_uuid ON review_holdings(uuid);
