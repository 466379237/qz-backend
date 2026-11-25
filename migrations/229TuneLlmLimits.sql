-- 229: 关闭日级 LLM 预算闸门 + DeepSeek 模型超时兜底
--
-- 背景：
--   1) 日级预算（ai_workflow_daily_max_llm_calls / ai_workflow_daily_max_cost_yuan）
--      由 189 写入 1000 次 / 15 元。按运营要求「先关闭」，统一置 0：
--      dailyQuota.parsePositiveNumber 把 <=0 解析为 null，即「不限」，闸门零查库、零拦截。
--      代码能力与配置键保留，后续需要时直接把值改回正数即可恢复。
--   2) DeepSeek 是默认模型，但 ai_models.timeout 默认只有 10000ms（迁移 060），
--      长提示词（复盘/批量）与思考型模型极易超时。这里只把「过小」的值提升到 120s，
--      已经配置更大值的模型不动，避免覆盖人工调优。
--
-- 幂等 + 尊重运营配置：只把「历史默认值（空 / 1000 / 15）」转为 0，
-- 运营后续自定义过的其它值不会被重跑迁移覆盖（与 187/189 的口径一致）。
-- 需要恢复日级预算时，直接把这两个键改成所需正数即可。

UPDATE sys_configs
   SET config_value = '0',
       updated_at = NOW()
 WHERE config_key IN ('ai_workflow_daily_max_llm_calls', 'ai_workflow_daily_max_cost_yuan')
   AND deleted_at IS NULL
   AND (config_value IS NULL OR TRIM(config_value) IN ('', '1000', '15'));

UPDATE ai_models
   SET timeout = 120000,
       updated_at = NOW()
 WHERE api_url LIKE '%deepseek%'
   AND deleted_at IS NULL
   AND (timeout IS NULL OR timeout < 60000);
