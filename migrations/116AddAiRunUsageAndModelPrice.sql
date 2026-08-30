-- ============================================================
-- 116 AI 运行记录 token 用量 + 模型单价
-- 涉及表：ai_mode_runs, ai_models
-- 用途：H4 每次调用记录 prompt/completion tokens 和估算成本，
--       模型配置录入单价（元/百万tokens），支持用量统计与性价比对比
-- ============================================================

ALTER TABLE ai_mode_runs
  ADD COLUMN prompt_tokens INT NULL COMMENT '输入 tokens（多Agent为各步合计）' AFTER duration_ms,
  ADD COLUMN completion_tokens INT NULL COMMENT '输出 tokens（多Agent为各步合计）' AFTER prompt_tokens,
  ADD COLUMN cost_yuan DECIMAL(10,6) NULL COMMENT '估算成本（元），模型未配单价时为 NULL' AFTER completion_tokens;

ALTER TABLE ai_models
  ADD COLUMN price_input DECIMAL(10,4) NULL COMMENT '输入单价（元/百万tokens），空=不计成本' AFTER timeout,
  ADD COLUMN price_output DECIMAL(10,4) NULL COMMENT '输出单价（元/百万tokens），空=不计成本' AFTER price_input;
