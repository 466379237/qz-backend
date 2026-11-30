-- ============================================================
-- 迁移 237: 持仓做T对账工作流 stock_reconcile_v1
--   start → check(rule: holdingReconcileCheck) → end
--   纯规则、0 次大模型；handler 只读计算，结果由 service 落 stock_reconcile_checks。
--   幂等：workflow 用 ON DUPLICATE；版本 ON DUPLICATE；节点行先删后插。
-- ============================================================

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'stock_reconcile_v1', '持仓做T对账工作流',
        '校验：上一交易日快照数量 + 当日正T首腿买入 - 当日反T首腿卖出 = 最新持有数量，并输出完整性/实时性/异常检查项',
        'STOCK', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = 'STOCK',
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"check","nodeType":"rule","nodeName":"持仓对账校验","handlerKey":"holdingReconcileCheck","seq":2,"outputs":["result"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"check"},{"from":"check","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"check","nodeType":"rule","nodeName":"持仓对账校验","handlerKey":"holdingReconcileCheck","seq":2,"outputs":["result"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"check"},{"from":"check","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '持仓做T对账工作流 seed'
FROM ai_workflows w
WHERE w.workflow_key = 'stock_reconcile_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"check","nodeType":"rule","nodeName":"持仓对账校验","handlerKey":"holdingReconcileCheck","seq":2,"outputs":["result"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"check"},{"from":"check","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":0}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"check","nodeType":"rule","nodeName":"持仓对账校验","handlerKey":"holdingReconcileCheck","seq":2,"outputs":["result"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":3}],"edges":[{"from":"start","to":"check"},{"from":"check","to":"end"}],"limits":{"maxSteps":4,"maxLlmCalls":0}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

DELETE n FROM ai_workflow_nodes n
JOIN ai_workflow_versions v ON v.id = n.version_id
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_reconcile_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'check'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_reconcile_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'check', 'rule', '持仓对账校验', 'holdingReconcileCheck', 2, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_reconcile_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 3, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'stock_reconcile_v1' AND v.version_no = 1;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'stock_reconcile_v1' AND w.deleted_at IS NULL;
