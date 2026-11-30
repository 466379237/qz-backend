-- ============================================================
-- 迁移 240: 做T首腿增加「触发条件」字段 + 聊天确认表单扩容
--   1) intraday_t_records 增加 5 列（可空，供聊天回复时带上条件单口径）：
--      trigger_mode / trigger_monitor_price / trigger_pct / trigger_target_price / training_order_id
--   2) ai_tools.write.dot.createRecords.form_schema：补 maxRecords=10 与 4 个触发字段
--      （trainingOrderId 为技术字段，走 records 透传，不进表单）
-- 幂等：列存在性用 information_schema + PREPARE；表单 UPDATE 直接覆盖。
-- ============================================================

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'intraday_t_records' AND COLUMN_NAME = 'trigger_mode'),
  'SELECT 1',
  'ALTER TABLE intraday_t_records ADD COLUMN trigger_mode VARCHAR(16) NULL COMMENT ''触发条件：DIP_BUY/PULLBACK_SELL/RISE_SELL/GRID/TP_SL'' AFTER condition_order_status'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'intraday_t_records' AND COLUMN_NAME = 'trigger_monitor_price'),
  'SELECT 1',
  'ALTER TABLE intraday_t_records ADD COLUMN trigger_monitor_price DECIMAL(10,3) NULL COMMENT ''触发条件-监控价'' AFTER trigger_mode'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'intraday_t_records' AND COLUMN_NAME = 'trigger_pct'),
  'SELECT 1',
  'ALTER TABLE intraday_t_records ADD COLUMN trigger_pct DECIMAL(6,2) NULL COMMENT ''触发条件-幅度(%)'' AFTER trigger_monitor_price'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'intraday_t_records' AND COLUMN_NAME = 'trigger_target_price'),
  'SELECT 1',
  'ALTER TABLE intraday_t_records ADD COLUMN trigger_target_price DECIMAL(10,3) NULL COMMENT ''触发条件-目标价'' AFTER trigger_pct'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'intraday_t_records' AND COLUMN_NAME = 'training_order_id'),
  'SELECT 1',
  'ALTER TABLE intraday_t_records ADD COLUMN training_order_id BIGINT NULL COMMENT ''来源训练条件单 id'' AFTER trigger_target_price'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

UPDATE ai_tools
SET form_schema = '{"title":"做T登记","payloadShape":"records","maxRecords":10,"fields":[{"prop":"stockCode","label":"股票代码","type":"input","required":true},{"prop":"stockName","label":"股票名称","type":"input"},{"prop":"direction","label":"方向","type":"select","required":true,"options":[{"label":"正T（先买后卖）","value":"BUY_FIRST"},{"label":"反T（先卖后买）","value":"SELL_FIRST"}]},{"prop":"openPrice","label":"首腿价格","type":"number","required":true},{"prop":"openQty","label":"首腿数量","type":"number","required":true},{"prop":"availableCash","label":"可用资金（正T必填）","type":"number"},{"prop":"targetRate","label":"目标收益率","type":"number"},{"prop":"openTime","label":"首腿日期","type":"date"},{"prop":"triggerMode","label":"触发条件","type":"select","options":[{"label":"回落买入","value":"DIP_BUY"},{"label":"回撤卖出","value":"PULLBACK_SELL"},{"label":"冲高卖出","value":"RISE_SELL"},{"label":"网格","value":"GRID"},{"label":"止盈止损","value":"TP_SL"}]},{"prop":"triggerMonitorPrice","label":"监控价","type":"number"},{"prop":"triggerPct","label":"触发幅度(%)","type":"number"},{"prop":"triggerTargetPrice","label":"目标价","type":"number"}]}',
    updated_at = NOW()
WHERE tool_key = 'write.dot.createRecords';
