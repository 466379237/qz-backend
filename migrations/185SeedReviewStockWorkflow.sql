-- ============================================================
-- 迁移脚本 185: 复盘逐股工作流 review_stock_v1（M3 第 2 条）
-- 说明：
--   1) 链路：start → batch:rsBatch[rsPrompt(rule) → rsLlm(llm)]
--            → rsAggregate(rule) → end；
--      N = 本次复盘待复盘的持仓行数（跳过已有 aiAnalysis 的续跑项），
--      实测 min 1 / max 20 / avg 10.22（171 次复盘 / 1747 行），近期单次 8~14。
--   2) 每项 1 个 llm 节点；复盘模式（STOCK=4 / ETF=12 / CB=13）均为 multi_agent 4 角色 + 1 次汇总，
--      即每项真实 5 次调用，因此 maxLlmCalls 按「50 项 × 5 = 250」的真实下限再留 ~28% 重试余量配 320，
--      batchMaxItems=50；调用方另传 expectedLlmCalls = Σ 各项模式的真实系数之和，预检不足时 0 次调用直接失败。
--   3) 切换边界只包住「逐股 LLM」：
--      - 总览摘要、持仓行、权威指标快照、筹码、板块、上次复盘等多来源数据
--        全部由 review.provider 在 prepare 阶段拼进 item.prompt（与 legacy 同一函数）；
--      - 写库（review_holdings.ai_analysis/ai_suggestion、stock_ma_diff_history、
--        stock_strategy_directions）留在 service：写节点注册表只有 write.stockpool.upsertFromHotspot，
--        覆盖不了这三张表，因此本工作流保持只读，不新开 SQL 通道。
--   4) 本链路是 C-B3 变量契约的首次真实使用：
--      - 容器 rsBatch 声明 outputs=['reviewStockResults']（run 级变量）；
--      - rsPrompt 用 inputs.prompt = item.prompt 读取 iteration 作用域；
--      - rsAggregate 用 inputs 同时读取 vars.reviewStockResults、input.items、input.summary。
--   5) 失败语义：onItemError=continue，失败项在聚合输出里保留下标占位与结构化 aiOutcome
--      （LLM_CALL / QUOTA_BLOCKED / INVALID_DEFINITION）；取数失败（DATA_FETCH）由 service 在扇出前标注。
--   6) 灰度三键为「与」关系：总开关 AND 白名单 AND 本链路开关（ai_workflow_review_stock_enabled），
--      默认 false；关闭时走原 review.provider 串行路径。
--   7) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE；sys_configs 冲突时不覆盖运营已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_review_stock_enabled', 'false', '复盘逐股工作流开关（review_stock_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时逐股复盘走原 review.provider 串行路径', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'review_stock_v1', '复盘逐股（M3 单链路）',
        '复盘持仓逐股 AI 分析（batch 扇出 + 单项失败继续）→ 结果对齐聚合；多来源取数与落库仍在 service',
        'REVIEW_STOCK', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"rsBatch","nodeType":"batch","nodeName":"持仓逐股复盘批次","seq":2,"outputs":["reviewStockResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"rsPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"reviewStockPrompt","seq":3,"parentBatchKey":"rsBatch","inputs":{"prompt":"item.prompt"},"config":{}},{"nodeKey":"rsLlm","nodeType":"llm","nodeName":"逐股复盘","seq":4,"parentBatchKey":"rsBatch","config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsAggregate","nodeType":"rule","nodeName":"逐股结果对齐","handlerKey":"reviewStockAggregate","seq":5,"outputs":["reviewStockAggregate"],"inputs":{"results":"vars.reviewStockResults","items":"input.items","summary":"input.summary"},"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"rsBatch"},{"from":"rsBatch","to":"rsPrompt"},{"from":"rsPrompt","to":"rsLlm"},{"from":"rsLlm","to":"rsAggregate"},{"from":"rsAggregate","to":"end"}],"limits":{"maxSteps":200,"maxLlmCalls":320,"maxCostYuan":3,"maxConcurrency":2,"batchMaxItems":50}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"rsBatch","nodeType":"batch","nodeName":"持仓逐股复盘批次","seq":2,"outputs":["reviewStockResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"rsPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"reviewStockPrompt","seq":3,"parentBatchKey":"rsBatch","inputs":{"prompt":"item.prompt"},"config":{}},{"nodeKey":"rsLlm","nodeType":"llm","nodeName":"逐股复盘","seq":4,"parentBatchKey":"rsBatch","config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsAggregate","nodeType":"rule","nodeName":"逐股结果对齐","handlerKey":"reviewStockAggregate","seq":5,"outputs":["reviewStockAggregate"],"inputs":{"results":"vars.reviewStockResults","items":"input.items","summary":"input.summary"},"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"rsBatch"},{"from":"rsBatch","to":"rsPrompt"},{"from":"rsPrompt","to":"rsLlm"},{"from":"rsLlm","to":"rsAggregate"},{"from":"rsAggregate","to":"end"}],"limits":{"maxSteps":200,"maxLlmCalls":320,"maxCostYuan":3,"maxConcurrency":2,"batchMaxItems":50}}', 256),
       'PUBLISHED', NOW(), NULL, 'M3 seed review_stock_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"rsBatch","nodeType":"batch","nodeName":"持仓逐股复盘批次","seq":2,"outputs":["reviewStockResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"rsPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"reviewStockPrompt","seq":3,"parentBatchKey":"rsBatch","inputs":{"prompt":"item.prompt"},"config":{}},{"nodeKey":"rsLlm","nodeType":"llm","nodeName":"逐股复盘","seq":4,"parentBatchKey":"rsBatch","config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsAggregate","nodeType":"rule","nodeName":"逐股结果对齐","handlerKey":"reviewStockAggregate","seq":5,"outputs":["reviewStockAggregate"],"inputs":{"results":"vars.reviewStockResults","items":"input.items","summary":"input.summary"},"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"rsBatch"},{"from":"rsBatch","to":"rsPrompt"},{"from":"rsPrompt","to":"rsLlm"},{"from":"rsLlm","to":"rsAggregate"},{"from":"rsAggregate","to":"end"}],"limits":{"maxSteps":200,"maxLlmCalls":320,"maxCostYuan":3,"maxConcurrency":2,"batchMaxItems":50}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"rsBatch","nodeType":"batch","nodeName":"持仓逐股复盘批次","seq":2,"outputs":["reviewStockResults"],"config":{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}},{"nodeKey":"rsPrompt","nodeType":"rule","nodeName":"逐股提示词","handlerKey":"reviewStockPrompt","seq":3,"parentBatchKey":"rsBatch","inputs":{"prompt":"item.prompt"},"config":{}},{"nodeKey":"rsLlm","nodeType":"llm","nodeName":"逐股复盘","seq":4,"parentBatchKey":"rsBatch","config":{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"rsAggregate","nodeType":"rule","nodeName":"逐股结果对齐","handlerKey":"reviewStockAggregate","seq":5,"outputs":["reviewStockAggregate"],"inputs":{"results":"vars.reviewStockResults","items":"input.items","summary":"input.summary"},"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6}],"edges":[{"from":"start","to":"rsBatch"},{"from":"rsBatch","to":"rsPrompt"},{"from":"rsPrompt","to":"rsLlm"},{"from":"rsLlm","to":"rsAggregate"},{"from":"rsAggregate","to":"end"}],"limits":{"maxSteps":200,"maxLlmCalls":320,"maxCostYuan":3,"maxConcurrency":2,"batchMaxItems":50}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'rsBatch'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'rsBatch';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsBatch', 'batch', '持仓逐股复盘批次', NULL, 2, '{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}', 'rsPrompt'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'batch', node_name = '持仓逐股复盘批次', handler_key = NULL, seq = 2, config = '{"sourceVar":"input.items","itemVar":"item","concurrency":2,"onItemError":"continue","aggregate":{"type":"array"},"maxItems":50}', next_node_key = 'rsPrompt';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsPrompt', 'rule', '逐股提示词', 'reviewStockPrompt', 3, '{}', 'rsLlm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐股提示词', handler_key = 'reviewStockPrompt', seq = 3, config = '{}', next_node_key = 'rsLlm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsLlm', 'llm', '逐股复盘', NULL, 4, '{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', 'rsAggregate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '逐股复盘', handler_key = NULL, seq = 4, config = '{"modeFromItem":"modeId","modelFromItem":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', next_node_key = 'rsAggregate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'rsAggregate', 'rule', '逐股结果对齐', 'reviewStockAggregate', 5, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '逐股结果对齐', handler_key = 'reviewStockAggregate', seq = 5, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 6, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 6, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'review_stock_v1' AND w.deleted_at IS NULL;
