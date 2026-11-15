-- ============================================================
-- 迁移脚本 208: 备忘录重定义为「影响交易的事件」
-- 说明：
--   1) memos 增加事件生效日期区间、影响方向、影响说明；
--   2) 新增 memo_targets 支持一条备忘关联多只股票 / 多个板块；
--   3) 历史单标的（stock_code / sector_name）回填到 memo_targets，重复执行按唯一键幂等；
--   4) ADD COLUMN / CREATE TABLE 的 1060/1061 由 migrate.ts 统一跳过。
-- ============================================================

ALTER TABLE memos
  ADD COLUMN event_start_date DATE NULL COMMENT '事件/影响生效开始日',
  ADD COLUMN event_end_date DATE NULL COMMENT '事件/影响生效结束日（空=长期有效）',
  ADD COLUMN impact_direction VARCHAR(16) NOT NULL DEFAULT '' COMMENT '影响方向：POSITIVE利好/NEGATIVE利空/NEUTRAL中性',
  ADD COLUMN impact_note VARCHAR(255) NOT NULL DEFAULT '' COMMENT '影响说明（一句话）';

CREATE TABLE IF NOT EXISTS memo_targets (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  memo_id BIGINT NOT NULL COMMENT '关联 memos.id',
  user_id BIGINT NOT NULL,
  target_type VARCHAR(16) NOT NULL DEFAULT 'STOCK' COMMENT 'STOCK股票/SECTOR板块',
  target_code VARCHAR(64) NOT NULL DEFAULT '' COMMENT '股票6位代码或板块名称',
  target_name VARCHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_memo_target (memo_id, target_type, target_code),
  KEY idx_memo_targets_user (user_id),
  KEY idx_memo_targets_memo (memo_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='备忘录影响标的（多选）';

-- 历史单股票标的回填
INSERT INTO memo_targets (uuid, memo_id, user_id, target_type, target_code, target_name, created_at)
SELECT UUID(), id, user_id, 'STOCK', stock_code, stock_name, NOW()
FROM memos WHERE deleted_at IS NULL AND stock_code <> ''
ON DUPLICATE KEY UPDATE target_name = VALUES(target_name);

-- 历史单板块标的回填
INSERT INTO memo_targets (uuid, memo_id, user_id, target_type, target_code, target_name, created_at)
SELECT UUID(), id, user_id, 'SECTOR', sector_name, sector_name, NOW()
FROM memos WHERE deleted_at IS NULL AND sector_name <> ''
ON DUPLICATE KEY UPDATE target_name = VALUES(target_name);
