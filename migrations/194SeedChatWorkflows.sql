-- ============================================================
-- 迁移 194: 聊天工作流 seed
--   1) dot_register_v1：做T 一句话登记（解析 → 追问/预览 → 本人确认 → 落库）
--   2) chat_tool_call_v1：聊天直调只读工具的通用桥接工作流（biz_scene=SYSTEM，不参与路由）
--   3) market.breadth 只读工具登记并开放
-- 幂等：ON DUPLICATE KEY UPDATE；重复执行只刷新定义/展示字段。
-- ============================================================

-- ---------- 1) 做T 登记工作流 ----------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'dot_register_v1', '做T登记（聊天工作流）',
        '聊天一句话登记做T：解析意图与参数 → 缺参追问 → 算价预览 → 用户确认 → 落库',
        'CHAT', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"dotParse","nodeType":"rule","nodeName":"解析做T指令","handlerKey":"dot.chat.parse","seq":2,"outputs":["dotParse"]},{"nodeKey":"dotBranch","nodeType":"branch","nodeName":"是否可预览","seq":3},{"nodeKey":"dotPreview","nodeType":"rule","nodeName":"算价预览","handlerKey":"dot.chat.preview","seq":4,"outputs":["dotPreview"]},{"nodeKey":"dotConfirm","nodeType":"approval","nodeName":"本人确认","seq":5,"config":{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"dotWrite","nodeType":"rule","nodeName":"写入做T记录","handlerKey":"write.dot.createRecords","seq":6,"writeEffect":true},{"nodeKey":"dotNeedMore","nodeType":"rule","nodeName":"继续追问","handlerKey":"echo","seq":7},{"nodeKey":"dotNotMatched","nodeType":"rule","nodeName":"未命中做T","handlerKey":"echo","seq":8},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"dotParse"},{"from":"dotParse","to":"dotBranch"},{"from":"dotBranch","to":"dotPreview","label":"可预览","conditionKey":"var.equals","conditionArgs":{"source":"vars.dotParse.status","value":"ready"},"priority":1},{"from":"dotBranch","to":"dotNeedMore","label":"需补充","conditionKey":"var.equals","conditionArgs":{"source":"vars.dotParse.status","value":"need_more"},"priority":2},{"from":"dotBranch","to":"dotNotMatched","label":"未命中","isDefault":true,"priority":99},{"from":"dotPreview","to":"dotConfirm"},{"from":"dotConfirm","to":"dotWrite"},{"from":"dotWrite","to":"end"},{"from":"dotNeedMore","to":"end"},{"from":"dotNotMatched","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":2}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"dotParse","nodeType":"rule","nodeName":"解析做T指令","handlerKey":"dot.chat.parse","seq":2,"outputs":["dotParse"]},{"nodeKey":"dotBranch","nodeType":"branch","nodeName":"是否可预览","seq":3},{"nodeKey":"dotPreview","nodeType":"rule","nodeName":"算价预览","handlerKey":"dot.chat.preview","seq":4,"outputs":["dotPreview"]},{"nodeKey":"dotConfirm","nodeType":"approval","nodeName":"本人确认","seq":5,"config":{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"dotWrite","nodeType":"rule","nodeName":"写入做T记录","handlerKey":"write.dot.createRecords","seq":6,"writeEffect":true},{"nodeKey":"dotNeedMore","nodeType":"rule","nodeName":"继续追问","handlerKey":"echo","seq":7},{"nodeKey":"dotNotMatched","nodeType":"rule","nodeName":"未命中做T","handlerKey":"echo","seq":8},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"dotParse"},{"from":"dotParse","to":"dotBranch"},{"from":"dotBranch","to":"dotPreview","label":"可预览","conditionKey":"var.equals","conditionArgs":{"source":"vars.dotParse.status","value":"ready"},"priority":1},{"from":"dotBranch","to":"dotNeedMore","label":"需补充","conditionKey":"var.equals","conditionArgs":{"source":"vars.dotParse.status","value":"need_more"},"priority":2},{"from":"dotBranch","to":"dotNotMatched","label":"未命中","isDefault":true,"priority":99},{"from":"dotPreview","to":"dotConfirm"},{"from":"dotConfirm","to":"dotWrite"},{"from":"dotWrite","to":"end"},{"from":"dotNeedMore","to":"end"},{"from":"dotNotMatched","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":2}}', 256),
       'PUBLISHED', NOW(), NULL, '聊天工作流 seed dot_register_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"dotParse","nodeType":"rule","nodeName":"解析做T指令","handlerKey":"dot.chat.parse","seq":2,"outputs":["dotParse"]},{"nodeKey":"dotBranch","nodeType":"branch","nodeName":"是否可预览","seq":3},{"nodeKey":"dotPreview","nodeType":"rule","nodeName":"算价预览","handlerKey":"dot.chat.preview","seq":4,"outputs":["dotPreview"]},{"nodeKey":"dotConfirm","nodeType":"approval","nodeName":"本人确认","seq":5,"config":{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"dotWrite","nodeType":"rule","nodeName":"写入做T记录","handlerKey":"write.dot.createRecords","seq":6,"writeEffect":true},{"nodeKey":"dotNeedMore","nodeType":"rule","nodeName":"继续追问","handlerKey":"echo","seq":7},{"nodeKey":"dotNotMatched","nodeType":"rule","nodeName":"未命中做T","handlerKey":"echo","seq":8},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"dotParse"},{"from":"dotParse","to":"dotBranch"},{"from":"dotBranch","to":"dotPreview","label":"可预览","conditionKey":"var.equals","conditionArgs":{"source":"vars.dotParse.status","value":"ready"},"priority":1},{"from":"dotBranch","to":"dotNeedMore","label":"需补充","conditionKey":"var.equals","conditionArgs":{"source":"vars.dotParse.status","value":"need_more"},"priority":2},{"from":"dotBranch","to":"dotNotMatched","label":"未命中","isDefault":true,"priority":99},{"from":"dotPreview","to":"dotConfirm"},{"from":"dotConfirm","to":"dotWrite"},{"from":"dotWrite","to":"end"},{"from":"dotNeedMore","to":"end"},{"from":"dotNotMatched","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":2}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"dotParse","nodeType":"rule","nodeName":"解析做T指令","handlerKey":"dot.chat.parse","seq":2,"outputs":["dotParse"]},{"nodeKey":"dotBranch","nodeType":"branch","nodeName":"是否可预览","seq":3},{"nodeKey":"dotPreview","nodeType":"rule","nodeName":"算价预览","handlerKey":"dot.chat.preview","seq":4,"outputs":["dotPreview"]},{"nodeKey":"dotConfirm","nodeType":"approval","nodeName":"本人确认","seq":5,"config":{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}},{"nodeKey":"dotWrite","nodeType":"rule","nodeName":"写入做T记录","handlerKey":"write.dot.createRecords","seq":6,"writeEffect":true},{"nodeKey":"dotNeedMore","nodeType":"rule","nodeName":"继续追问","handlerKey":"echo","seq":7},{"nodeKey":"dotNotMatched","nodeType":"rule","nodeName":"未命中做T","handlerKey":"echo","seq":8},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"dotParse"},{"from":"dotParse","to":"dotBranch"},{"from":"dotBranch","to":"dotPreview","label":"可预览","conditionKey":"var.equals","conditionArgs":{"source":"vars.dotParse.status","value":"ready"},"priority":1},{"from":"dotBranch","to":"dotNeedMore","label":"需补充","conditionKey":"var.equals","conditionArgs":{"source":"vars.dotParse.status","value":"need_more"},"priority":2},{"from":"dotBranch","to":"dotNotMatched","label":"未命中","isDefault":true,"priority":99},{"from":"dotPreview","to":"dotConfirm"},{"from":"dotConfirm","to":"dotWrite"},{"from":"dotWrite","to":"end"},{"from":"dotNeedMore","to":"end"},{"from":"dotNotMatched","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":2}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'dotParse'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'dotParse';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotParse', 'rule', '解析做T指令', 'dot.chat.parse', 2, '{}', 'dotBranch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '解析做T指令', handler_key = 'dot.chat.parse', seq = 2, config = '{}', next_node_key = 'dotBranch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotBranch', 'branch', '是否可预览', NULL, 3, '{}', NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'branch', node_name = '是否可预览', handler_key = NULL, seq = 3, config = '{}', next_node_key = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotPreview', 'rule', '算价预览', 'dot.chat.preview', 4, '{}', 'dotConfirm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '算价预览', handler_key = 'dot.chat.preview', seq = 4, config = '{}', next_node_key = 'dotConfirm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotConfirm', 'approval', '本人确认', NULL, 5,
       '{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}', 'dotWrite'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'approval', node_name = '本人确认', handler_key = NULL, seq = 5,
  config = '{"allowSelfApprove":true,"prompt":"确认登记做T记录","summarySource":"upstream","timeoutSeconds":900,"onTimeout":"reject"}', next_node_key = 'dotWrite';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotWrite', 'rule', '写入做T记录', 'write.dot.createRecords', 6, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '写入做T记录', handler_key = 'write.dot.createRecords', seq = 6, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotNeedMore', 'rule', '继续追问', 'echo', 7, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '继续追问', handler_key = 'echo', seq = 7, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotNotMatched', 'rule', '未命中做T', 'echo', 8, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '未命中做T', handler_key = 'echo', seq = 8, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 9, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 9, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'dot_register_v1' AND w.deleted_at IS NULL;

