-- ============================================================
-- 迁移脚本 183: 渠道商持仓检查工作流 channel_holding_v1（M2 第 3 条）
-- 说明：
--   1) 链路：start → batch:chBatch[chPrompt(rule) → chLlm(llm)]
--            → chAggregate(rule) → end；
--      这是 1+N 链路：N = 当前启用渠道商下未删除的推荐股票数（实测单用户 6~18，
--      历史单日跨用户峰值 44）；每项 1 次 LLM，本链路不含聚合 LLM，
--      因此 maxLlmCalls 直接按 N 配 48（JSON 内联条目上限）。
--   2) 切换边界只包住「逐只 LLM 持仓判断」：
--      - 实时行情、股东户数、融资融券、战法权威快照、多维智库增强三维度等前置取数
--        全部留在 review.provider 逐项预构建（与 legacy 同一函数），batch 只负责扇出；
--      - 写库（review_records.channel_holding_check / strategy_indicator_directions /
--        stock_ma_diff_history）也留在 service：写节点注册表当前只有
--        write.stockpool.upsertFromHotspot，覆盖不了本链路语义，
--        因此本工作流保持只读，不新开 SQL 通道、不搬写库。
--   3) 单只失败按 onItemError=continue：失败项在聚合结果里保留下标占位（哪只、什么错），
--      整体 run 为 PARTIAL；聚合节点额外输出结构化失败类别（LLM_CALL / QUOTA_BLOCKED /
--      INVALID_DEFINITION），取数失败（DATA_FETCH）由 service 在扇出前标注。
--   4) 灰度三键为「与」关系：总开关 AND 白名单 AND 本链路开关（ai_workflow_channel_holding_enabled），
--      默认 false；关闭时走原 review.provider 串行路径。
--   5) 配额：limits.maxLlmCalls=48 / batchMaxItems=48 / maxSteps=160，
--      调用方另传 expectedLlmCalls=本次真实可扇出 N，预检不足时 0 次调用直接 QUOTA_PREFLIGHT_EXCEEDED。
--   6) llm 节点支持 modelFromItem=modelId（按项覆盖模型，缺省回落 run 级 modelId），
--      用于逐项灰度/故障演练；正常运行时每项与 run 级模型一致。
--   7) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE；sys_configs 冲突时不覆盖运营已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_channel_holding_enabled', 'false', '渠道商持仓检查工作流开关（channel_holding_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时走原 review.provider 串行路径', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'channel_holding_v1', '渠道商持仓检查（M2 单链路）',
        '渠道商推荐股票逐只持仓判断（batch 扇出 + 单只失败继续）→ 结果对齐聚合；取数与落库仍在 service',
        'CHANNEL_HOLDING', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"chBatch","nodeType":"batch","nodeName":"渠道商股票逐只检查批次","seq":2,"outputs":["chResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}},{"nodeKey":"chPrompt","nodeType":"rule","nodeName":"逐只提示词","handlerKey":"channelHoldingPrompt","seq":3,"parentBatchKey":"chBatch","config":{}},{"nodeKey":"chLlm","nodeType":"llm","nodeName":"逐只持仓判断","seq":4,"parentBatchKey":"chBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"chAggregate","nodeType":"rule","nodeName":"逐只结果对齐","handlerKey":"channelHoldingAggregate","seq":5,"outputs":["chAggregate"],"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"chBatch"},{"from":"chBatch","to":"chPrompt"},{"from":"chPrompt","to":"chLlm"},{"from":"chLlm","to":"chAggregate"},{"from":"chAggregate","to":"end"}],"limits":{"maxSteps":160,"maxLlmCalls":48,"maxConcurrency":4,"batchMaxItems":48}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"chBatch","nodeType":"batch","nodeName":"渠道商股票逐只检查批次","seq":2,"outputs":["chResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}},{"nodeKey":"chPrompt","nodeType":"rule","nodeName":"逐只提示词","handlerKey":"channelHoldingPrompt","seq":3,"parentBatchKey":"chBatch","config":{}},{"nodeKey":"chLlm","nodeType":"llm","nodeName":"逐只持仓判断","seq":4,"parentBatchKey":"chBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"chAggregate","nodeType":"rule","nodeName":"逐只结果对齐","handlerKey":"channelHoldingAggregate","seq":5,"outputs":["chAggregate"],"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"chBatch"},{"from":"chBatch","to":"chPrompt"},{"from":"chPrompt","to":"chLlm"},{"from":"chLlm","to":"chAggregate"},{"from":"chAggregate","to":"end"}],"limits":{"maxSteps":160,"maxLlmCalls":48,"maxConcurrency":4,"batchMaxItems":48}}', 256),
       'PUBLISHED', NOW(), NULL, 'M2 seed channel_holding_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'channel_holding_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"chBatch","nodeType":"batch","nodeName":"渠道商股票逐只检查批次","seq":2,"outputs":["chResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}},{"nodeKey":"chPrompt","nodeType":"rule","nodeName":"逐只提示词","handlerKey":"channelHoldingPrompt","seq":3,"parentBatchKey":"chBatch","config":{}},{"nodeKey":"chLlm","nodeType":"llm","nodeName":"逐只持仓判断","seq":4,"parentBatchKey":"chBatch","config":{"modeFromInput":"modeId","modelFromInput":"modelId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"chAggregate","nodeType":"rule","nodeName":"逐只结果对齐","handlerKey":"channelHoldingAggregate","seq":5,"outputs":["chAggregate"],"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"chBatch"},{"from":"chBatch","to":"chPrompt"},{"from":"chPrompt","to":"chLlm"},{"from":"chLlm","to":"chAggregate"},{"from":"chAggregate","to":"end"}],"limits":{"maxSteps":160,"maxLlmCalls":48,"maxConcurrency":4,"batchMaxItems":48}}',
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'chBatch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_holding_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'chBatch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'chBatch', 'batch', '渠道商股票逐只检查批次', NULL, 2, '{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}', 'chPrompt'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_holding_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'batch', node_name = '渠道商股票逐只检查批次', handler_key = NULL, seq = 2, config = '{"sourceVar":"input.items","itemVar":"item","concurrency":4,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":48}', next_node_key = 'chPrompt';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'chPrompt', 'rule', '逐只提示词', 'channelHoldingPrompt', 3, '{}', 'chLlm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_holding_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐只提示词', handler_key = 'channelHoldingPrompt', seq = 3, config = '{}', next_node_key = 'chLlm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'chLlm', 'llm', '逐只持仓判断', NULL, 4, '{"modeFromInput":"modeId","modelFromInput":"modelId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', 'chAggregate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_holding_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '逐只持仓判断', handler_key = NULL, seq = 4, config = '{"modeFromInput":"modeId","modelFromInput":"modelId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', next_node_key = 'chAggregate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'chAggregate', 'rule', '逐只结果对齐', 'channelHoldingAggregate', 5, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_holding_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐只结果对齐', handler_key = 'channelHoldingAggregate', seq = 5, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 6, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'channel_holding_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 6, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'channel_holding_v1' AND w.deleted_at IS NULL;
