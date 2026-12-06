-- ============================================================
-- 迁移 234: 统一周期复盘工作流定义 seed（period_review_v1）
--
-- 背景：把「周分析」演进为按 period=week|month 参数化的统一复盘工作流。
--   节点链：start → rule:periodReviewBuildContext → llm → rule:periodReviewNormalize → end
--   数据刷新/统计/事件聚合/落库留在 service 层，保证影子执行零写业务表。
--
-- 【2026-12-02 修复】本文件旧版整体是照搬外部 schema 写的，四处对不上，导致
--   `npm run db:migrate` 在此中断、其后所有迁移（235~245）被静默跳过：
--     1) 把 uuid 写进 ai_workflows.id / ai_workflow_versions.id / ai_workflow_nodes.id
--        （三张表 id 均为 BIGINT AUTO_INCREMENT）→ ER_TRUNCATED_WRONG_VALUE；
--     2) 列名 ai_workflow_nodes.workflow_version_id 实际是 version_id；
--     3) 列名 ai_workflow_nodes.sort_order 实际是 seq；
--     4) 列名 ai_workflow_versions.change_note 实际是 remark。
--   另外 definition JSON 用了旧结构（{id,type}），与引擎要求的 schemaVersion=2
--   （{nodeKey,nodeType}）不符，即使插进去也跑不起来。
--   本次按 231SeedReviewActiveEtfWorkflow.sql 的正确范式重写：
--   不指定自增 id，用 UUID() 生成 + 业务键子查询取关联 id。
--
-- 幂等：依赖 uk_ai_wf_workflow_key / uk_ai_wf_version_no / uk_ai_wf_node_key
--   三组唯一键，全部 INSERT ... ON DUPLICATE KEY UPDATE，重复执行安全。
-- ============================================================

-- 1) 工作流主表：不指定 id，靠 workflow_key 唯一键判重
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'period_review_v1', '统一周期复盘',
        '按 period=week|month 参数化的统一复盘工作流；取数/统计/事件聚合/落库由 service 层负责，工作流只做 rule→llm→rule',
        'PERIOD_REVIEW', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

-- 2) 版本：workflow_id 用 workflow_key 子查询，version_no=1 命中 uk_ai_wf_version_no
INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验复盘上下文","handlerKey":"periodReviewBuildContext","seq":2,"config":{}},{"nodeKey":"llm","nodeType":"llm","nodeName":"周期复盘 LLM","seq":3,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","timeoutMs":30000}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"归一化复盘结果","handlerKey":"periodReviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"llm"},{"from":"llm","to":"normalize"},{"from":"normalize","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":1}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"buildContext","nodeType":"rule","nodeName":"校验复盘上下文","handlerKey":"periodReviewBuildContext","seq":2,"config":{}},{"nodeKey":"llm","nodeType":"llm","nodeName":"周期复盘 LLM","seq":3,"config":{"modeFromInput":"modeId","modelFromInput":"modelId","timeoutMs":30000}},{"nodeKey":"normalize","nodeType":"rule","nodeName":"归一化复盘结果","handlerKey":"periodReviewNormalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"buildContext"},{"from":"buildContext","to":"llm"},{"from":"llm","to":"normalize"},{"from":"normalize","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":1}}', 256),
       'PUBLISHED', NOW(), NULL, '234 迁移 seed：统一周期复盘（period=week|month）'
FROM ai_workflows w
WHERE w.workflow_key = 'period_review_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = VALUES(definition),
  definition_hash = VALUES(definition_hash),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

-- 3) 节点摊平视图：version_id 用 workflow_key + version_no 子查询，列名对齐 seq / next_node_key
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'buildContext'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'period_review_v1' AND v.version_no = 1
ON DUPLICATE KEY UPDATE
  node_type = VALUES(node_type), node_name = VALUES(node_name), handler_key = VALUES(handler_key),
  seq = VALUES(seq), config = VALUES(config), next_node_key = VALUES(next_node_key);

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'buildContext', 'rule', '校验复盘上下文', 'periodReviewBuildContext', 2, '{}', 'llm'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'period_review_v1' AND v.version_no = 1
ON DUPLICATE KEY UPDATE
  node_type = VALUES(node_type), node_name = VALUES(node_name), handler_key = VALUES(handler_key),
  seq = VALUES(seq), config = VALUES(config), next_node_key = VALUES(next_node_key);

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'llm', 'llm', '周期复盘 LLM', NULL, 3,
       '{"modeFromInput":"modeId","modelFromInput":"modelId","timeoutMs":30000}', 'normalize'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'period_review_v1' AND v.version_no = 1
ON DUPLICATE KEY UPDATE
  node_type = VALUES(node_type), node_name = VALUES(node_name), handler_key = VALUES(handler_key),
  seq = VALUES(seq), config = VALUES(config), next_node_key = VALUES(next_node_key);

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'normalize', 'rule', '归一化复盘结果', 'periodReviewNormalize', 4, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'period_review_v1' AND v.version_no = 1
ON DUPLICATE KEY UPDATE
  node_type = VALUES(node_type), node_name = VALUES(node_name), handler_key = VALUES(handler_key),
  seq = VALUES(seq), config = VALUES(config), next_node_key = VALUES(next_node_key);

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 5, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'period_review_v1' AND v.version_no = 1
ON DUPLICATE KEY UPDATE
  node_type = VALUES(node_type), node_name = VALUES(node_name), handler_key = VALUES(handler_key),
  seq = VALUES(seq), config = VALUES(config), next_node_key = VALUES(next_node_key);

-- 4) 回填 current_version_id：发布态必须指向生效版本，否则引擎取不到定义
UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id,
    w.updated_at = NOW()
WHERE w.workflow_key = 'period_review_v1';
