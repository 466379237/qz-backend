-- ============================================================
-- 迁移脚本 165: AI 工作流 8 个灰度/执行参数（group = ai_workflow）
-- 默认值口径：P0 全部「关」，灰度由白名单逐用户放开（口径 A2/A3）。
-- 幂等性：INSERT ... ON DUPLICATE KEY UPDATE，
--   冲突时只刷新名称/分组/说明并清掉软删标记，绝不覆盖运营已改的 config_value
--   （否则重跑迁移会把手工打开的灰度开关重新关回去）。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_enabled', 'false', 'AI 工作流总开关', 'ai_workflow',
   'false=所有链路走旧路径；true=按灰度白名单与单流程开关放行（三者为「与」关系）', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_rollout_user_ids', '', 'AI 工作流灰度用户白名单', 'ai_workflow',
   '逗号分隔 userId；空=全关，* = 全量开启；脏值按关闭处理并告警', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_stock_eval_v1_enabled', 'false', '股票测评工作流开关（stock_eval_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_node_timeout_ms', '60000', '工作流节点超时(毫秒)', 'ai_workflow',
   '节点默认超时；llm 节点实际取 min(本值, 模型超时, 120000)', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_node_max_retry', '1', '工作流节点重试次数', 'ai_workflow',
   '节点默认重试次数，总尝试数=1+本值；llm 重试会重复计费，由 max_llm_calls 二次约束', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_max_steps', '20', '单次执行最大步数', 'ai_workflow',
   '超过即判失败并返回 2001，用于快速暴露 edges 成环之类的配置错误', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_max_llm_calls', '4', '单次执行 LLM 调用上限', 'ai_workflow',
   '含防占位纠偏重做的第 2 次；超过即终止本次执行', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_fallback_policy', 'legacy_on_error', '工作流失败回落策略', 'ai_workflow',
   'legacy_on_error=失败自动回落旧路径并标记 fallback_used；fail_fast=直接返回错误', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  deleted_at = NULL;
