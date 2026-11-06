-- ============================================================
-- 迁移脚本 170: 定时 AI 盯盘工作流 scheduled_ai_watch_v1（M1 第 2 条业务链路）
-- 说明：
--   1) 链路：start → rule:scheduledAiWatchBuildContext → llm → rule:scheduledAiWatchNormalize → end；
--   2) 触发（scheduledPlanRunner 60s 扫描）仍留在 Job 层；前置刷新（大盘广度/热点快照，会写 hotspots/*.json）
--      与上下文 enrich 仍在 service，工作流不承担取数与写文件副作用；
--   3) llm 节点用 directModel 直连 ai_models，不经 ai_modes：老链路是「模型 + 每条规则自己的模板」，
--      没有对应智能体；systemPromptFromInput=template 让系统提示词按 run 入参动态取；
--      directModel 与 legacy runDirectLlmJson 一致，不产生 ai_mode_runs 行；
--   4) 落库（scheduled_ai_runs）仍由 service 完成，工作流内无写副作用节点，
--      因此影子执行零写业务表；
--   5) 灰度三键为「与」关系：总开关 AND 白名单 AND 本链路开关（ai_workflow_scheduled_ai_watch_enabled），
--      ai_workflows.enabled 固定 0，不参与灰度判定；
--   6) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE；sys_configs 冲突时只刷新名称/分组/说明，
--      不覆盖运营已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_scheduled_ai_watch_enabled', 'false', '定时AI盯盘工作流开关（scheduled_ai_watch_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时定时任务走原 service 路径', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'scheduled_ai_watch_v1', '定时AI盯盘（M1 单链路）',
        '定时计划 AI 盯盘：上下文校验 → 直连模型分析 → 结果归一化（触发/取数/落库由 Job 与 service 完成）',
        'SCHEDULED_AI_WATCH', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验上下文","handlerKey":"scheduledAiWatchBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 盯盘分析","seq":3,"config":{"directModel":true,"modelFromInput":"modelId","systemPromptFromInput":"template"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"scheduledAiWatchNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"normalize"},{"from":"normalize","to":"end"}]}',
       SHA2('{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验上下文","handlerKey":"scheduledAiWatchBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 盯盘分析","seq":3,"config":{"directModel":true,"modelFromInput":"modelId","systemPromptFromInput":"template"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"scheduledAiWatchNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"normalize"},{"from":"normalize","to":"end"}]}', 256),
       'PUBLISHED', NOW(), NULL, 'M1 seed scheduled_ai_watch_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'scheduled_ai_watch_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验上下文","handlerKey":"scheduledAiWatchBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 盯盘分析","seq":3,"config":{"directModel":true,"modelFromInput":"modelId","systemPromptFromInput":"template"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"scheduledAiWatchNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"normalize"},{"from":"normalize","to":"end"}]}',
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'buildContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'scheduled_ai_watch_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'buildContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'buildContext', 'rule', '校验上下文', 'scheduledAiWatchBuildContext', 2, '{}', 'evaluate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'scheduled_ai_watch_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '校验上下文', handler_key = 'scheduledAiWatchBuildContext', seq = 2, config = '{}', next_node_key = 'evaluate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'evaluate', 'llm', 'AI 盯盘分析', NULL, 3, '{"directModel":true,"modelFromInput":"modelId","systemPromptFromInput":"template"}', 'normalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'scheduled_ai_watch_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = 'AI 盯盘分析', handler_key = NULL, seq = 3, config = '{"directModel":true,"modelFromInput":"modelId","systemPromptFromInput":"template"}', next_node_key = 'normalize';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'normalize', 'rule', '结果归一化', 'scheduledAiWatchNormalize', 4, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'scheduled_ai_watch_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '结果归一化', handler_key = 'scheduledAiWatchNormalize', seq = 4, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 5, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'scheduled_ai_watch_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 5, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'scheduled_ai_watch_v1' AND w.deleted_at IS NULL;
