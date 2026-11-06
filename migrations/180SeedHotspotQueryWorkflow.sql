-- ============================================================
-- 迁移脚本 180: 热点风向查询工作流 hotspot_query_v1 + 写节点业务批次幂等表（M2 第 1 条）
-- 说明：
--   1) 链路：start → batch:stockBatch[stockPrompt(rule) → stockAnalyze(llm)] → aggregate(rule)
--            → writePool(写节点) → poolSummary(rule) → mainInput(rule) → mainLlm(llm)
--            → mainNormalize(rule) → finalize(rule) → end；
--   2) 切换边界只包住「逐股 LLM 短评 + 股池 upsert + 主查询 LLM」：
--      - 刷新快照（写 hotspots/*.json）、实时行情抓取、概念板块落库仍在 service；
--      - 逐股提示词由 service 预先拼好（用与 legacy 完全一致的行情字段），batch 只负责扇出；
--   3) 单股失败按 onItemError=continue：失败项在聚合结果里保留下标占位，
--      整体 run 为 PARTIAL，不会因为一只股票失败而整批作废；
--   4) 股池写入走写节点 write.stockpool.upsertFromHotspot（只 upsert，无 DELETE，与迁移前语义一致）；
--   5) 业务幂等：ai_workflow_write_claims(batch_key, node_key, write_key) 跨 run 唯一，
--      batch_key = hotspot_query_v1:{period}:{交易日}:{批次内容哈希}，
--      同交易日同批次重跑 → 全部 REPLAYED，股池行数与账本都不增长；
--   6) 灰度三键为「与」关系：总开关 AND 白名单 AND 本链路开关（ai_workflow_hotspot_query_enabled），
--      写开关 ai_workflow_hotspot_query_v1_write_enabled 默认 false，关闭时写节点只产 would_write 提案；
--   7) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE；sys_configs 冲突时不覆盖运营已改的 config_value。
--   8) 配额口径复核修正（2026-11-06，仍为同一 version）：
--      真实调用上界 = batchMaxItems(50) + 主查询(1) = 51，原 limits.maxLlmCalls=48 属低估，
--      调整为 52 并补 maxCostYuan=2；只改执行闸门，不改节点/边/变量契约，
--      且该链路尚未开灰度，因此不构成对既有 run 的破坏（历史 run 各自落库计数不受影响）。
-- ============================================================

-- 写节点业务批次幂等占位：与行级账本的区别是「跨 run 有效」（账本键含 run_id）
CREATE TABLE IF NOT EXISTS ai_workflow_write_claims (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  batch_key VARCHAR(128) NOT NULL,
  node_key VARCHAR(64) NOT NULL,
  write_key VARCHAR(128) NOT NULL,
  target_table VARCHAR(64) NOT NULL,
  run_id BIGINT NULL,
  action VARCHAR(16) NOT NULL COMMENT 'CREATED / UPDATED',
  row_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_claim_uuid (uuid),
  UNIQUE KEY uk_ai_wf_claim_batch_row (batch_key, node_key, write_key),
  KEY idx_ai_wf_claim_run (run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='AI 工作流写节点业务批次幂等占位（跨 run 有效）';

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_hotspot_query_enabled', 'false', '热点风向查询工作流开关（hotspot_query_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时走原 hotspot.service 逐股分析路径', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_hotspot_query_v1_write_enabled', 'false', '热点风向查询写开关（股池）', 'ai_workflow',
   'false=写节点只产 would_write 提案；true=允许落 stock_pool（仍需总开关、链路开关同时为开）', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'hotspot_query_v1', '热点风向查询（M2 单链路）',
        '逐股投资价值短评（batch 扇出 + 单只失败继续）→ 推荐聚合 → 股池 upsert 写节点 → 热点风向主查询',
        'HOTSPOT_QUERY', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"stockBatch","nodeType":"batch","nodeName":"逐股分析批次","seq":2,"outputs":["stockAnalyses"],"config":{"sourceVar":"input.stocks","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"stockPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"hotspotStockPrompt","seq":3,"parentBatchKey":"stockBatch","config":{}},{"nodeKey":"stockAnalyze","nodeType":"llm","nodeName":"逐股投资价值判断","seq":4,"parentBatchKey":"stockBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","systemPromptFromInput":"stockSystemPrompt","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"aggregate","nodeType":"rule","nodeName":"推荐聚合","handlerKey":"hotspotQueryAggregate","seq":5,"outputs":["hotspotAggregate"],"config":{}},{"nodeKey":"writePool","nodeType":"rule","nodeName":"股池写入","handlerKey":"write.stockpool.upsertFromHotspot","seq":6,"writeEffect":true,"inputs":{"items":"vars.hotspotAggregate.poolItems","batchKey":"vars.hotspotAggregate.poolBatchKey","note":"input.poolNote"},"config":{}},{"nodeKey":"poolSummary","nodeType":"rule","nodeName":"股池写入统计","handlerKey":"hotspotPoolSummary","seq":7,"outputs":["poolSync"],"config":{}},{"nodeKey":"mainInput","nodeType":"rule","nodeName":"主查询入参","handlerKey":"hotspotMainInput","seq":8,"config":{}},{"nodeKey":"mainLlm","nodeType":"llm","nodeName":"热点风向主查询","seq":9,"config":{"modeFromInput":"modeId","modelFromInput":"modelId"}},{"nodeKey":"mainNormalize","nodeType":"rule","nodeName":"主查询归一化","handlerKey":"hotspotQueryNormalize","seq":10,"config":{}},{"nodeKey":"finalize","nodeType":"rule","nodeName":"结果汇总","handlerKey":"hotspotQueryFinalize","seq":11,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":12}],"edges":[{"from":"start","to":"stockBatch"},{"from":"stockBatch","to":"stockPrompt"},{"from":"stockPrompt","to":"stockAnalyze"},{"from":"stockAnalyze","to":"aggregate"},{"from":"aggregate","to":"writePool"},{"from":"writePool","to":"poolSummary"},{"from":"poolSummary","to":"mainInput"},{"from":"mainInput","to":"mainLlm"},{"from":"mainLlm","to":"mainNormalize"},{"from":"mainNormalize","to":"finalize"},{"from":"finalize","to":"end"}],"limits":{"maxSteps":240,"maxLlmCalls":52,"maxConcurrency":4,"batchMaxItems":50,"maxCostYuan":2}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"stockBatch","nodeType":"batch","nodeName":"逐股分析批次","seq":2,"outputs":["stockAnalyses"],"config":{"sourceVar":"input.stocks","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"stockPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"hotspotStockPrompt","seq":3,"parentBatchKey":"stockBatch","config":{}},{"nodeKey":"stockAnalyze","nodeType":"llm","nodeName":"逐股投资价值判断","seq":4,"parentBatchKey":"stockBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","systemPromptFromInput":"stockSystemPrompt","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"aggregate","nodeType":"rule","nodeName":"推荐聚合","handlerKey":"hotspotQueryAggregate","seq":5,"outputs":["hotspotAggregate"],"config":{}},{"nodeKey":"writePool","nodeType":"rule","nodeName":"股池写入","handlerKey":"write.stockpool.upsertFromHotspot","seq":6,"writeEffect":true,"inputs":{"items":"vars.hotspotAggregate.poolItems","batchKey":"vars.hotspotAggregate.poolBatchKey","note":"input.poolNote"},"config":{}},{"nodeKey":"poolSummary","nodeType":"rule","nodeName":"股池写入统计","handlerKey":"hotspotPoolSummary","seq":7,"outputs":["poolSync"],"config":{}},{"nodeKey":"mainInput","nodeType":"rule","nodeName":"主查询入参","handlerKey":"hotspotMainInput","seq":8,"config":{}},{"nodeKey":"mainLlm","nodeType":"llm","nodeName":"热点风向主查询","seq":9,"config":{"modeFromInput":"modeId","modelFromInput":"modelId"}},{"nodeKey":"mainNormalize","nodeType":"rule","nodeName":"主查询归一化","handlerKey":"hotspotQueryNormalize","seq":10,"config":{}},{"nodeKey":"finalize","nodeType":"rule","nodeName":"结果汇总","handlerKey":"hotspotQueryFinalize","seq":11,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":12}],"edges":[{"from":"start","to":"stockBatch"},{"from":"stockBatch","to":"stockPrompt"},{"from":"stockPrompt","to":"stockAnalyze"},{"from":"stockAnalyze","to":"aggregate"},{"from":"aggregate","to":"writePool"},{"from":"writePool","to":"poolSummary"},{"from":"poolSummary","to":"mainInput"},{"from":"mainInput","to":"mainLlm"},{"from":"mainLlm","to":"mainNormalize"},{"from":"mainNormalize","to":"finalize"},{"from":"finalize","to":"end"}],"limits":{"maxSteps":240,"maxLlmCalls":52,"maxConcurrency":4,"batchMaxItems":50,"maxCostYuan":2}}', 256),
       'PUBLISHED', NOW(), NULL, 'M2 seed hotspot_query_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"stockBatch","nodeType":"batch","nodeName":"逐股分析批次","seq":2,"outputs":["stockAnalyses"],"config":{"sourceVar":"input.stocks","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"stockPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"hotspotStockPrompt","seq":3,"parentBatchKey":"stockBatch","config":{}},{"nodeKey":"stockAnalyze","nodeType":"llm","nodeName":"逐股投资价值判断","seq":4,"parentBatchKey":"stockBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","systemPromptFromInput":"stockSystemPrompt","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"aggregate","nodeType":"rule","nodeName":"推荐聚合","handlerKey":"hotspotQueryAggregate","seq":5,"outputs":["hotspotAggregate"],"config":{}},{"nodeKey":"writePool","nodeType":"rule","nodeName":"股池写入","handlerKey":"write.stockpool.upsertFromHotspot","seq":6,"writeEffect":true,"inputs":{"items":"vars.hotspotAggregate.poolItems","batchKey":"vars.hotspotAggregate.poolBatchKey","note":"input.poolNote"},"config":{}},{"nodeKey":"poolSummary","nodeType":"rule","nodeName":"股池写入统计","handlerKey":"hotspotPoolSummary","seq":7,"outputs":["poolSync"],"config":{}},{"nodeKey":"mainInput","nodeType":"rule","nodeName":"主查询入参","handlerKey":"hotspotMainInput","seq":8,"config":{}},{"nodeKey":"mainLlm","nodeType":"llm","nodeName":"热点风向主查询","seq":9,"config":{"modeFromInput":"modeId","modelFromInput":"modelId"}},{"nodeKey":"mainNormalize","nodeType":"rule","nodeName":"主查询归一化","handlerKey":"hotspotQueryNormalize","seq":10,"config":{}},{"nodeKey":"finalize","nodeType":"rule","nodeName":"结果汇总","handlerKey":"hotspotQueryFinalize","seq":11,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":12}],"edges":[{"from":"start","to":"stockBatch"},{"from":"stockBatch","to":"stockPrompt"},{"from":"stockPrompt","to":"stockAnalyze"},{"from":"stockAnalyze","to":"aggregate"},{"from":"aggregate","to":"writePool"},{"from":"writePool","to":"poolSummary"},{"from":"poolSummary","to":"mainInput"},{"from":"mainInput","to":"mainLlm"},{"from":"mainLlm","to":"mainNormalize"},{"from":"mainNormalize","to":"finalize"},{"from":"finalize","to":"end"}],"limits":{"maxSteps":240,"maxLlmCalls":52,"maxConcurrency":4,"batchMaxItems":50,"maxCostYuan":2}}',
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'stockBatch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'stockBatch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'stockBatch', 'batch', '逐股分析批次', NULL, 2, '{"sourceVar":"input.stocks","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}', 'stockPrompt'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'batch', node_name = '逐股分析批次', handler_key = NULL, seq = 2, config = '{"sourceVar":"input.stocks","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}', next_node_key = 'stockPrompt';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'stockPrompt', 'rule', '逐股提示词', 'hotspotStockPrompt', 3, '{}', 'stockAnalyze'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐股提示词', handler_key = 'hotspotStockPrompt', seq = 3, config = '{}', next_node_key = 'stockAnalyze';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'stockAnalyze', 'llm', '逐股投资价值判断', NULL, 4, '{"modeFromInput":"modeId","modelFromInput":"modelId","systemPromptFromInput":"stockSystemPrompt","skipSnapshotEnrich":true,"skillIds":[]}', 'aggregate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '逐股投资价值判断', handler_key = NULL, seq = 4, config = '{"modeFromInput":"modeId","modelFromInput":"modelId","systemPromptFromInput":"stockSystemPrompt","skipSnapshotEnrich":true,"skillIds":[]}', next_node_key = 'aggregate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'aggregate', 'rule', '推荐聚合', 'hotspotQueryAggregate', 5, '{}', 'writePool'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '推荐聚合', handler_key = 'hotspotQueryAggregate', seq = 5, config = '{}', next_node_key = 'writePool';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'writePool', 'rule', '股池写入', 'write.stockpool.upsertFromHotspot', 6, '{}', 'poolSummary'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '股池写入', handler_key = 'write.stockpool.upsertFromHotspot', seq = 6, config = '{}', next_node_key = 'poolSummary';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'poolSummary', 'rule', '股池写入统计', 'hotspotPoolSummary', 7, '{}', 'mainInput'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '股池写入统计', handler_key = 'hotspotPoolSummary', seq = 7, config = '{}', next_node_key = 'mainInput';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'mainInput', 'rule', '主查询入参', 'hotspotMainInput', 8, '{}', 'mainLlm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '主查询入参', handler_key = 'hotspotMainInput', seq = 8, config = '{}', next_node_key = 'mainLlm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'mainLlm', 'llm', '热点风向主查询', NULL, 9, '{"modeFromInput":"modeId","modelFromInput":"modelId"}', 'mainNormalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '热点风向主查询', handler_key = NULL, seq = 9, config = '{"modeFromInput":"modeId","modelFromInput":"modelId"}', next_node_key = 'mainNormalize';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'mainNormalize', 'rule', '主查询归一化', 'hotspotQueryNormalize', 10, '{}', 'finalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '主查询归一化', handler_key = 'hotspotQueryNormalize', seq = 10, config = '{}', next_node_key = 'finalize';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'finalize', 'rule', '结果汇总', 'hotspotQueryFinalize', 11, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '结果汇总', handler_key = 'hotspotQueryFinalize', seq = 11, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 12, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 12, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'hotspot_query_v1' AND w.deleted_at IS NULL;
