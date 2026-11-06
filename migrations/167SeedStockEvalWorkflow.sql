-- ============================================================
-- 迁移脚本 167: seed 股票测评工作流 stock_eval_v1（1 个版本 + 7 个节点）
-- 说明：
--   1) 编号说明：原计划 166 因 B5 恢复 034~143 等历史迁移占号，本批从 167 起；
--   2) 三条与关系开关仍由 sys_configs 控制（165 的 8 个 key），本表 enabled 固定 0，
--      只作「工作流定义是否存在」的兜底标记，不参与灰度判定（口径 A2/A3）；
--   3) 节点链：start → rule:stockEvalBuildContext → llm → rule:stockEvalAuthorityBackfill
--      → rule:placeholderSanitize → rule:outputContractValidate → end（共 7 步）；
--   4) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE，重跑只刷新定义，不改运营改过的 sys_configs。
-- ============================================================

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'stock_eval_v1', '股票 AI 测评（P0 单流程）',
        '关注股 AI 测评：上下文构建 → LLM 测评 → 权威回写 → 防占位 → 输出契约校验',
        'STOCK_EVAL', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"构建上下文","handlerKey":"stockEvalBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 测评","seq":3,"config":{"temperature":0}},{"nodeKey":"backfill","nodeType":"rule","nodeName":"权威回写","handlerKey":"stockEvalAuthorityBackfill","seq":4,"config":{}},{"nodeKey":"placeholder","nodeType":"rule","nodeName":"防占位","handlerKey":"placeholderSanitize","seq":5,"config":{"maxRedo":1}},{"nodeKey":"contract","nodeType":"rule","nodeName":"输出契约校验","handlerKey":"outputContractValidate","seq":6,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"backfill"},{"from":"backfill","to":"placeholder"},{"from":"placeholder","to":"contract"},{"from":"contract","to":"end"}],"limits":{"maxLlmCalls":6,"maxCostYuan":0.5}}',
       SHA2('{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"构建上下文","handlerKey":"stockEvalBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 测评","seq":3,"config":{"temperature":0}},{"nodeKey":"backfill","nodeType":"rule","nodeName":"权威回写","handlerKey":"stockEvalAuthorityBackfill","seq":4,"config":{}},{"nodeKey":"placeholder","nodeType":"rule","nodeName":"防占位","handlerKey":"placeholderSanitize","seq":5,"config":{"maxRedo":1}},{"nodeKey":"contract","nodeType":"rule","nodeName":"输出契约校验","handlerKey":"outputContractValidate","seq":6,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"backfill"},{"from":"backfill","to":"placeholder"},{"from":"placeholder","to":"contract"},{"from":"contract","to":"end"}],"limits":{"maxLlmCalls":6,"maxCostYuan":0.5}}', 256),
       'PUBLISHED', NOW(), NULL, 'B5/B6 seed stock_eval_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"构建上下文","handlerKey":"stockEvalBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 测评","seq":3,"config":{"temperature":0}},{"nodeKey":"backfill","nodeType":"rule","nodeName":"权威回写","handlerKey":"stockEvalAuthorityBackfill","seq":4,"config":{}},{"nodeKey":"placeholder","nodeType":"rule","nodeName":"防占位","handlerKey":"placeholderSanitize","seq":5,"config":{"maxRedo":1}},{"nodeKey":"contract","nodeType":"rule","nodeName":"输出契约校验","handlerKey":"outputContractValidate","seq":6,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"backfill"},{"from":"backfill","to":"placeholder"},{"from":"placeholder","to":"contract"},{"from":"contract","to":"end"}],"limits":{"maxLlmCalls":6,"maxCostYuan":0.5}}',
  definition_hash = SHA2('{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"构建上下文","handlerKey":"stockEvalBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 测评","seq":3,"config":{"temperature":0}},{"nodeKey":"backfill","nodeType":"rule","nodeName":"权威回写","handlerKey":"stockEvalAuthorityBackfill","seq":4,"config":{}},{"nodeKey":"placeholder","nodeType":"rule","nodeName":"防占位","handlerKey":"placeholderSanitize","seq":5,"config":{"maxRedo":1}},{"nodeKey":"contract","nodeType":"rule","nodeName":"输出契约校验","handlerKey":"outputContractValidate","seq":6,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"backfill"},{"from":"backfill","to":"placeholder"},{"from":"placeholder","to":"contract"},{"from":"contract","to":"end"}],"limits":{"maxLlmCalls":6,"maxCostYuan":0.5}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'buildContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'buildContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'buildContext', 'rule', '构建上下文', 'stockEvalBuildContext', 2, '{}', 'evaluate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '构建上下文', handler_key = 'stockEvalBuildContext', seq = 2, config = '{}', next_node_key = 'evaluate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'evaluate', 'llm', 'AI 测评', NULL, 3, '{"temperature":0}', 'backfill'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = 'AI 测评', handler_key = NULL, seq = 3, config = '{"temperature":0}', next_node_key = 'backfill';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'backfill', 'rule', '权威回写', 'stockEvalAuthorityBackfill', 4, '{}', 'placeholder'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '权威回写', handler_key = 'stockEvalAuthorityBackfill', seq = 4, config = '{}', next_node_key = 'placeholder';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'placeholder', 'rule', '防占位', 'placeholderSanitize', 5, '{"maxRedo":1}', 'contract'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '防占位', handler_key = 'placeholderSanitize', seq = 5, config = '{"maxRedo":1}', next_node_key = 'contract';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'contract', 'rule', '输出契约校验', 'outputContractValidate', 6, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '输出契约校验', handler_key = 'outputContractValidate', seq = 6, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 7, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 7, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'stock_eval_v1' AND w.deleted_at IS NULL;
