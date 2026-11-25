﻿-- ============================================================
-- 迁移 231: 主动ETF持仓采集工作流 review_active_etf_v1
--   链路：start
--         → raBuild(rule:reviewActiveEtfBuildContext，识别股池主动ETF，写 vars)
--         → raBatch(batch，sourceVar=vars.activeEtfTargets，onItemError=continue)
--             → raFetch(rule:reviewActiveEtfFetchHoldings，逐只拉取持仓并对比上一期)
--         → raAggregate(rule:reviewActiveEtfAggregate，去重/行业/占比汇总)
--         → end
--   说明：
--     1) 全链路无 llm 节点，limits.maxLlmCalls / maxCostYuan 置 null（继承全局，不触发 LLM 配额预检；
--     2) 工作流只读不写库：快照落库与 review_records.active_etf_check 由
--        activeEtf.provider 在 runWorkflow 返回后统一写入；
--     3) 单只 ETF 失败由 batch onItemError=continue 承接，不中断其他 ETF；
--     4) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE。
-- ============================================================

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'review_active_etf_v1', '主动ETF持仓采集',
        '个人复盘第5环节：识别股池主动ETF → 逐只采集全部披露持仓 → 与上一期快照对比新增/删除 → 汇总去重与行业分布',
        'REVIEW_ACTIVE_ETF', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"raBuild","nodeType":"rule","nodeName":"识别主动ETF","handlerKey":"reviewActiveEtfBuildContext","seq":2,"outputs":["activeEtfTargets","activeEtfSkipped"],"config":{}},{"nodeKey":"raBatch","nodeType":"batch","nodeName":"逐只ETF采集持仓","seq":3,"outputs":["activeEtfResults"],"config":{"sourceVar":"vars.activeEtfTargets","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":100}},{"nodeKey":"raFetch","nodeType":"rule","nodeName":"拉取持仓并对比","handlerKey":"reviewActiveEtfFetchHoldings","seq":4,"parentBatchKey":"raBatch","inputs":{"item":"item"},"config":{}},{"nodeKey":"raAggregate","nodeType":"rule","nodeName":"汇总统计","handlerKey":"reviewActiveEtfAggregate","seq":5,"inputs":{"results":"vars.activeEtfResults","targets":"vars.activeEtfTargets","skipped":"vars.activeEtfSkipped"},"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"raBuild"},{"from":"raBuild","to":"raBatch"},{"from":"raBatch","to":"raFetch"},{"from":"raFetch","to":"raAggregate"},{"from":"raAggregate","to":"end"}],"limits":{"maxSteps":100,"maxLlmCalls":null,"maxCostYuan":null,"maxConcurrency":2,"batchMaxItems":100}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"raBuild","nodeType":"rule","nodeName":"识别主动ETF","handlerKey":"reviewActiveEtfBuildContext","seq":2,"outputs":["activeEtfTargets","activeEtfSkipped"],"config":{}},{"nodeKey":"raBatch","nodeType":"batch","nodeName":"逐只ETF采集持仓","seq":3,"outputs":["activeEtfResults"],"config":{"sourceVar":"vars.activeEtfTargets","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":100}},{"nodeKey":"raFetch","nodeType":"rule","nodeName":"拉取持仓并对比","handlerKey":"reviewActiveEtfFetchHoldings","seq":4,"parentBatchKey":"raBatch","inputs":{"item":"item"},"config":{}},{"nodeKey":"raAggregate","nodeType":"rule","nodeName":"汇总统计","handlerKey":"reviewActiveEtfAggregate","seq":5,"inputs":{"results":"vars.activeEtfResults","targets":"vars.activeEtfTargets","skipped":"vars.activeEtfSkipped"},"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"raBuild"},{"from":"raBuild","to":"raBatch"},{"from":"raBatch","to":"raFetch"},{"from":"raFetch","to":"raAggregate"},{"from":"raAggregate","to":"end"}],"limits":{"maxSteps":100,"maxLlmCalls":null,"maxCostYuan":null,"maxConcurrency":2,"batchMaxItems":100}}', 256),
       'PUBLISHED', NOW(), NULL, 'seed review_active_etf_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'review_active_etf_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"raBuild","nodeType":"rule","nodeName":"识别主动ETF","handlerKey":"reviewActiveEtfBuildContext","seq":2,"outputs":["activeEtfTargets","activeEtfSkipped"],"config":{}},{"nodeKey":"raBatch","nodeType":"batch","nodeName":"逐只ETF采集持仓","seq":3,"outputs":["activeEtfResults"],"config":{"sourceVar":"vars.activeEtfTargets","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":100}},{"nodeKey":"raFetch","nodeType":"rule","nodeName":"拉取持仓并对比","handlerKey":"reviewActiveEtfFetchHoldings","seq":4,"parentBatchKey":"raBatch","inputs":{"item":"item"},"config":{}},{"nodeKey":"raAggregate","nodeType":"rule","nodeName":"汇总统计","handlerKey":"reviewActiveEtfAggregate","seq":5,"inputs":{"results":"vars.activeEtfResults","targets":"vars.activeEtfTargets","skipped":"vars.activeEtfSkipped"},"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"raBuild"},{"from":"raBuild","to":"raBatch"},{"from":"raBatch","to":"raFetch"},{"from":"raFetch","to":"raAggregate"},{"from":"raAggregate","to":"end"}],"limits":{"maxSteps":100,"maxLlmCalls":null,"maxCostYuan":null,"maxConcurrency":2,"batchMaxItems":100}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"raBuild","nodeType":"rule","nodeName":"识别主动ETF","handlerKey":"reviewActiveEtfBuildContext","seq":2,"outputs":["activeEtfTargets","activeEtfSkipped"],"config":{}},{"nodeKey":"raBatch","nodeType":"batch","nodeName":"逐只ETF采集持仓","seq":3,"outputs":["activeEtfResults"],"config":{"sourceVar":"vars.activeEtfTargets","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":100}},{"nodeKey":"raFetch","nodeType":"rule","nodeName":"拉取持仓并对比","handlerKey":"reviewActiveEtfFetchHoldings","seq":4,"parentBatchKey":"raBatch","inputs":{"item":"item"},"config":{}},{"nodeKey":"raAggregate","nodeType":"rule","nodeName":"汇总统计","handlerKey":"reviewActiveEtfAggregate","seq":5,"inputs":{"results":"vars.activeEtfResults","targets":"vars.activeEtfTargets","skipped":"vars.activeEtfSkipped"},"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"raBuild"},{"from":"raBuild","to":"raBatch"},{"from":"raBatch","to":"raFetch"},{"from":"raFetch","to":"raAggregate"},{"from":"raAggregate","to":"end"}],"limits":{"maxSteps":100,"maxLlmCalls":null,"maxCostYuan":null,"maxConcurrency":2,"batchMaxItems":100}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'raBuild'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_active_etf_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'raBuild';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'raBuild', 'rule', '识别主动ETF', 'reviewActiveEtfBuildContext', 2, '{}', 'raBatch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_active_etf_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '识别主动ETF', handler_key = 'reviewActiveEtfBuildContext', seq = 2, config = '{}', next_node_key = 'raBatch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'raBatch', 'batch', '逐只ETF采集持仓', NULL, 3, '{"sourceVar":"vars.activeEtfTargets","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":100}', 'raFetch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_active_etf_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'batch', node_name = '逐只ETF采集持仓', handler_key = NULL, seq = 3, config = '{"sourceVar":"vars.activeEtfTargets","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":100}', next_node_key = 'raFetch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'raFetch', 'rule', '拉取持仓并对比', 'reviewActiveEtfFetchHoldings', 4, '{}', 'raAggregate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_active_etf_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '拉取持仓并对比', handler_key = 'reviewActiveEtfFetchHoldings', seq = 4, config = '{}', next_node_key = 'raAggregate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'raAggregate', 'rule', '汇总统计', 'reviewActiveEtfAggregate', 5, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_active_etf_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '汇总统计', handler_key = 'reviewActiveEtfAggregate', seq = 5, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 6, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_active_etf_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 6, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'review_active_etf_v1' AND w.deleted_at IS NULL;
