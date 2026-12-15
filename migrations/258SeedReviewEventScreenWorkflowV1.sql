-- ============================================================
-- 迁移 258：复盘事件语义筛选工作流 investment_event_review_screen_v1（v1）
--   图：start → screenLlm(llm) → screenNormalize(rule) → end
--   说明：
--     1) 单次复盘只调用 1 个 LLM 节点（一次批量筛选 ≤50 条候选事件），无候选不启动；
--     2) 不写业务表：筛选结果由 service 合并保存到 review_records.ai_review_result.eventContext；
--     3) 提示词由 service 预先拼好放入 input.prompt；normalize 节点按 input 允许集合校验 ID；
--     4) limits 显式：maxSteps=4、maxLlmCalls=1；
--     5) 幂等：ON DUPLICATE KEY UPDATE。
-- ============================================================

SET @review_event_screen_def = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1,"position":{"x":40,"y":260}},{"nodeKey":"screenLlm","nodeType":"llm","nodeName":"事件语义筛选","seq":2,"config":{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"},"position":{"x":300,"y":260}},{"nodeKey":"screenNormalize","nodeType":"rule","nodeName":"筛选结果校验","handlerKey":"investmentEventReviewScreenNormalize","seq":3,"config":{},"position":{"x":560,"y":260}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":4,"position":{"x":820,"y":260}}],"edges":[{"from":"start","to":"screenLlm"},{"from":"screenLlm","to":"screenNormalize"},{"from":"screenNormalize","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":1}}';

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'investment_event_review_screen_v1', '复盘事件语义筛选（v1）',
        '个人复盘事件筛选：一次批量判断候选事件与本次板块范围的相关性',
        'INVESTMENT_EVENT', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = 'INVESTMENT_EVENT',
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1, @review_event_screen_def, SHA2(@review_event_screen_def, 256), 'PUBLISHED', NOW(), NULL, '复盘事件语义筛选 seed v1'
FROM ai_workflows w
WHERE w.workflow_key = 'investment_event_review_screen_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

UPDATE ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
SET v.status = 'ARCHIVED'
WHERE w.workflow_key = 'investment_event_review_screen_v1' AND v.version_no <> 1 AND v.status = 'PUBLISHED';

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1, w.updated_at = NOW()
WHERE w.workflow_key = 'investment_event_review_screen_v1' AND w.deleted_at IS NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'screenLlm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_review_screen_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'screenLlm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'screenLlm', 'llm', '事件语义筛选', NULL, 2, '{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}', 'screenNormalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_review_screen_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '事件语义筛选', handler_key = NULL, seq = 2, config = '{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}', next_node_key = 'screenNormalize';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'screenNormalize', 'rule', '筛选结果校验', 'investmentEventReviewScreenNormalize', 3, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_review_screen_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '筛选结果校验', handler_key = 'investmentEventReviewScreenNormalize', seq = 3, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 4, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_review_screen_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 4, config = NULL, next_node_key = NULL;
