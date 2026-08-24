-- ============================================================
-- 107 定时计划：新增交割日类型字段
-- 用于区分 3 个内置交割日规则（INDEX_FUTURES/ETF_OPTIONS/A50）
-- 空值表示「用户自建的全量交割日提醒」规则
-- ============================================================

ALTER TABLE scheduled_plans
  ADD COLUMN delivery_type VARCHAR(32) NULL
  COMMENT '交割日类型：INDEX_FUTURES/ETF_OPTIONS/A50，空=全量交割日提醒'
  AFTER recur_value;