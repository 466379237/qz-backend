-- ============================================================
-- 迁移 238: 新增交易询问流程 chat_new_trade_inquiry_v1
--   start → prompt(rule: newTradeInquiryPrompt) → end
--   纯规则、0 次大模型：按对账差额生成「持股变化 + 回复示例」总结文案。
--   幂等：workflow 用 ON DUPLICATE；版本 ON DUPLICATE；节点行先删后插。
-- ============================================================

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'chat_new_trade_inquiry_v1', '新增交易询问流程',
        '个人复盘检测到持股数量有未登记变动时，生成净变动总结与回复示例，引导用户说明新增交易',
        'CHAT', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = 'CHAT',
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"prompt","nodeType":"rule","nodeName":"生成询问文案","handlerKey":"newTradeInquiryPrompt","seq":2,"outputs":["content"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"prompt"},{"from":"prompt","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"prompt","nodeType":"rule","nodeName":"生成询问文案","handlerKey":"newTradeInquiryPrompt","seq":2,"outputs":["content"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"prompt"},{"from":"prompt","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '新增交易询问流程 seed'
FROM ai_workflows w
WHERE w.workflow_key = 'chat_new_trade_inquiry_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"prompt","nodeType":"rule","nodeName":"生成询问文案","handlerKey":"newTradeInquiryPrompt","seq":2,"outputs":["content"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"prompt"},{"from":"prompt","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":0}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"prompt","nodeType":"rule","nodeName":"生成询问文案","handlerKey":"newTradeInquiryPrompt","seq":2,"outputs":["content"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"prompt"},{"from":"prompt","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":0}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

DELETE n FROM ai_workflow_nodes n
JOIN ai_workflow_versions v ON v.id = n.version_id
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_new_trade_inquiry_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'prompt'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_new_trade_inquiry_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'prompt', 'rule', '生成询问文案', 'newTradeInquiryPrompt', 2, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_new_trade_inquiry_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 3, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_new_trade_inquiry_v1' AND v.version_no = 1;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'chat_new_trade_inquiry_v1' AND w.deleted_at IS NULL;

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES (UUID(), 'chat_new_trade_inquiry_workflow_key', 'chat_new_trade_inquiry_v1', '新增交易询问流程 key', 'ai',
        '个人复盘检测到未登记持股变动时，用该工作流生成询问文案', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_value = 'chat_new_trade_inquiry_v1',
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
