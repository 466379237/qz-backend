-- ============================================================
-- 迁移 197: 聊天渠道商管理工作流 channel_manage_v1
--   1) 一条聊天工作流：解析 → 确认 → 4 个写节点（新增/删除渠道商、新增/删除渠道商股票）
--   2) 打开该工作流的写开关（第三层）
--   3) 打开聊天编排总开关（否则聊天窗口仍走 legacy，工具/工作流不可达）
-- 幂等：全部 ON DUPLICATE KEY UPDATE；重复执行只刷新定义/展示字段。
-- ============================================================

SET @channel_manage_def = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"channelParse","nodeType":"rule","nodeName":"解析渠道商操作","handlerKey":"channel.chat.parse","seq":2,"outputs":["channelParse"]},{"nodeKey":"channelStatusBranch","nodeType":"branch","nodeName":"解析结果分支","seq":3},{"nodeKey":"channelConfirm","nodeType":"approval","nodeName":"本人确认","seq":4,"config":{"allowSelfApprove":true,"prompt":"确认渠道商操作","summarySource":"vars.channelParse.preview","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"channelActionBranch","nodeType":"branch","nodeName":"按动作分流","seq":5},{"nodeKey":"channelCreate","nodeType":"rule","nodeName":"新增渠道商","handlerKey":"write.channel.create","seq":6,"writeEffect":true,"inputs":{"params":"vars.channelParse.params"}},{"nodeKey":"channelDelete","nodeType":"rule","nodeName":"删除渠道商","handlerKey":"write.channel.delete","seq":7,"writeEffect":true,"inputs":{"params":"vars.channelParse.params"}},{"nodeKey":"channelStockAdd","nodeType":"rule","nodeName":"渠道商新增股票","handlerKey":"write.channel.stock.add","seq":8,"writeEffect":true,"inputs":{"params":"vars.channelParse.params"}},{"nodeKey":"channelStockDelete","nodeType":"rule","nodeName":"渠道商删除股票","handlerKey":"write.channel.stock.delete","seq":9,"writeEffect":true,"inputs":{"params":"vars.channelParse.params"}},{"nodeKey":"channelAsk","nodeType":"rule","nodeName":"继续追问","handlerKey":"echo","seq":10},{"nodeKey":"channelNotMatched","nodeType":"rule","nodeName":"未命中渠道商操作","handlerKey":"echo","seq":11},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":12}],"edges":[{"from":"start","to":"channelParse"},{"from":"channelParse","to":"channelStatusBranch"},{"from":"channelStatusBranch","to":"channelConfirm","label":"可执行","conditionKey":"var.equals","conditionArgs":{"source":"vars.channelParse.status","value":"ready"},"priority":1},{"from":"channelStatusBranch","to":"channelAsk","label":"需补充","conditionKey":"var.equals","conditionArgs":{"source":"vars.channelParse.status","value":"need_more"},"priority":2},{"from":"channelStatusBranch","to":"channelNotMatched","label":"未命中","isDefault":true,"priority":99},{"from":"channelConfirm","to":"channelActionBranch"},{"from":"channelActionBranch","to":"channelCreate","label":"新增渠道商","conditionKey":"var.equals","conditionArgs":{"source":"vars.channelParse.action","value":"channel.create"},"priority":1},{"from":"channelActionBranch","to":"channelDelete","label":"删除渠道商","conditionKey":"var.equals","conditionArgs":{"source":"vars.channelParse.action","value":"channel.delete"},"priority":2},{"from":"channelActionBranch","to":"channelStockAdd","label":"新增股票","conditionKey":"var.equals","conditionArgs":{"source":"vars.channelParse.action","value":"channel.stock.add"},"priority":3},{"from":"channelActionBranch","to":"channelStockDelete","label":"删除股票","conditionKey":"var.equals","conditionArgs":{"source":"vars.channelParse.action","value":"channel.stock.delete"},"priority":4},{"from":"channelActionBranch","to":"end","label":"未知动作","isDefault":true,"priority":99},{"from":"channelCreate","to":"end"},{"from":"channelDelete","to":"end"},{"from":"channelStockAdd","to":"end"},{"from":"channelStockDelete","to":"end"},{"from":"channelAsk","to":"end"},{"from":"channelNotMatched","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":1}}';

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'channel_manage_v1', '渠道商管理（聊天工作流）',
        '聊天一句话新增/删除渠道商，或给渠道商新增/删除推荐股票：解析 → 本人确认 → 落库',
        'CHAT', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = 'CHAT',
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1, @channel_manage_def, SHA2(@channel_manage_def, 256), 'PUBLISHED', NOW(), NULL, '渠道商管理聊天工作流 seed'
FROM ai_workflows w
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = @channel_manage_def,
  definition_hash = SHA2(@channel_manage_def, 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'channelParse'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'channelParse';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelParse', 'rule', '解析渠道商操作', 'channel.chat.parse', 2, '{}', 'channelStatusBranch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '解析渠道商操作', handler_key = 'channel.chat.parse', seq = 2, config = '{}', next_node_key = 'channelStatusBranch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelStatusBranch', 'branch', '解析结果分支', NULL, 3, '{}', NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'branch', node_name = '解析结果分支', handler_key = NULL, seq = 3, config = '{}', next_node_key = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelConfirm', 'approval', '本人确认', NULL, 4,
       '{"allowSelfApprove":true,"prompt":"确认渠道商操作","summarySource":"vars.channelParse.preview","timeoutSeconds":900,"onTimeout":"reject"}', 'channelActionBranch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'approval', node_name = '本人确认', handler_key = NULL, seq = 4,
  config = '{"allowSelfApprove":true,"prompt":"确认渠道商操作","summarySource":"vars.channelParse.preview","timeoutSeconds":900,"onTimeout":"reject"}', next_node_key = 'channelActionBranch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelActionBranch', 'branch', '按动作分流', NULL, 5, '{}', NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'branch', node_name = '按动作分流', handler_key = NULL, seq = 5, config = '{}', next_node_key = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelCreate', 'rule', '新增渠道商', 'write.channel.create', 6, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '新增渠道商', handler_key = 'write.channel.create', seq = 6, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelDelete', 'rule', '删除渠道商', 'write.channel.delete', 7, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '删除渠道商', handler_key = 'write.channel.delete', seq = 7, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelStockAdd', 'rule', '渠道商新增股票', 'write.channel.stock.add', 8, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '渠道商新增股票', handler_key = 'write.channel.stock.add', seq = 8, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelStockDelete', 'rule', '渠道商删除股票', 'write.channel.stock.delete', 9, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '渠道商删除股票', handler_key = 'write.channel.stock.delete', seq = 9, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelAsk', 'rule', '继续追问', 'echo', 10, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '继续追问', handler_key = 'echo', seq = 10, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelNotMatched', 'rule', '未命中渠道商操作', 'echo', 11, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '未命中渠道商操作', handler_key = 'echo', seq = 11, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 12, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 12, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'channel_manage_v1' AND w.deleted_at IS NULL;

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_channel_manage_v1_write_enabled', 'true', '渠道商管理写开关（channel_manage_v1）', 'ai_workflow',
   'false=写节点只产提案；true=允许落渠道商/渠道商股票业务表', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_value = 'true',
  config_name = VALUES(config_name),
  config_group = 'ai_workflow',
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

UPDATE sys_configs
SET config_value = 'true', updated_at = NOW()
WHERE config_key = 'chat_orchestration_enabled' AND deleted_at IS NULL;

UPDATE sys_configs
SET config_value = '', updated_at = NOW()
WHERE config_key = 'chat_orchestration_rollout_user_ids' AND deleted_at IS NULL AND config_value IS NULL;
