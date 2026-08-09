-- 真多 Agent AI 模式：字段扩展
-- 2026-08-06

-- 运行模式：single=单次调用；multi_agent=多角色并行+汇总
ALTER TABLE ai_modes
  ADD COLUMN run_mode VARCHAR(32) NOT NULL DEFAULT 'single' COMMENT '运行模式 single|multi_agent' AFTER enabled,
  ADD COLUMN agent_config MEDIUMTEXT NULL COMMENT '多Agent角色配置JSON' AFTER run_mode;

-- 解析结果可能含多步 traces，扩容避免截断
ALTER TABLE ai_mode_runs
  MODIFY COLUMN parse_result MEDIUMTEXT NULL COMMENT '解析结果JSON（可含agentTraces）';
