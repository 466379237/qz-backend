-- ============================================================
-- 234 统一周期复盘工作流定义 seed（period_review_v1）
-- 把「周分析」演进为按 period=week|month 参数化的统一复盘工作流。
-- 工作流内只有 rule(纯计算) → llm → rule(归一化)；
-- 数据刷新/统计/事件聚合/落库留在 service 层，保证影子执行零写业务表。
-- 节点链：start → rule:periodReviewBuildContext → llm → rule:periodReviewNormalize → end
-- ============================================================

INSERT INTO ai_workflows (id, uuid, workflow_key, workflow_name, biz_scene, status, current_version_id)
VALUES (
  'b7c8d9e0-f1a2-4345-abcd-234567890123',
  'd9e0f1a2-b3c4-4567-cdef-456789012345',
  'period_review_v1',
  '统一周期复盘',
  'PERIOD_REVIEW',
  'PUBLISHED',
  'c8d9e0f1-a2b3-4456-bcde-345678901234'
)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  current_version_id = VALUES(current_version_id),
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (
  id, uuid, workflow_id, version_no, status, definition, definition_hash, change_note, published_at
)
VALUES (
  'c8d9e0f1-a2b3-4456-bcde-345678901234',
  'e0f1a2b3-c4d5-4678-def0-567890123456',
  'b7c8d9e0-f1a2-4345-abcd-234567890123',
  1,
  'PUBLISHED',
  '{"nodes":[{"id":"pr-start-0001","type":"start","name":"开始"},{"id":"pr-rule-0001","type":"rule","name":"校验复盘上下文","handlerKey":"periodReviewBuildContext","config":{}},{"id":"pr-llm-0001","type":"llm","name":"周期复盘 LLM","config":{"modeFromInput":"modeId","modelFromInput":"modelId","timeoutMs":30000}},{"id":"pr-rule-0002","type":"rule","name":"归一化复盘结果","handlerKey":"periodReviewNormalize","config":{}},{"id":"pr-end-0001","type":"end","name":"结束"}],"edges":[{"from":"pr-start-0001","to":"pr-rule-0001"},{"from":"pr-rule-0001","to":"pr-llm-0001"},{"from":"pr-llm-0001","to":"pr-rule-0002"},{"from":"pr-rule-0002","to":"pr-end-0001"}]}',
  SHA2('{"nodes":[{"id":"pr-start-0001","type":"start","name":"开始"},{"id":"pr-rule-0001","type":"rule","name":"校验复盘上下文","handlerKey":"periodReviewBuildContext","config":{}},{"id":"pr-llm-0001","type":"llm","name":"周期复盘 LLM","config":{"modeFromInput":"modeId","modelFromInput":"modelId","timeoutMs":30000}},{"id":"pr-rule-0002","type":"rule","name":"归一化复盘结果","handlerKey":"periodReviewNormalize","config":{}},{"id":"pr-end-0001","type":"end","name":"结束"}],"edges":[{"from":"pr-start-0001","to":"pr-rule-0001"},{"from":"pr-rule-0001","to":"pr-llm-0001"},{"from":"pr-llm-0001","to":"pr-rule-0002"},{"from":"pr-rule-0002","to":"pr-end-0001"}]}', 64),
  '234 迁移 seed：统一周期复盘（period=week|month）；取数/统计/事件聚合/落库留在 service 层',
  NOW()
)
ON DUPLICATE KEY UPDATE
  status = 'PUBLISHED',
  definition = VALUES(definition),
  definition_hash = VALUES(definition_hash),
  change_note = VALUES(change_note),
  published_at = NOW();

INSERT INTO ai_workflow_nodes (id, workflow_version_id, node_key, node_type, node_name, handler_key, config, sort_order)
VALUES
  ('pr-start-0001', 'c8d9e0f1-a2b3-4456-bcde-345678901234', 'start', 'start', '开始', NULL, NULL, 0),
  ('pr-rule-0001', 'c8d9e0f1-a2b3-4456-bcde-345678901234', 'buildContext', 'rule', '校验复盘上下文', 'periodReviewBuildContext', '{}', 1),
  ('pr-llm-0001', 'c8d9e0f1-a2b3-4456-bcde-345678901234', 'llm', 'llm', '周期复盘 LLM', NULL, '{"modeFromInput":"modeId","modelFromInput":"modelId","timeoutMs":30000}', 2),
  ('pr-rule-0002', 'c8d9e0f1-a2b3-4456-bcde-345678901234', 'normalize', 'rule', '归一化复盘结果', 'periodReviewNormalize', '{}', 3),
  ('pr-end-0001', 'c8d9e0f1-a2b3-4456-bcde-345678901234', 'end', 'end', '结束', NULL, NULL, 4)
ON DUPLICATE KEY UPDATE
  node_type = VALUES(node_type),
  node_name = VALUES(node_name),
  handler_key = VALUES(handler_key),
  config = VALUES(config),
  sort_order = VALUES(sort_order);

UPDATE ai_workflows
SET current_version_id = 'c8d9e0f1-a2b3-4456-bcde-345678901234',
    status = 'PUBLISHED',
    deleted_at = NULL
WHERE id = 'b7c8d9e0-f1a2-4345-abcd-234567890123';