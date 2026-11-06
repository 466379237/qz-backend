-- ============================================================
-- 迁移脚本 184: 复盘总览工作流 review_overview_v1（M3 第 1 条）
-- 说明：
--   1) 链路：start → roBuildContext(rule) → roLlm(llm) → roNormalize(rule) → end；
--      这条不是 1+N：全链路只有 1 个「聚合式」llm 节点，N 只是提示词里的持仓行数，
--      没有逐项 LLM，因此不引入 batch；maxLlmCalls 按「多角色真实调用」实测配置（见第 5 条）。
--   2) 切换边界只包住「总览这一步 LLM」：
--      - 持仓行、行情摘要、板块排名、事件上下文等前置取数与提示词拼装
--        全部留在 review.provider（与 legacy 同一函数），rule 只做契约校验与透传；
--      - 落库（review_records.aiReviewResult）留在 service：写节点注册表当前只有
--        write.stockpool.upsertFromHotspot，覆盖不了该语义，因此本工作流保持只读，
--        不新开 SQL 通道。
--   3) 失败语义：总览没有 items 数组，因此不存在「逐项失败」；失败由 run 级
--      errorCode 表达，service 按 QUOTA_BLOCKED / INVALID_DEFINITION / LLM_CALL 归类，
--      配额类失败不回落（避免 legacy 再花一整轮）。
--   4) 灰度三键为「与」关系：总开关 AND 白名单 AND 本链路开关（ai_workflow_review_overview_enabled），
--      默认 false；关闭时走原 review.provider 路径。
--   5) 配额：limits.maxLlmCalls=6（多角色模式 4 角色 + 1 汇总 + 1 汇总占位纠偏重跑）
--      / maxCostYuan=0.5 / maxSteps=8；调用方按模式真实次数传 expectedLlmCalls，
--      预检不足时 0 次调用直接 QUOTA_PREFLIGHT_EXCEEDED。
--      2026-11-06 复核：模式 4 的 668 次成功 run 里有 9 次（1.35%）为 6 次真实调用，
--      第 6 次是 aiMode.provider 的「汇总占位纠偏重跑」（role=synth-retry，只重跑汇总不重跑角色），
--      不是节点数导致的；原配额 5 会在第 6 次被运行时闸门拦下且前 5 次已花钱，故抬到 6。
--   6) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE；sys_configs 冲突时不覆盖运营已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_review_overview_enabled', 'false', '复盘总览工作流开关（review_overview_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时复盘总览走原 review.provider 路径', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'review_overview_v1', '复盘总览（M3 单链路）',
        '复盘总览单次聚合 LLM（非 1+N）；持仓/行情/板块/事件取数与落库仍在 service',
        'REVIEW_OVERVIEW', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"roBuildContext","nodeType":"rule","nodeName":"总览上下文校验","handlerKey":"reviewOverviewBuildContext","seq":2,"config":{}},{"nodeKey":"roLlm","nodeType":"llm","nodeName":"复盘总览","seq":3,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"roNormalize","nodeType":"rule","nodeName":"总览结果归一化","handlerKey":"reviewOverviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"roBuildContext"},{"from":"roBuildContext","to":"roLlm"},{"from":"roLlm","to":"roNormalize"},{"from":"roNormalize","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":6,"maxCostYuan":0.5,"maxConcurrency":1,"batchMaxItems":1}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"roBuildContext","nodeType":"rule","nodeName":"总览上下文校验","handlerKey":"reviewOverviewBuildContext","seq":2,"config":{}},{"nodeKey":"roLlm","nodeType":"llm","nodeName":"复盘总览","seq":3,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"roNormalize","nodeType":"rule","nodeName":"总览结果归一化","handlerKey":"reviewOverviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"roBuildContext"},{"from":"roBuildContext","to":"roLlm"},{"from":"roLlm","to":"roNormalize"},{"from":"roNormalize","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":6,"maxCostYuan":0.5,"maxConcurrency":1,"batchMaxItems":1}}', 256),
       'PUBLISHED', NOW(), NULL, 'M3 seed review_overview_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"roBuildContext","nodeType":"rule","nodeName":"总览上下文校验","handlerKey":"reviewOverviewBuildContext","seq":2,"config":{}},{"nodeKey":"roLlm","nodeType":"llm","nodeName":"复盘总览","seq":3,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"roNormalize","nodeType":"rule","nodeName":"总览结果归一化","handlerKey":"reviewOverviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"roBuildContext"},{"from":"roBuildContext","to":"roLlm"},{"from":"roLlm","to":"roNormalize"},{"from":"roNormalize","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":6,"maxCostYuan":0.5,"maxConcurrency":1,"batchMaxItems":1}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"roBuildContext","nodeType":"rule","nodeName":"总览上下文校验","handlerKey":"reviewOverviewBuildContext","seq":2,"config":{}},{"nodeKey":"roLlm","nodeType":"llm","nodeName":"复盘总览","seq":3,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}},{"nodeKey":"roNormalize","nodeType":"rule","nodeName":"总览结果归一化","handlerKey":"reviewOverviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"roBuildContext"},{"from":"roBuildContext","to":"roLlm"},{"from":"roLlm","to":"roNormalize"},{"from":"roNormalize","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":6,"maxCostYuan":0.5,"maxConcurrency":1,"batchMaxItems":1}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'roBuildContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'roBuildContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'roBuildContext', 'rule', '总览上下文校验', 'reviewOverviewBuildContext', 2, '{}', 'roLlm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '总览上下文校验', handler_key = 'reviewOverviewBuildContext', seq = 2, config = '{}', next_node_key = 'roLlm';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'roLlm', 'llm', '复盘总览', NULL, 3, '{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', 'roNormalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '复盘总览', handler_key = NULL, seq = 3, config = '{"modeFromInput":"modeId","modelFromInput":"modelId","skipSnapshotEnrich":true,"skillIds":[]}', next_node_key = 'roNormalize';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'roNormalize', 'rule', '总览结果归一化', 'reviewOverviewNormalize', 4, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '总览结果归一化', handler_key = 'reviewOverviewNormalize', seq = 4, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 5, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 5, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'review_overview_v1' AND w.deleted_at IS NULL;
