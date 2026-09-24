-- ============================================================
-- 迁移脚本 141: 取消「月」概念，monthly_sector_selections 改为用户级单一选择
-- 背景：投资板块页去掉月份选择器，选择不再按月隔离（一份全局选择）
-- 步骤：1) 旧数据按月冗余，先去重保留「同用户同概念」最新一条，避免加唯一键冲突
--       2) 一次性删列（year/month）与旧索引，新增用户级唯一键与用户索引
-- ============================================================

DELETE m1 FROM monthly_sector_selections m1
JOIN monthly_sector_selections m2
  ON m1.user_id = m2.user_id
 AND m1.concept_id = m2.concept_id
 AND (m2.created_at > m1.created_at OR (m2.created_at = m1.created_at AND m2.id > m1.id));

ALTER TABLE monthly_sector_selections
  DROP INDEX uk_mss_user_ym_concept,
  DROP INDEX idx_mss_user_ym,
  DROP COLUMN year,
  DROP COLUMN month,
  ADD UNIQUE KEY uk_mss_user_concept (user_id, concept_id),
  ADD KEY idx_mss_user (user_id);