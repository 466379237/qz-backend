-- ============================================================
-- 迁移脚本 196: 复盘逐股 review_stock_v1 批量内按证券类型分流（v2 发布）
-- 说明：
--   1) 结构：start → batch:rsBatch[ rsPrompt(rule) → rsBranch(branch)
--            → rsLlmStock(llm·股票) / rsLlmOther(llm·ETF/可转债) → rsItemOut(rule:echo) ]
--            → rsAggregate(rule) → end
--      分支按 item.type 判定：STOCK 走股票分支，其余（ETF/CB/未知）走默认边；
--      两条 LLM 分支各自独立，可在编辑器里把任一支改成固定智能体（选中后模型/温度/提示词由智能体决定）。
--   2) 为什么必须有 rsItemOut：批量容器只允许单出口（definition.ts validateBatchContainers），
--      两条 LLM 分支必须先汇合；echo 是已注册的「原样透传上游输出」handler，不新增后端能力，
--      聚合结果的单项形状与 v1（直接 llm 出口）完全一致。
--   3) 两个 llm 节点保留 modeFromItem/modeFromItem：引擎按每项 item.modeId/modelId 取智能体与模型，
--      不硬编码 ai_modes.id（不同环境 id 不同）。
--   4) limits.maxSteps 200 → 320：容器内每项由 2 步（提示词+LLM）变为 4 步（提示词+分支+LLM+汇合），
--      batchMaxItems=50 时 200 会触顶；maxLlmCalls/成本不变（每项仍只跑一条 LLM 分支）。
--   5) 会先删除本工作流的 DRAFT 版本：草稿是未发布的实验，且 version_no 会与本次 v2 冲突；
--      编辑器优先加载草稿，不清理会让新图看不见。
--   6) 幂等：全部 ON DUPLICATE KEY UPDATE；重复执行只刷新 v2 定义与节点行。
--   7) 不改 ai_workflows.enabled（灰度开关仍为 0），发布 ≠ 打开灰度。
-- ============================================================

-- ---------- 1) 清掉旧草稿（含摊平节点行） ----------
DELETE n FROM ai_workflow_nodes n
JOIN ai_workflow_versions v ON v.id = n.version_id
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND v.status = 'DRAFT';

DELETE v FROM ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND v.status = 'DRAFT';

-- ---------- 2) 插入/更新版本 v2（PUBLISHED） ----------
INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 2,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1,"position":{"x":40,"y":300}},{"nodeKey":"rsBatch","nodeType":"batch","nodeName":"持仓逐股复盘批次","seq":2,"outputs":["reviewStockResults"],"position":{"x":300,"y":300},"config":{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"rsPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"reviewStockPrompt","seq":3,"parentBatchKey":"rsBatch","inputs":{"prompt":"item.prompt"},"config":{},"position":{"x":560,"y":300}},{"nodeKey":"rsBranch","nodeType":"branch","nodeName":"证券类型分流","seq":4,"parentBatchKey":"rsBatch","position":{"x":820,"y":300}},{"nodeKey":"rsLlmStock","nodeType":"llm","nodeName":"股票逐股复盘","seq":5,"parentBatchKey":"rsBatch","position":{"x":1080,"y":180},"config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsLlmOther","nodeType":"llm","nodeName":"ETF/可转债逐股复盘","seq":6,"parentBatchKey":"rsBatch","position":{"x":1080,"y":420},"config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsItemOut","nodeType":"rule","nodeName":"逐项结果透传","handlerKey":"echo","seq":7,"parentBatchKey":"rsBatch","config":{},"position":{"x":1340,"y":300}},{"nodeKey":"rsAggregate","nodeType":"rule","nodeName":"逐股结果对齐","handlerKey":"reviewStockAggregate","seq":8,"outputs":["reviewStockAggregate"],"inputs":{"results":"vars.reviewStockResults","items":"input.items","summary":"input.summary"},"config":{},"position":{"x":1600,"y":300}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9,"position":{"x":1860,"y":300}}],"edges":[{"from":"start","to":"rsBatch"},{"from":"rsBatch","to":"rsPrompt"},{"from":"rsPrompt","to":"rsBranch"},{"from":"rsBranch","to":"rsLlmStock","edgeKey":"rsBranch->rsLlmStock","label":"股票","conditionKey":"var.equals","conditionArgs":{"source":"item.type","value":"STOCK"},"priority":1},{"from":"rsBranch","to":"rsLlmOther","edgeKey":"rsBranch->rsLlmOther","label":"ETF/可转债","isDefault":true,"priority":2},{"from":"rsLlmStock","to":"rsItemOut"},{"from":"rsLlmOther","to":"rsItemOut"},{"from":"rsItemOut","to":"rsAggregate"},{"from":"rsAggregate","to":"end"}],"limits":{"maxSteps":320,"maxLlmCalls":320,"maxCostYuan":3,"maxConcurrency":2,"batchMaxItems":50}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1,"position":{"x":40,"y":300}},{"nodeKey":"rsBatch","nodeType":"batch","nodeName":"持仓逐股复盘批次","seq":2,"outputs":["reviewStockResults"],"position":{"x":300,"y":300},"config":{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"rsPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"reviewStockPrompt","seq":3,"parentBatchKey":"rsBatch","inputs":{"prompt":"item.prompt"},"config":{},"position":{"x":560,"y":300}},{"nodeKey":"rsBranch","nodeType":"branch","nodeName":"证券类型分流","seq":4,"parentBatchKey":"rsBatch","position":{"x":820,"y":300}},{"nodeKey":"rsLlmStock","nodeType":"llm","nodeName":"股票逐股复盘","seq":5,"parentBatchKey":"rsBatch","position":{"x":1080,"y":180},"config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsLlmOther","nodeType":"llm","nodeName":"ETF/可转债逐股复盘","seq":6,"parentBatchKey":"rsBatch","position":{"x":1080,"y":420},"config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsItemOut","nodeType":"rule","nodeName":"逐项结果透传","handlerKey":"echo","seq":7,"parentBatchKey":"rsBatch","config":{},"position":{"x":1340,"y":300}},{"nodeKey":"rsAggregate","nodeType":"rule","nodeName":"逐股结果对齐","handlerKey":"reviewStockAggregate","seq":8,"outputs":["reviewStockAggregate"],"inputs":{"results":"vars.reviewStockResults","items":"input.items","summary":"input.summary"},"config":{},"position":{"x":1600,"y":300}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9,"position":{"x":1860,"y":300}}],"edges":[{"from":"start","to":"rsBatch"},{"from":"rsBatch","to":"rsPrompt"},{"from":"rsPrompt","to":"rsBranch"},{"from":"rsBranch","to":"rsLlmStock","edgeKey":"rsBranch->rsLlmStock","label":"股票","conditionKey":"var.equals","conditionArgs":{"source":"item.type","value":"STOCK"},"priority":1},{"from":"rsBranch","to":"rsLlmOther","edgeKey":"rsBranch->rsLlmOther","label":"ETF/可转债","isDefault":true,"priority":2},{"from":"rsLlmStock","to":"rsItemOut"},{"from":"rsLlmOther","to":"rsItemOut"},{"from":"rsItemOut","to":"rsAggregate"},{"from":"rsAggregate","to":"end"}],"limits":{"maxSteps":320,"maxLlmCalls":320,"maxCostYuan":3,"maxConcurrency":2,"batchMaxItems":50}}', 256),
       'PUBLISHED', NOW(), NULL, 'M3 复盘逐股：批量内按证券类型分流（v2）'
