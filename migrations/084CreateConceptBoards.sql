-- ============================================================
-- 084 Concept boards: concept_boards + concept_board_stocks
-- Independent concept library (not holdings); members store code/name/note only
-- ============================================================

CREATE TABLE IF NOT EXISTS concept_boards (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL COMMENT 'user id',
  name VARCHAR(64) NOT NULL COMMENT 'concept name',
  remark TEXT NULL COMMENT 'remark',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by VARCHAR(50) NULL,
  UNIQUE KEY uk_concept_boards_uuid (uuid),
  KEY idx_concept_boards_user (user_id),
  KEY idx_concept_boards_user_name (user_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='concept boards';

CREATE TABLE IF NOT EXISTS concept_board_stocks (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  concept_id BIGINT NOT NULL COMMENT 'concept board id',
  user_id BIGINT NOT NULL COMMENT 'user id',
  stock_code VARCHAR(10) NOT NULL COMMENT 'stock code',
  stock_name VARCHAR(32) NOT NULL COMMENT 'stock name',
  note TEXT NULL COMMENT 'note',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_concept_board_stocks_uuid (uuid),
  UNIQUE KEY uk_concept_stock (concept_id, stock_code),
  KEY idx_concept_board_stocks_user (user_id),
  KEY idx_concept_board_stocks_concept (concept_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='concept board stocks';
