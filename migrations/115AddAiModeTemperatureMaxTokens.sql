-- ============================================================
-- 115 AI 模式新增 temperature / max_tokens 可配置字段
-- 涉及表：ai_modes
-- 用途：M10 温度/输出上限按模式可配，NULL 走默认值（0.1 / 6000）
-- ============================================================

ALTER TABLE ai_modes
  ADD COLUMN temperature DECIMAL(2,1) NULL COMMENT '采样温度（可空，默认 0.1）' AFTER agent_config,
  ADD COLUMN max_tokens INT NULL COMMENT '输出上限 tokens（可空，默认 6000；汇总步自动 ×2）' AFTER temperature;