FROM ai_workflows w
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1,"position":{"x":40,"y":300}},{"nodeKey":"rsBatch","nodeType":"batch","nodeName":"持仓逐股复盘批次","seq":2,"outputs":["reviewStockResults"],"position":{"x":300,"y":300},"config":{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"rsPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"reviewStockPrompt","seq":3,"parentBatchKey":"rsBatch","inputs":{"prompt":"item.prompt"},"config":{},"position":{"x":560,"y":300}},{"nodeKey":"rsBranch","nodeType":"branch","nodeName":"证券类型分流","seq":4,"parentBatchKey":"rsBatch","position":{"x":820,"y":300}},{"nodeKey":"rsLlmStock","nodeType":"llm","nodeName":"股票逐股复盘","seq":5,"parentBatchKey":"rsBatch","position":{"x":1080,"y":180},"config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsLlmOther","nodeType":"llm","nodeName":"ETF/可转债逐股复盘","seq":6,"parentBatchKey":"rsBatch","position":{"x":1080,"y":420},"config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsItemOut","nodeType":"rule","nodeName":"逐项结果透传","handlerKey":"echo","seq":7,"parentBatchKey":"rsBatch","config":{},"position":{"x":1340,"y":300}},{"nodeKey":"rsAggregate","nodeType":"rule","nodeName":"逐股结果对齐","handlerKey":"reviewStockAggregate","seq":8,"outputs":["reviewStockAggregate"],"inputs":{"results":"vars.reviewStockResults","items":"input.items","summary":"input.summary"},"config":{},"position":{"x":1600,"y":300}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9,"position":{"x":1860,"y":300}}],"edges":[{"from":"start","to":"rsBatch"},{"from":"rsBatch","to":"rsPrompt"},{"from":"rsPrompt","to":"rsBranch"},{"from":"rsBranch","to":"rsLlmStock","edgeKey":"rsBranch->rsLlmStock","label":"股票","conditionKey":"var.equals","conditionArgs":{"source":"item.type","value":"STOCK"},"priority":1},{"from":"rsBranch","to":"rsLlmOther","edgeKey":"rsBranch->rsLlmOther","label":"ETF/可转债","isDefault":true,"priority":2},{"from":"rsLlmStock","to":"rsItemOut"},{"from":"rsLlmOther","to":"rsItemOut"},{"from":"rsItemOut","to":"rsAggregate"},{"from":"rsAggregate","to":"end"}],"limits":{"maxSteps":320,"maxLlmCalls":320,"maxCostYuan":3,"maxConcurrency":2,"batchMaxItems":50}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1,"position":{"x":40,"y":300}},{"nodeKey":"rsBatch","nodeType":"batch","nodeName":"持仓逐股复盘批次","seq":2,"outputs":["reviewStockResults"],"position":{"x":300,"y":300},"config":{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"rsPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"reviewStockPrompt","seq":3,"parentBatchKey":"rsBatch","inputs":{"prompt":"item.prompt"},"config":{},"position":{"x":560,"y":300}},{"nodeKey":"rsBranch","nodeType":"branch","nodeName":"证券类型分流","seq":4,"parentBatchKey":"rsBatch","position":{"x":820,"y":300}},{"nodeKey":"rsLlmStock","nodeType":"llm","nodeName":"股票逐股复盘","seq":5,"parentBatchKey":"rsBatch","position":{"x":1080,"y":180},"config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsLlmOther","nodeType":"llm","nodeName":"ETF/可转债逐股复盘","seq":6,"parentBatchKey":"rsBatch","position":{"x":1080,"y":420},"config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsItemOut","nodeType":"rule","nodeName":"逐项结果透传","handlerKey":"echo","seq":7,"parentBatchKey":"rsBatch","config":{},"position":{"x":1340,"y":300}},{"nodeKey":"rsAggregate","nodeType":"rule","nodeName":"逐股结果对齐","handlerKey":"reviewStockAggregate","seq":8,"outputs":["reviewStockAggregate"],"inputs":{"results":"vars.reviewStockResults","items":"input.items","summary":"input.summary"},"config":{},"position":{"x":1600,"y":300}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9,"position":{"x":1860,"y":300}}],"edges":[{"from":"start","to":"rsBatch"},{"from":"rsBatch","to":"rsPrompt"},{"from":"rsPrompt","to":"rsBranch"},{"from":"rsBranch","to":"rsLlmStock","edgeKey":"rsBranch->rsLlmStock","label":"股票","conditionKey":"var.equals","conditionArgs":{"source":"item.type","value":"STOCK"},"priority":1},{"from":"rsBranch","to":"rsLlmOther","edgeKey":"rsBranch->rsLlmOther","label":"ETF/可转债","isDefault":true,"priority":2},{"from":"rsLlmStock","to":"rsItemOut"},{"from":"rsLlmOther","to":"rsItemOut"},{"from":"rsItemOut","to":"rsAggregate"},{"from":"rsAggregate","to":"end"}],"limits":{"maxSteps":320,"maxLlmCalls":320,"maxCostYuan":3,"maxConcurrency":2,"batchMaxItems":50}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  remark = VALUES(remark),
  deleted_at = NULL;