-- ---------- 2) 聊天直调工具桥接工作流 ----------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'chat_tool_call_v1', '聊天工具桥接', '聊天按意图直调只读工具的通用桥接（不参与路由候选）',
        'SYSTEM', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = 'SYSTEM',
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"toolRun","nodeType":"tool","nodeName":"执行工具","seq":2,"config":{"toolKeyFrom":"input.toolKey","paramsFrom":"input.params"}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"toolRun"},{"from":"toolRun","to":"end"}],"limits":{"maxSteps":5,"maxLlmCalls":1}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"toolRun","nodeType":"tool","nodeName":"执行工具","seq":2,"config":{"toolKeyFrom":"input.toolKey","paramsFrom":"input.params"}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"toolRun"},{"from":"toolRun","to":"end"}],"limits":{"maxSteps":5,"maxLlmCalls":1}}', 256),
       'PUBLISHED', NOW(), NULL, '聊天工具桥接 seed chat_tool_call_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'chat_tool_call_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'toolRun'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_tool_call_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'toolRun';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'toolRun', 'tool', '执行工具', NULL, 2, '{"toolKeyFrom":"input.toolKey","paramsFrom":"input.params"}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_tool_call_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'tool', node_name = '执行工具', handler_key = NULL, seq = 2,
  config = '{"toolKeyFrom":"input.toolKey","paramsFrom":"input.params"}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 3, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_tool_call_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 3, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'chat_tool_call_v1' AND w.deleted_at IS NULL;

-- ---------- 3) 大盘广度只读工具 ----------
INSERT INTO ai_tools (uuid, tool_key, tool_name, tool_group, risk_level, status, ai_enabled, read_only, audit_visible, owner_module, capability_brief, input_schema, output_summary)
VALUES (UUID(), 'market.breadth', '大盘广度', 'SECTOR', 'READ', 'ACTIVE', 1, 1, 1, 'data-fetch/marketBreadth',
        '{"key":"market.breadth","name":"大盘广度","summary":"取最新大盘涨跌家数与涨跌停家数","inputSchema":{"type":"object","properties":{}}}',
        '{"type":"object","properties":{},"additionalProperties":false}',
        '返回上涨/下跌/平盘/涨停/跌停家数与数据日期')
ON DUPLICATE KEY UPDATE
  tool_name = VALUES(tool_name),
  tool_group = VALUES(tool_group),
  ai_enabled = 1,
  status = 'ACTIVE';
