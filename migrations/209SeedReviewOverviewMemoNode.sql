-- ============================================================
-- 迁移脚本 209: 复盘总览新增「备忘录上下文」节点（review_overview_v1 v2 发布）
-- 说明：
--   1) 链路：start → roBuildContext(rule) → roMemoContext(rule) → roLlm(llm)
--            → roNormalize(rule) → end；
--   2) roMemoContext 只做「提示词 + 本次相关备忘」拼装，不取数、不写库；
--      相关性筛选在 memos.service.listRelevantForReview（与 legacy 共用格式化函数）；
--   3) 会先删除本工作流的 DRAFT 版本：草稿是未发布的实验，且 version_no 会与本次 v2 冲突；
--   4) 不改 ai_workflows.enabled（灰度开关保持原值），发布 ≠ 打开灰度；
--   5) 幂等：版本/节点全部 ON DUPLICATE KEY UPDATE，重复执行只刷新 v2 定义与节点行；
--   6) 定义 JSON 直接内联（与 196 同口径），避免 SET @变量 在 prepared statement 协议下不可用。
-- ============================================================

-- ---------- 1) 清掉旧草稿（含摊平节点行） ----------
DELETE n FROM ai_workflow_nodes n
JOIN ai_workflow_versions v ON v.id = n.version_id
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND v.status = 'DRAFT';

DELETE v FROM ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND v.status = 'DRAFT';

-- ---------- 2) 插入/更新版本 v2（PUBLISHED） ----------
INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 2,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"roBuildContext","nodeType":"rule","nodeName":"总览上下文校验","handlerKey":"reviewOverviewBuildContext","seq":2,"config":{}},{"nodeKey":"roMemoContext","nodeType":"rule","nodeName":"备忘录上下文","handlerKey":"reviewMemoContext","seq":3,"config":{}},{"nodeKey":"roLlm","nodeType":"llm","nodeName":"复盘总览","seq":4,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"roNormalize","nodeType":"rule","nodeName":"总览结果归一化","handlerKey":"reviewOverviewNormalize","seq":5,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"roBuildContext"},{"from":"roBuildContext","to":"roMemoContext"},{"from":"roMemoContext","to":"roLlm"},{"from":"roLlm","to":"roNormalize"},{"from":"roNormalize","to":"end"}],"limits":{"maxSteps":10,"maxLlmCalls":6,"maxCostYuan":0.5,"maxConcurrency":1,"batchMaxItems":1}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"roBuildContext","nodeType":"rule","nodeName":"总览上下文校验","handlerKey":"reviewOverviewBuildContext","seq":2,"config":{}},{"nodeKey":"roMemoContext","nodeType":"rule","nodeName":"备忘录上下文","handlerKey":"reviewMemoContext","seq":3,"config":{}},{"nodeKey":"roLlm","nodeType":"llm","nodeName":"复盘总览","seq":4,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"roNormalize","nodeType":"rule","nodeName":"总览结果归一化","handlerKey":"reviewOverviewNormalize","seq":5,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"roBuildContext"},{"from":"roBuildContext","to":"roMemoContext"},{"from":"roMemoContext","to":"roLlm"},{"from":"roLlm","to":"roNormalize"},{"from":"roNormalize","to":"end"}],"limits":{"maxSteps":10,"maxLlmCalls":6,"maxCostYuan":0.5,"maxConcurrency":1,"batchMaxItems":1}}', 256),
       'PUBLISHED', NOW(), NULL, 'M4 复盘总览：新增备忘录上下文节点（v2）'
FROM ai_workflows w
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"roBuildContext","nodeType":"rule","nodeName":"总览上下文校验","handlerKey":"reviewOverviewBuildContext","seq":2,"config":{}},{"nodeKey":"roMemoContext","nodeType":"rule","nodeName":"备忘录上下文","handlerKey":"reviewMemoContext","seq":3,"config":{}},{"nodeKey":"roLlm","nodeType":"llm","nodeName":"复盘总览","seq":4,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"roNormalize","nodeType":"rule","nodeName":"总览结果归一化","handlerKey":"reviewOverviewNormalize","seq":5,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"roBuildContext"},{"from":"roBuildContext","to":"roMemoContext"},{"from":"roMemoContext","to":"roLlm"},{"from":"roLlm","to":"roNormalize"},{"from":"roNormalize","to":"end"}],"limits":{"maxSteps":10,"maxLlmCalls":6,"maxCostYuan":0.5,"maxConcurrency":1,"batchMaxItems":1}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"roBuildContext","nodeType":"rule","nodeName":"总览上下文校验","handlerKey":"reviewOverviewBuildContext","seq":2,"config":{}},{"nodeKey":"roMemoContext","nodeType":"rule","nodeName":"备忘录上下文","handlerKey":"reviewMemoContext","seq":3,"config":{}},{"nodeKey":"roLlm","nodeType":"llm","nodeName":"复盘总览","seq":4,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"roNormalize","nodeType":"rule","nodeName":"总览结果归一化","handlerKey":"reviewOverviewNormalize","seq":5,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"roBuildContext"},{"from":"roBuildContext","to":"roMemoContext"},{"from":"roMemoContext","to":"roLlm"},{"from":"roLlm","to":"roNormalize"},{"from":"roNormalize","to":"end"}],"limits":{"maxSteps":10,"maxLlmCalls":6,"maxCostYuan":0.5,"maxConcurrency":1,"batchMaxItems":1}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  remark = VALUES(remark),
  deleted_at = NULL;

-- ---------- 3) 归档其它已发布版本（最多一个 PUBLISHED） ----------
UPDATE ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
SET v.status = 'ARCHIVED'
WHERE w.workflow_key = 'review_overview_v1' AND v.version_no <> 2 AND v.status = 'PUBLISHED';

-- ---------- 4) 回指当前生效版本（不动 enabled） ----------
UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 2
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.updated_at = NOW()
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL;

-- ---------- 5) 摊平节点行 ----------
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'roBuildContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'roBuildContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'roBuildContext', 'rule', '总览上下文校验', 'reviewOverviewBuildContext', 2, '{}', 'roMemoContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '总览上下文校验', handler_key = 'reviewOverviewBuildContext', seq = 2, config = '{}', next_node_key = 'roMemoContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'roMemoContext', 'rule', '备忘录上下文', 'reviewMemoContext', 3, '{}', 'roLlm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '备忘录上下文', handler_key = 'reviewMemoContext', seq = 3, config = '{}', next_node_key = 'roLlm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'roLlm', 'llm', '复盘总览', NULL, 4, '{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', 'roNormalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '复盘总览', handler_key = NULL, seq = 4, config = '{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', next_node_key = 'roNormalize';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'roNormalize', 'rule', '总览结果归一化', 'reviewOverviewNormalize', 5, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '总览结果归一化', handler_key = 'reviewOverviewNormalize', seq = 5, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 6, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 6, config = NULL, next_node_key = NULL;
