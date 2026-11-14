-- ============================================================
-- 迁移脚本 201: 聊天「创建关注事件」工作流 investment_event_create_v1
-- 说明：
--   1) 链路：start → eventParse(rule) → eventBranch(branch)
--            → eventConfirm(approval) → eventWrite(写节点) → end；
--            need_more / not_matched 分支经 echo 直接到 end（由编排层追问或普通回答）。
--   2) biz_scene='CHAT' 即「登记为可被聊天调用」：chatCapabilityRegistry 只收 CHAT 场景工作流，
--      业务链路（投资事件解读等）不再进入聊天路由候选。
--   3) 解析用确定性规则（event.chat.parse），不新增 llm 节点：预检 0 次 LLM，
--      不会因取不到 aiModeId 被保守上界误拦。
--   4) 写入必须经 approval（本人确认）；写开关默认 true，关闭时写节点只产提案。
--   5) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE。
-- ============================================================

SET @investment_event_create_def = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"eventParse","nodeType":"rule","nodeName":"解析关注事件","handlerKey":"event.chat.parse","seq":2,"outputs":["eventParse"]},{"nodeKey":"eventBranch","nodeType":"branch","nodeName":"是否可确认","seq":3},{"nodeKey":"eventConfirm","nodeType":"approval","nodeName":"本人确认","seq":4,"config":{"allowSelfApprove":true,"prompt":"确认创建关注事件","summarySource":"vars.eventParse.preview","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"eventWrite","nodeType":"rule","nodeName":"写入关注事件","handlerKey":"write.investmentEvent.create","seq":5,"writeEffect":true,"inputs":{"params":"vars.eventParse.draft"}},{"nodeKey":"eventNeedMore","nodeType":"rule","nodeName":"继续追问","handlerKey":"echo","seq":6},{"nodeKey":"eventNotMatched","nodeType":"rule","nodeName":"未命中关注事件","handlerKey":"echo","seq":7},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":8}],"edges":[{"from":"start","to":"eventParse"},{"from":"eventParse","to":"eventBranch"},{"from":"eventBranch","to":"eventConfirm","label":"可确认","conditionKey":"var.equals","conditionArgs":{"source":"vars.eventParse.status","value":"ready"},"priority":1},{"from":"eventBranch","to":"eventNeedMore","label":"需补充","conditionKey":"var.equals","conditionArgs":{"source":"vars.eventParse.status","value":"need_more"},"priority":2},{"from":"eventBranch","to":"eventNotMatched","label":"未命中","isDefault":true,"priority":99},{"from":"eventConfirm","to":"eventWrite"},{"from":"eventWrite","to":"end"},{"from":"eventNeedMore","to":"end"},{"from":"eventNotMatched","to":"end"}],"limits":{"maxSteps":10,"maxLlmCalls":1}}';

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'investment_event_create_v1', '创建关注事件（聊天工作流）',
        '聊天一句话创建关注事件：解析标题/发生时间/等级 → 缺参追问 → 本人确认 → 落库',
        'CHAT', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = 'CHAT',
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1, @investment_event_create_def, SHA2(@investment_event_create_def, 256), 'PUBLISHED', NOW(), NULL, '聊天创建关注事件 seed'
FROM ai_workflows w
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = @investment_event_create_def,
  definition_hash = SHA2(@investment_event_create_def, 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'eventParse'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'eventParse';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'eventParse', 'rule', '解析关注事件', 'event.chat.parse', 2, '{}', 'eventBranch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '解析关注事件', handler_key = 'event.chat.parse', seq = 2, config = '{}', next_node_key = 'eventBranch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'eventBranch', 'branch', '是否可确认', NULL, 3, '{}', NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'branch', node_name = '是否可确认', handler_key = NULL, seq = 3, config = '{}', next_node_key = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'eventConfirm', 'approval', '本人确认', NULL, 4,
       '{"allowSelfApprove":true,"prompt":"确认创建关注事件","summarySource":"vars.eventParse.preview","timeoutSeconds":900,"onTimeout":"reject"}', 'eventWrite'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'approval', node_name = '本人确认', handler_key = NULL, seq = 4,
  config = '{"allowSelfApprove":true,"prompt":"确认创建关注事件","summarySource":"vars.eventParse.preview","timeoutSeconds":900,"onTimeout":"reject"}', next_node_key = 'eventWrite';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'eventWrite', 'rule', '写入关注事件', 'write.investmentEvent.create', 5, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '写入关注事件', handler_key = 'write.investmentEvent.create', seq = 5, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'eventNeedMore', 'rule', '继续追问', 'echo', 6, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '继续追问', handler_key = 'echo', seq = 6, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'eventNotMatched', 'rule', '未命中关注事件', 'echo', 7, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '未命中关注事件', handler_key = 'echo', seq = 7, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 8, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 8, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'investment_event_create_v1' AND w.deleted_at IS NULL;

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_investment_event_create_v1_write_enabled', 'true', '创建关注事件写开关（investment_event_create_v1）', 'ai_workflow',
   'false=写节点只产提案；true=允许写入 investment_events 业务表', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_value = 'true',
  config_name = VALUES(config_name),
  config_group = 'ai_workflow',
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