-- ---------- 3) 归档其它已发布版本（最多一个 PUBLISHED） ----------
UPDATE ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
SET v.status = 'ARCHIVED'
WHERE w.workflow_key = 'review_stock_v1' AND v.version_no <> 2 AND v.status = 'PUBLISHED';

-- ---------- 4) 回指当前生效版本（不动 enabled） ----------
UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 2
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.updated_at = NOW()
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL;

-- ---------- 5) 摊平节点行 ----------
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'rsBatch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'rsBatch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsBatch', 'batch', '持仓逐股复盘批次', NULL, 2, '{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}', 'rsPrompt'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'batch', node_name = '持仓逐股复盘批次', handler_key = NULL, seq = 2, config = '{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}', next_node_key = 'rsPrompt';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsPrompt', 'rule', '逐股提示词', 'reviewStockPrompt', 3, '{}', 'rsBranch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐股提示词', handler_key = 'reviewStockPrompt', seq = 3, config = '{}', next_node_key = 'rsBranch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsBranch', 'branch', '证券类型分流', NULL, 4, '{}', NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'branch', node_name = '证券类型分流', handler_key = NULL, seq = 4, config = '{}', next_node_key = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsLlmStock', 'llm', '股票逐股复盘', NULL, 5, '{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', 'rsItemOut'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '股票逐股复盘', handler_key = NULL, seq = 5, config = '{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', next_node_key = 'rsItemOut';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsLlmOther', 'llm', 'ETF/可转债逐股复盘', NULL, 6, '{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', 'rsItemOut'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = 'ETF/可转债逐股复盘', handler_key = NULL, seq = 6, config = '{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', next_node_key = 'rsItemOut';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsItemOut', 'rule', '逐项结果透传', 'echo', 7, '{}', 'rsAggregate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐项结果透传', handler_key = 'echo', seq = 7, config = '{}', next_node_key = 'rsAggregate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsAggregate', 'rule', '逐股结果对齐', 'reviewStockAggregate', 8, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐股结果对齐', handler_key = 'reviewStockAggregate', seq = 8, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 9, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 9, config = NULL, next_node_key = NULL;
