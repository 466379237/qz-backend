-- ============================================================
-- 迁移脚本 015: holding_snapshots 表新增评估字段
-- 功能：新增 AI 评估和个人评估相关字段
-- ============================================================

ALTER TABLE holding_snapshots
  ADD COLUMN ai_score      DECIMAL(3,1) DEFAULT NULL COMMENT 'AI评估评分(1-10)',
  ADD COLUMN ai_suggestion VARCHAR(32)  DEFAULT NULL COMMENT 'AI评估建议',
  ADD COLUMN ai_reason     TEXT         DEFAULT NULL COMMENT 'AI评估理由',
  ADD COLUMN personal_score      DECIMAL(3,1) DEFAULT NULL COMMENT '个人评估评分(1-10)',
  ADD COLUMN personal_suggestion VARCHAR(32)  DEFAULT NULL COMMENT '个人评估建议',
  ADD COLUMN personal_reason     TEXT         DEFAULT NULL COMMENT '个人评估理由',
  ADD COLUMN weighted_score      DECIMAL(3,1) DEFAULT NULL COMMENT '加权平均分',
  ADD COLUMN assessed_status     VARCHAR(16)  DEFAULT NULL COMMENT '评估得出的持股状态';
