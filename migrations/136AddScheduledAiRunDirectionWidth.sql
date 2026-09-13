-- 定时AI盯盘 direction 列过窄导致 LLM 长文本插入失败（Data too long）：
-- 加宽到 VARCHAR(255)，兼容「当前方向」被大模型输出为长句的场景（幂等）
ALTER TABLE scheduled_ai_runs MODIFY COLUMN direction VARCHAR(255) NULL COMMENT '分析方向（可能为 LLM 长文本，需足够宽度）';