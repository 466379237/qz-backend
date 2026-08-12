-- ============================================================
-- 086 concept_boards 增加东财板块码 board_code（如 BK1408）
-- ============================================================

ALTER TABLE concept_boards
  ADD COLUMN board_code VARCHAR(16) NULL COMMENT 'eastmoney board code e.g. BK1408' AFTER name;

ALTER TABLE concept_boards
  ADD KEY idx_concept_boards_user_board (user_id, board_code);
