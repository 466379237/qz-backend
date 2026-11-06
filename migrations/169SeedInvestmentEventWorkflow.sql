-- ============================================================
-- 迁移脚本 169: 投资事件解读工作流 investment_event_v1（M1 第 1 条业务链路）
-- 说明：
--   1) 链路：start → rule:investmentEventBuildContext → llm → rule:investmentEventNormalize → end；
--   2) llm 节点不写死 modeId/modelId，用 modeFromInput/modelFromInput 从 run 入参读取，
--      由 investmentEvent.service 按既有 sys_config（event_ai_mode_id / event_ai_model_id）解析后传入，
--      保证与 legacy 完全同一模式、同一模型；
--   3) 不配 temperature，沿用模式自身配置——与 legacy `aiModeService.run(mode.id,{modelId,input})` 一致；
--   4) 落库（investment_events 回写 + syncEventStocks）仍由 service 完成，工作流内无写副作用节点，
--      因此影子执行零写业务表；
--   5) 灰度三键仍为「与」关系：总开关 AND 白名单 AND 本链路开关（ai_workflow_investment_event_enabled），
--      ai_workflows.enabled 固定 0，不参与灰度判定；
--   6) 幂等：全部 INSERT ... ON DUPLICATE KEY UPDATE；sys_configs 冲突时只刷新名称/分组/说明，
--      不覆盖运营已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_investment_event_enabled', 'false', '投资事件解读工作流开关（investment_event_v1）', 'ai_workflow',
   '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时该链路走原 service 路径', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'investment_event_v1', '投资事件解读（M1 单链路）',
        '关注事件解读：上下文构建 → LLM 解读 → 结果归一化 + 权威行情补齐（落库由 service 完成）',
        'INVESTMENT_EVENT', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"构建上下文","handlerKey":"investmentEventBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 事件解读","seq":3,"config":{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"investmentEventNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"normalize"},{"from":"normalize","to":"end"}]}',
       SHA2('{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"构建上下文","handlerKey":"investmentEventBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 事件解读","seq":3,"config":{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"investmentEventNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"normalize"},{"from":"normalize","to":"end"}]}', 256),
       'PUBLISHED', NOW(), NULL, 'M1 seed investment_event_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"构建上下文","handlerKey":"investmentEventBuildContext","seq":2,"config":{}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 事件解读","seq":3,"config":{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果归一化","handlerKey":"investmentEventNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"normalize"},{"from":"normalize","to":"end"}]}',
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'buildContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'buildContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'buildContext', 'rule', '构建上下文', 'investmentEventBuildContext', 2, '{}', 'evaluate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '构建上下文', handler_key = 'investmentEventBuildContext', seq = 2, config = '{}', next_node_key = 'evaluate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'evaluate', 'llm', 'AI 事件解读', NULL, 3, '{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}', 'normalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = 'AI 事件解读', handler_key = NULL, seq = 3, config = '{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}', next_node_key = 'normalize';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'normalize', 'rule', '结果归一化', 'investmentEventNormalize', 4, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '结果归一化', handler_key = 'investmentEventNormalize', seq = 4, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 5, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 5, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 0
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL;
