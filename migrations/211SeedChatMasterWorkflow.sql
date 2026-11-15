-- ============================================================
-- 迁移 211: 聊天总工作流（总入口）+ 做T 确认子流程
--   1) chat_dot_confirm_v1：做T 确认子流程（echo → approval → write → end），
--      解析放在父流程，子流程只负责「本人确认 + 落库」；
--   2) chat_master_v1：聊天总工作流（llm 意图识别 → branch 分发 → 子工作流 → end）；
--   3) sys_configs.chat_master_workflow_key：聊天入口开关，默认空 = 不启用，零行为变化；
--   4) 新增其它业务子流程时照 chat_dot_confirm_v1 的模板建，再在 chat_master_v1 里
--      加一个 workflow 节点 + branch 条件即可（无需改代码）；
--   5) 幂等：全部 ON DUPLICATE KEY UPDATE，重复执行只刷新定义与节点行。
-- ============================================================

-- ---------- 1) 做T 确认子流程 ----------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'chat_dot_confirm_v1', '做T确认子流程',
        '聊天总工作流的做T子流程：本人确认后落库（参数由父流程解析后传入）',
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
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"dotContext","nodeType":"rule","nodeName":"确认上下文","handlerKey":"echo","seq":2},{"nodeKey":"dotConfirm","nodeType":"approval","nodeName":"本人确认","seq":3,"config":{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"dotWrite","nodeType":"rule","nodeName":"写入做T记录","handlerKey":"write.dot.createRecords","seq":4,"writeEffect":true},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"dotContext"},{"from":"dotContext","to":"dotConfirm"},{"from":"dotConfirm","to":"dotWrite"},{"from":"dotWrite","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":1}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"dotContext","nodeType":"rule","nodeName":"确认上下文","handlerKey":"echo","seq":2},{"nodeKey":"dotConfirm","nodeType":"approval","nodeName":"本人确认","seq":3,"config":{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"dotWrite","nodeType":"rule","nodeName":"写入做T记录","handlerKey":"write.dot.createRecords","seq":4,"writeEffect":true},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"dotContext"},{"from":"dotContext","to":"dotConfirm"},{"from":"dotConfirm","to":"dotWrite"},{"from":"dotWrite","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":1}}', 256),
       'PUBLISHED', NOW(), NULL, '聊天总工作流：做T确认子流程 seed'
FROM ai_workflows w
WHERE w.workflow_key = 'chat_dot_confirm_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"dotContext","nodeType":"rule","nodeName":"确认上下文","handlerKey":"echo","seq":2},{"nodeKey":"dotConfirm","nodeType":"approval","nodeName":"本人确认","seq":3,"config":{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"dotWrite","nodeType":"rule","nodeName":"写入做T记录","handlerKey":"write.dot.createRecords","seq":4,"writeEffect":true},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"dotContext"},{"from":"dotContext","to":"dotConfirm"},{"from":"dotConfirm","to":"dotWrite"},{"from":"dotWrite","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":1}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"dotContext","nodeType":"rule","nodeName":"确认上下文","handlerKey":"echo","seq":2},{"nodeKey":"dotConfirm","nodeType":"approval","nodeName":"本人确认","seq":3,"config":{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"dotWrite","nodeType":"rule","nodeName":"写入做T记录","handlerKey":"write.dot.createRecords","seq":4,"writeEffect":true},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"dotContext"},{"from":"dotContext","to":"dotConfirm"},{"from":"dotConfirm","to":"dotWrite"},{"from":"dotWrite","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":1}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'dotContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_dot_confirm_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'dotContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotContext', 'rule', '确认上下文', 'echo', 2, '{}', 'dotConfirm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_dot_confirm_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '确认上下文', handler_key = 'echo', seq = 2, config = '{}', next_node_key = 'dotConfirm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotConfirm', 'approval', '本人确认', NULL, 3,
       '{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}', 'dotWrite'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_dot_confirm_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'approval', node_name = '本人确认', handler_key = NULL, seq = 3,
  config = '{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}', next_node_key = 'dotWrite';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotWrite', 'rule', '写入做T记录', 'write.dot.createRecords', 4, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_dot_confirm_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '写入做T记录', handler_key = 'write.dot.createRecords', seq = 4, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 5, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_dot_confirm_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 5, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'chat_dot_confirm_v1' AND w.deleted_at IS NULL;

