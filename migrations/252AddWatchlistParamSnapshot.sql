-- 252: 关注股参数快照 + 趋势筛选
-- 背景：
--   关注股购入检查原先对全部 WATCHING 关注股逐只调用大模型，成本高且大部分标的当天无趋势变化。
--   改造后先在交易日收盘后（15:00）刷新一次参数，再按「换手率相对自身 20 日均值放大 / 属于近期热门板块」
--   筛选出有趋势的标的，只对命中项调用大模型。
-- 说明：
--   1) 参数快照直接挂在 watchlist 行上，避免新增表与 JOIN；
--   2) 每列单独一条 ALTER，配合 migrate.ts 的 perStatement 幂等重跑；
--   3) 阈值写入 sys_configs，可在线调整，无需发版。
-- 列说明：
--   params_trade_date   参数所属交易日（行情 dataDate / 日K tradeDate）
--   last_price          收盘价（或最近成交价）
--   last_change_pct     当日涨跌幅（%）
--   last_turnover_rate  当日换手率（%）
--   turnover_ma20       近 20 个交易日均换手率（%）
--   last_sector_names   所属板块（逗号分隔）
--   last_hot_sectors    命中的热门板块（逗号分隔）
--   last_hot_sector_score 命中热门板块中的最高热度分
--   trend_flag          是否趋势命中（1=命中，进入 AI 候选）
--   trend_reasons       命中原因（分号分隔，供面板展示）
--   params_refreshed_at 参数刷新时间（按天幂等依据）

ALTER TABLE watchlist ADD COLUMN params_trade_date DATE NULL COMMENT '参数所属交易日';
ALTER TABLE watchlist ADD COLUMN last_price DECIMAL(10,3) NULL COMMENT '收盘价/最近成交价';
ALTER TABLE watchlist ADD COLUMN last_change_pct DECIMAL(8,2) NULL COMMENT '当日涨跌幅(%)';
ALTER TABLE watchlist ADD COLUMN last_turnover_rate DECIMAL(8,2) NULL COMMENT '当日换手率(%)';
ALTER TABLE watchlist ADD COLUMN turnover_ma20 DECIMAL(8,2) NULL COMMENT '近20个交易日均换手率(%)';
ALTER TABLE watchlist ADD COLUMN last_sector_names VARCHAR(512) NULL COMMENT '所属板块(逗号分隔)';
ALTER TABLE watchlist ADD COLUMN last_hot_sectors VARCHAR(255) NULL COMMENT '命中的热门板块(逗号分隔)';
ALTER TABLE watchlist ADD COLUMN last_hot_sector_score DECIMAL(8,2) NULL COMMENT '命中热门板块的最高热度分';
ALTER TABLE watchlist ADD COLUMN trend_flag TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否趋势命中(1=送AI)';
ALTER TABLE watchlist ADD COLUMN trend_reasons VARCHAR(255) NULL COMMENT '趋势命中原因(分号分隔)';
ALTER TABLE watchlist ADD COLUMN params_refreshed_at DATETIME NULL COMMENT '参数刷新时间';

-- 趋势筛选阈值（幂等 upsert，重复执行不覆盖用户后续调整以外的结构）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description)
VALUES (UUID(), 'watchlist_trend_turnover_ratio', '1.5', '关注股趋势-换手率放大倍数', 'watchlist', '当日换手率 >= 近20日均换手率 * 该倍数 视为换手异动')
ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), config_name = VALUES(config_name), config_group = VALUES(config_group), description = VALUES(description);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description)
VALUES (UUID(), 'watchlist_trend_hot_sector_top_n', '10', '关注股趋势-热门板块取前N', 'watchlist', '按板块热度分降序取前 N 个板块作为近期热门板块')
ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), config_name = VALUES(config_name), config_group = VALUES(config_group), description = VALUES(description);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description)
VALUES (UUID(), 'watchlist_trend_match_mode', 'any', '关注股趋势-组合判定模式', 'watchlist', 'any=换手异动或热门板块任一命中；all=两者同时命中')
ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), config_name = VALUES(config_name), config_group = VALUES(config_group), description = VALUES(description);
