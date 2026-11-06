-- ============================================================
-- 迁移脚本 182: 关注股购入检查工作流 watchlist_purchase_v1（M2 第 2 条）
-- 说明：
--   1) 链路：start → batch:watchBatch[watchPrompt(rule) → watchLlm(llm)]
--            → watchAggregate(rule) → end；
--      这是 1+N 链路：N = 本次复盘候选关注股数量（实测 15~29，历史单日跨用户峰值 45）；
--      每项 1 次 LLM，本链路不含聚合 LLM，因此 maxLlmCalls 直接按 N 配 48（JSON 内联条目上限）。
--   2) 切换边界只包住「逐只 LLM 购入判断」：
--      - 实时行情、股东户数、融资融券、战法权威快照、多维智库增强三维度等前置取数
--        全部留在 review.provider 逐项预构建（与 legacy 同一函数），batch 只负责扇出；
--      - 写库（review_records.watchlist_purchase_check / watchlist 计分与退出 / strategy_indicator_directions）
--        也留在 service：写节点注册表当前只有 write.stockpool.upsertFromHotspot，
--        覆盖不了本链路语义，因此本工作流保持只读，不新开 SQL 通道、不搬写库。
--   3) 单只失败按 onItemError=continue：失败项在聚合结果里保留下标占位（哪只、什么错），
--      整体 run 为 PARTIAL，不会因为一只股票失败而整批作废。
--   4) 灰度三键为「与」关系：总开关 AND 白名单 AND 本链路开关（ai_workflow_watchlist_purchase_enabled），
--      默认 false；关闭时走原 review.provider 串行路径。
--   5) 配额：limits.maxLlmCalls=48 / batchMaxItems=48 / maxSteps=160，
--      调用方另传 expectedLlmCalls=本次真实 N，预检不足时 0 次调用直接 QUOTA_PREFLIGHT_EXCEEDED。
--   6) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE；sys_configs 冲突时不覆盖运营已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_watchlist_purchase_enabled', 'false', '关注股购入检查工作流开关（watchlist_purchase_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时走原 review.provider 串行路径', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'watchlist_purchase_v1', '关注股购入检查（M2 单链路）',
        '候选关注股逐只购入判断（batch 扇出 + 单只失败继续）→ 结果对齐聚合；取数与落库仍在 service',
        'WATCHLIST_PURCHASE', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"watchBatch","nodeType":"batch","nodeName":"关注股逐只检查批次","seq":2,"outputs":["watchResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}},{"nodeKey":"watchPrompt","nodeType":"rule","nodeName":"逐只提示词","handlerKey":"watchlistPurchasePrompt","seq":3,"parentBatchKey":"watchBatch","config":{}},{"nodeKey":"watchLlm","nodeType":"llm","nodeName":"逐只购入判断","seq":4,"parentBatchKey":"watchBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"watchAggregate","nodeType":"rule","nodeName":"逐只结果对齐","handlerKey":"watchlistPurchaseAggregate","seq":5,"outputs":["watchAggregate"],"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"watchBatch"},{"from":"watchBatch","to":"watchPrompt"},{"from":"watchPrompt","to":"watchLlm"},{"from":"watchLlm","to":"watchAggregate"},{"from":"watchAggregate","to":"end"}],"limits":{"maxSteps":160,"maxLlmCalls":48,"maxConcurrency":4,"batchMaxItems":48}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"watchBatch","nodeType":"batch","nodeName":"关注股逐只检查批次","seq":2,"outputs":["watchResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}},{"nodeKey":"watchPrompt","nodeType":"rule","nodeName":"逐只提示词","handlerKey":"watchlistPurchasePrompt","seq":3,"parentBatchKey":"watchBatch","config":{}},{"nodeKey":"watchLlm","nodeType":"llm","nodeName":"逐只购入判断","seq":4,"parentBatchKey":"watchBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"watchAggregate","nodeType":"rule","nodeName":"逐只结果对齐","handlerKey":"watchlistPurchaseAggregate","seq":5,"outputs":["watchAggregate"],"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"watchBatch"},{"from":"watchBatch","to":"watchPrompt"},{"from":"watchPrompt","to":"watchLlm"},{"from":"watchLlm","to":"watchAggregate"},{"from":"watchAggregate","to":"end"}],"limits":{"maxSteps":160,"maxLlmCalls":48,"maxConcurrency":4,"batchMaxItems":48}}', 256),
       'PUBLISHED', NOW(), NULL, 'M2 seed watchlist_purchase_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'watchlist_purchase_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"watchBatch","nodeType":"batch","nodeName":"关注股逐只检查批次","seq":2,"outputs":["watchResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}},{"nodeKey":"watchPrompt","nodeType":"rule","nodeName":"逐只提示词","handlerKey":"watchlistPurchasePrompt","seq":3,"parentBatchKey":"watchBatch","config":{}},{"nodeKey":"watchLlm","nodeType":"llm","nodeName":"逐只购入判断","seq":4,"parentBatchKey":"watchBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"watchAggregate","nodeType":"rule","nodeName":"逐只结果对齐","handlerKey":"watchlistPurchaseAggregate","seq":5,"outputs":["watchAggregate"],"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"watchBatch"},{"from":"watchBatch","to":"watchPrompt"},{"from":"watchPrompt","to":"watchLlm"},{"from":"watchLlm","to":"watchAggregate"},{"from":"watchAggregate","to":"end"}],"limits":{"maxSteps":160,"maxLlmCalls":48,"maxConcurrency":4,"batchMaxItems":48}}',
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'watchBatch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'watchlist_purchase_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'watchBatch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'watchBatch', 'batch', '关注股逐只检查批次', NULL, 2, '{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}', 'watchPrompt'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'watchlist_purchase_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'batch', node_name = '关注股逐只检查批次', handler_key = NULL, seq = 2, config = '{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}', next_node_key = 'watchPrompt';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'watchPrompt', 'rule', '逐只提示词', 'watchlistPurchasePrompt', 3, '{}', 'watchLlm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'watchlist_purchase_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐只提示词', handler_key = 'watchlistPurchasePrompt', seq = 3, config = '{}', next_node_key = 'watchLlm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'watchLlm', 'llm', '逐只购入判断', NULL, 4, '{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', 'watchAggregate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'watchlist_purchase_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '逐只购入判断', handler_key = NULL, seq = 4, config = '{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', next_node_key = 'watchAggregate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'watchAggregate', 'rule', '逐只结果对齐', 'watchlistPurchaseAggregate', 5, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'watchlist_purchase_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐只结果对齐', handler_key = 'watchlistPurchaseAggregate', seq = 5, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 6, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'watchlist_purchase_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 6, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'watchlist_purchase_v1' AND w.deleted_at IS NULL;
