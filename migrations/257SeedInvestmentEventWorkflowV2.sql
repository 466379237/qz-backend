-- ============================================================
-- 迁移 257：投资事件解读工作流 investment_event_v1 升级 v2
--   图：start → buildContext(rule) → evaluate(llm) → normalize(rule)
--       → writeAnalysis(rule + writeEffect=true: write.investmentEvent.analysis) → end
--   说明：
--     1) 仍只有 1 个 LLM 节点；证据检索由 service 在启动工作流前完成并放入 input.evidencePack；
--     2) 落库由写节点固定事务完成（版本 + 板块关系 + 事件当前指针），写开关显式启用；
--     3) 归档旧 PUBLISHED 版本，回指 v2；幂等：重复执行不覆盖同版本已被运营修改的定义
--        （仅首次补齐/更新当前 seed 版本，冲突时保留现有 definition）。
-- ============================================================

SET @investment_event_v2_def = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1,"position":{"x":40,"y":300}},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"构建上下文","handlerKey":"investmentEventBuildContext","seq":2,"config":{},"position":{"x":300,"y":300}},{"nodeKey":"evaluate","nodeType":"llm","nodeName":"AI 事件核验分析","seq":3,"config":{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"},"position":{"x":560,"y":300}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"结果校验归一化","handlerKey":"investmentEventNormalize","seq":4,"config":{},"position":{"x":820,"y":300}},{"nodeKey":"writeAnalysis","nodeType":"rule","nodeName":"保存分析版本","handlerKey":"write.investmentEvent.analysis","seq":5,"writeEffect":true,"config":{},"position":{"x":1080,"y":300}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":6,"position":{"x":1340,"y":300}}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"evaluate"},{"from":"evaluate","to":"normalize"},{"from":"normalize","to":"writeAnalysis"},{"from":"writeAnalysis","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":1}}';

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'investment_event_v1', '投资事件核验与影响分析（v2）',
        '关注事件分析 v2：证据核验 → 公开历史案例 → 结构化板块影响/有效期 → 版本化落库',
        'INVESTMENT_EVENT', 'PUBLISHED', 0, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = 'INVESTMENT_EVENT',
  status = 'PUBLISHED',
  deleted_at = NULL;

-- 清理旧草稿，避免编辑器优先展示草稿
DELETE n FROM ai_workflow_nodes n
JOIN ai_workflow_versions v ON v.id = n.version_id
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND v.status = 'DRAFT';

DELETE v FROM ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND v.status = 'DRAFT';

-- 发布 v2（重复执行不覆盖已存在的 v2 定义，仅补齐状态）
INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 2, @investment_event_v2_def, SHA2(@investment_event_v2_def, 256), 'PUBLISHED', NOW(), NULL, '事件分析 v2：证据核验与版本化落库'
FROM ai_workflows w
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

-- 归档其他已发布版本
UPDATE ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
SET v.status = 'ARCHIVED'
WHERE w.workflow_key = 'investment_event_v1' AND v.version_no <> 2 AND v.status = 'PUBLISHED';

-- 回指当前生效版本
UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 2
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.updated_at = NOW()
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL;

-- 摊平节点行
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'buildContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'buildContext';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'buildContext', 'rule', '构建上下文', 'investmentEventBuildContext', 2, '{}', 'evaluate'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '构建上下文', handler_key = 'investmentEventBuildContext', seq = 2, config = '{}', next_node_key = 'evaluate';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'evaluate', 'llm', 'AI 事件核验分析', NULL, 3, '{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}', 'normalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = 'AI 事件核验分析', handler_key = NULL, seq = 3, config = '{"modeFromInput":"aiModeId","modelFromInput":"aiModelId"}', next_node_key = 'normalize';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'normalize', 'rule', '结果校验归一化', 'investmentEventNormalize', 4, '{}', 'writeAnalysis'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '结果校验归一化', handler_key = 'investmentEventNormalize', seq = 4, config = '{}', next_node_key = 'writeAnalysis';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'writeAnalysis', 'rule', '保存分析版本', 'write.investmentEvent.analysis', 5, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '保存分析版本', handler_key = 'write.investmentEvent.analysis', seq = 5, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 6, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'investment_event_v1' AND w.deleted_at IS NULL AND v.version_no = 2
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 6, config = NULL, next_node_key = NULL;

-- 写开关显式启用（事件分析结果必须落库，关闭时写节点只产 would_write）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_investment_event_v1_write_enabled', 'true', '投资事件解读写开关（investment_event_v1）', 'ai_workflow',
   'false=写节点只产提案；true=允许保存事件分析版本/板块关系并更新事件指针', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_value = 'true',
  config_name = VALUES(config_name),
  config_group = 'ai_workflow',
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
