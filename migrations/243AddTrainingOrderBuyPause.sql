-- ============================================================
-- 迁移 243: 股感训练网格条件单买入暂停（可用资金不足）
--   1) training_order 增加买入暂停四列：状态、暂停时间、暂停原因、恢复时间
--   2) 暂停是 working 下的子状态，不新增 status 枚举；卖出逻辑不受影响
-- 幂等：列存在性用 information_schema + PREPARE。
-- ============================================================

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'training_order' AND COLUMN_NAME = 'buy_paused'),
  'SELECT 1',
  'ALTER TABLE training_order
     ADD COLUMN buy_paused TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''网格买入是否因可用资金不足暂停'',
     ADD COLUMN buy_paused_at DATETIME NULL COMMENT ''最近一次暂停买入的交易日'',
     ADD COLUMN buy_paused_reason VARCHAR(255) NULL COMMENT ''暂停买入原因'',
     ADD COLUMN buy_resumed_at DATETIME NULL COMMENT ''最近一次手动恢复买入时间'''
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
