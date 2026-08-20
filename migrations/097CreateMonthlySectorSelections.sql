-- ============================================================
-- 097 本月投资板块：monthly_sector_selections
-- 用户按月从概念板块库（concept_boards）中多选 1~5 个作为本月投资方向
-- 一个用户一个月可选中多个概念，每条记录对应一个概念（concept_id）
-- ============================================================

CREATE TABLE IF NOT EXISTS monthly_sector_selections (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL COMMENT 'user id',
  year SMALLINT NOT NULL COMMENT 'year',
  month TINYINT NOT NULL COMMENT 'month 1-12',
  concept_id BIGINT NOT NULL COMMENT 'concept board id (concept_boards.id)',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_mss_uuid (uuid),
  UNIQUE KEY uk_mss_user_ym_concept (user_id, year, month, concept_id),
  KEY idx_mss_user_ym (user_id, year, month)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='monthly sector selections';
