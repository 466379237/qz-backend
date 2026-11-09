-- ============================================================
-- 迁移 195: 聊天工作流编排配置
-- 总开关默认 false：关闭时完全走原 legacy 链路，零行为变化。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'chat_orchestration_enabled', 'false', '聊天工作流编排总开关', 'ai',
   'true=按意图路由到工作流/工具；false=保持原聊天链路', 1, NOW(), NOW()),
  (UUID(), 'chat_orchestration_rollout_user_ids', '', '聊天工作流编排灰度用户', 'ai',
   '为空=全量；非空按逗号分隔的 userId 命中（支持 *）', 1, NOW(), NOW()),
  (UUID(), 'chat_router_ai_mode_id', '', '聊天路由智能体', 'ai',
   '可空；留空跟随聊天智能体配置', 1, NOW(), NOW()),
  (UUID(), 'chat_router_ai_model_id', '', '聊天路由大模型', 'ai',
   '可空；留空跟随聊天大模型配置', 1, NOW(), NOW()),
  (UUID(), 'chat_router_timeout_ms', '30000', '聊天路由超时（毫秒）', 'ai',
   '路由大模型单次调用超时，默认 30000', 1, NOW(), NOW()),
  (UUID(), 'chat_max_tool_calls', '3', '聊天单轮最多工具调用数', 'ai',
   '路由返回 calls 的上限，默认 3', 1, NOW(), NOW()),
  (UUID(), 'chat_router_max_capabilities', '40', '聊天路由候选上限', 'ai',
   '送入路由提示词的工作流+工具条数上限，默认 40', 1, NOW(), NOW()),
  (UUID(), 'chat_excluded_workflow_keys', '', '聊天排除的工作流', 'ai',
   '逗号分隔的 workflowKey，命中后不参与聊天路由', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_dot_register_v1_write_enabled', 'true', '做T登记工作流写开关', 'ai_workflow',
   '做T登记工作流写节点开关；关闭时只预览不落库', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
