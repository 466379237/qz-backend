-- ============================================================
-- 迁移脚本 172: 热点周度复盘工作流 hotspot_weekly_review_v1（M1 第 3 条业务链路）
-- 说明：
--   1) 链路：start → rule:weeklyReviewBuildContext → llm → rule:weeklyReviewNormalize → end；
--   2) 切换边界只包住「调用周分析智能体」这一步：
--      - 触发（手动 HTTP / 每交易日定时扫描）留在 controller 与 Job 层；
--      - 周度数据刷新（会写 hotspots/*.json）、提示词 enrich、结果落库（weekly_analysis_runs）
--        仍由 hotspot.service / scheduledPlanExecutor 完成，工作流内无写副作用节点；
--   3) llm 节点走 ai_modes（run_mode=single 的「周分析」），与 legacy aiModeService.run 同一条路径，
--      因此同样落 ai_mode_runs、同样 1 次模型调用；mode/model 由 service 解析后经入参传入；
--   4) normalize 节点按 aiModeRunId 回读 ai_mode_runs 还原 AiModeRunResult，
--      保证手动接口返回的 result 结构键与字段值与迁移前一致；
--   5) 灰度三键为「与」关系：总开关 AND 白名单 AND 本链路开关（ai_workflow_weekly_review_enabled），
--      ai_workflows.enabled 固定 0，不参与灰度判定；
--   6) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE；sys_configs 冲突时只刷新名称/分组/说明，
--      不覆盖运营已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_weekly_review_enabled', 'false', '热点周度复盘工作流开关（hotspot_weekly_review_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时周报走原 service 路径', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'hotspot_weekly_review_v1', '热点周度复盘（M1 单链路）',
        '周度复盘：入参校验 → 周分析智能体单次调用 → 结果归一化（触发/刷新/落库由 controller 与 service 完成）',
        'HOTSPOT_WEEKLY_REVIEW', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验入参","handlerKey":"weeklyReviewBuildContext","seq":2,"config":{}},{"nodeKey":"analyze","nodeType":"llm","nodeName":"周度复盘分析","seq":3,"timeoutMs":30000,"config":{"modeFromInput":"modeId","modelFromInput":"modelId"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"weeklyReviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"analyze"},{"from":"analyze","to":"normalize"},{"from":"normalize","to":"end"}]}',
       SHA2('{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验入参","handlerKey":"weeklyReviewBuildContext","seq":2,"config":{}},{"nodeKey":"analyze","nodeType":"llm","nodeName":"周度复盘分析","seq":3,"timeoutMs":30000,"config":{"modeFromInput":"modeId","modelFromInput":"modelId"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"weeklyReviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"analyze"},{"from":"analyze","to":"normalize"},{"from":"normalize","to":"end"}]}', 256),
       'PUBLISHED', NOW(), NULL, 'M1 seed hotspot_weekly_review_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'hotspot_weekly_review_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验入参","handlerKey":"weeklyReviewBuildContext","seq":2,"config":{}},{"nodeKey":"analyze","nodeType":"llm","nodeName":"周度复盘分析","seq":3,"timeoutMs":30000,"config":{"modeFromInput":"modeId","modelFromInput":"modelId"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"weeklyReviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"analyze"},{"from":"analyze","to":"normalize"},{"from":"normalize","to":"end"}]}',
  definition_hash = SHA2('{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验入参","handlerKey":"weeklyReviewBuildContext","seq":2,"config":{}},{"nodeKey":"analyze","nodeType":"llm","nodeName":"周度复盘分析","seq":3,"timeoutMs":30000,"config":{"modeFromInput":"modeId","modelFromInput":"modelId"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"weeklyReviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"analyze"},{"from":"analyze","to":"normalize"},{"from":"normalize","to":"end"}]}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'buildContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_weekly_review_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'buildContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'buildContext', 'rule', '校验入参', 'weeklyReviewBuildContext', 2, '{}', 'analyze'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_weekly_review_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '校验入参', handler_key = 'weeklyReviewBuildContext', seq = 2, config = '{}', next_node_key = 'analyze';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key, timeout_ms)
SELECT UUID(), v.id, 'analyze', 'llm', '周度复盘分析', NULL, 3, '{"modeFromInput":"modeId","modelFromInput":"modelId"}', 'normalize', 30000
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_weekly_review_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = '周度复盘分析', handler_key = NULL, seq = 3, config = '{"modeFromInput":"modeId","modelFromInput":"modelId"}', next_node_key = 'normalize', timeout_ms = 30000;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'normalize', 'rule', '结果归一化', 'weeklyReviewNormalize', 4, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_weekly_review_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '结果归一化', handler_key = 'weeklyReviewNormalize', seq = 4, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 5, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'hotspot_weekly_review_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 5, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'hotspot_weekly_review_v1' AND w.deleted_at IS NULL;