-- ---------- 2) 聊天总工作流 ----------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'chat_master_v1', '聊天总工作流',
        '聊天统一编排入口：意图识别 → 分发到确认/只读子流程（由 chat_master_workflow_key 开关启用）',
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
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"intent","nodeType":"llm","nodeName":"意图识别","seq":2,"outputs":["intent"],"config":{"modeFromInput":"modeId","modelFromInput":"modelId","temperature":0.1,"maxTokens":600,"skipSnapshotEnrich":true,"systemPrompt":"你是聊天消息的意图路由器。只输出一个 JSON 对象，不要 Markdown、代码块或解释。可用 route：dot 表示用户要用一句话登记做T交易（能给出股票、方向、价格、数量等）；chat 表示其它（闲聊、查询、无法确定）。输出字段：route（dot 或 chat）、records（数组，每条含 direction、stockCode、stockName、openPrice、openQty）、reason（一句话）。规则：一、只输出 JSON；二、无法确定时 route 用 chat；三、records 只填用户明确给出的字段，缺失留空。"}},{"nodeKey":"routeBranch","nodeType":"branch","nodeName":"按意图分流","seq":3},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T登记子流程","seq":4,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"}}}},{"nodeKey":"fallback","nodeType":"rule","nodeName":"未命中兜底","handlerKey":"echo","seq":5},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"intent"},{"from":"intent","to":"routeBranch"},{"from":"routeBranch","to":"dotFlow","label":"登记做T","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"dot"},"priority":1},{"from":"routeBranch","to":"fallback","label":"其它","isDefault":true,"priority":99},{"from":"dotFlow","to":"end"},{"from":"fallback","to":"end"}],"limits":{"maxSteps":12,"maxLlmCalls":2}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"intent","nodeType":"llm","nodeName":"意图识别","seq":2,"outputs":["intent"],"config":{"modeFromInput":"modeId","modelFromInput":"modelId","temperature":0.1,"maxTokens":600,"skipSnapshotEnrich":true,"systemPrompt":"你是聊天消息的意图路由器。只输出一个 JSON 对象，不要 Markdown、代码块或解释。可用 route：dot 表示用户要用一句话登记做T交易（能给出股票、方向、价格、数量等）；chat 表示其它（闲聊、查询、无法确定）。输出字段：route（dot 或 chat）、records（数组，每条含 direction、stockCode、stockName、openPrice、openQty）、reason（一句话）。规则：一、只输出 JSON；二、无法确定时 route 用 chat；三、records 只填用户明确给出的字段，缺失留空。"}},{"nodeKey":"routeBranch","nodeType":"branch","nodeName":"按意图分流","seq":3},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T登记子流程","seq":4,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"}}}},{"nodeKey":"fallback","nodeType":"rule","nodeName":"未命中兜底","handlerKey":"echo","seq":5},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"intent"},{"from":"intent","to":"routeBranch"},{"from":"routeBranch","to":"dotFlow","label":"登记做T","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"dot"},"priority":1},{"from":"routeBranch","to":"fallback","label":"其它","isDefault":true,"priority":99},{"from":"dotFlow","to":"end"},{"from":"fallback","to":"end"}],"limits":{"maxSteps":12,"maxLlmCalls":2}}', 256),
       'PUBLISHED', NOW(), NULL, '聊天总工作流 seed chat_master_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"intent","nodeType":"llm","nodeName":"意图识别","seq":2,"outputs":["intent"],"config":{"modeFromInput":"modeId","modelFromInput":"modelId","temperature":0.1,"maxTokens":600,"skipSnapshotEnrich":true,"systemPrompt":"你是聊天消息的意图路由器。只输出一个 JSON 对象，不要 Markdown、代码块或解释。可用 route：dot 表示用户要用一句话登记做T交易（能给出股票、方向、价格、数量等）；chat 表示其它（闲聊、查询、无法确定）。输出字段：route（dot 或 chat）、records（数组，每条含 direction、stockCode、stockName、openPrice、openQty）、reason（一句话）。规则：一、只输出 JSON；二、无法确定时 route 用 chat；三、records 只填用户明确给出的字段，缺失留空。"}},{"nodeKey":"routeBranch","nodeType":"branch","nodeName":"按意图分流","seq":3},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T登记子流程","seq":4,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"}}}},{"nodeKey":"fallback","nodeType":"rule","nodeName":"未命中兜底","handlerKey":"echo","seq":5},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"intent"},{"from":"intent","to":"routeBranch"},{"from":"routeBranch","to":"dotFlow","label":"登记做T","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"dot"},"priority":1},{"from":"routeBranch","to":"fallback","label":"其它","isDefault":true,"priority":99},{"from":"dotFlow","to":"end"},{"from":"fallback","to":"end"}],"limits":{"maxSteps":12,"maxLlmCalls":2}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"intent","nodeType":"llm","nodeName":"意图识别","seq":2,"outputs":["intent"],"config":{"modeFromInput":"modeId","modelFromInput":"modelId","temperature":0.1,"maxTokens":600,"skipSnapshotEnrich":true,"systemPrompt":"你是聊天消息的意图路由器。只输出一个 JSON 对象，不要 Markdown、代码块或解释。可用 route：dot 表示用户要用一句话登记做T交易（能给出股票、方向、价格、数量等）；chat 表示其它（闲聊、查询、无法确定）。输出字段：route（dot 或 chat）、records（数组，每条含 direction、stockCode、stockName、openPrice、openQty）、reason（一句话）。规则：一、只输出 JSON；二、无法确定时 route 用 chat；三、records 只填用户明确给出的字段，缺失留空。"}},{"nodeKey":"routeBranch","nodeType":"branch","nodeName":"按意图分流","seq":3},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T登记子流程","seq":4,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"}}}},{"nodeKey":"fallback","nodeType":"rule","nodeName":"未命中兜底","handlerKey":"echo","seq":5},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"intent"},{"from":"intent","to":"routeBranch"},{"from":"routeBranch","to":"dotFlow","label":"登记做T","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"dot"},"priority":1},{"from":"routeBranch","to":"fallback","label":"其它","isDefault":true,"priority":99},{"from":"dotFlow","to":"end"},{"from":"fallback","to":"end"}],"limits":{"maxSteps":12,"maxLlmCalls":2}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'intent'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'intent';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'intent', 'llm', '意图识别', NULL, 2,
       '{"modeFromInput":"modeId","modelFromInput":"modelId","temperature":0.1,"maxTokens":600}', 'routeBranch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '意图识别', handler_key = NULL, seq = 2,
  config = '{"modeFromInput":"modeId","modelFromInput":"modelId","temperature":0.1,"maxTokens":600}', next_node_key = 'routeBranch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'routeBranch', 'branch', '按意图分流', NULL, 3, '{}', NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'branch', node_name = '按意图分流', handler_key = NULL, seq = 3, config = '{}', next_node_key = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotFlow', 'workflow', '做T登记子流程', NULL, 4,
       '{"workflowKey":"chat_dot_confirm_v1","input":{"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"}}}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'workflow', node_name = '做T登记子流程', handler_key = NULL, seq = 4,
  config = '{"workflowKey":"chat_dot_confirm_v1","input":{"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"}}}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'fallback', 'rule', '未命中兜底', 'echo', 5, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '未命中兜底', handler_key = 'echo', seq = 5, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 6, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 6, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL;

-- ---------- 3) 聊天总工作流开关（默认关闭） ----------
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES (UUID(), 'chat_master_workflow_key', '', '聊天总工作流 key', 'ai',
        '空=不启用；填 workflowKey（如 chat_master_v1）后聊天先跑总工作流', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
