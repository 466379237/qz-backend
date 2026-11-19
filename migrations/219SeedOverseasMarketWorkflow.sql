-- ============================================================
-- 迁移 219: 外盘指数获取工作流（首页「外盘」页签数据源）
--   market_overseas_index_v1 : 东财 push2 → 东财 push2delay → 失败标记
--
--   口径：
--     1) 工具 data.overseasIndex.fetch 只读（risk_level=READ、read_only=1），
--        一次请求返回 10 个以内的全球指数（韩国/日本/美国/港股）；
--     2) tool 失败返回 ok=false，branch 用 var.equals 判断并自动降级；
--     3) maxLlmCalls=0：纯数据获取，不占 LLM 配额、不产生 AI 费用；
--     4) 幂等：workflow_key 唯一；版本 INSERT IGNORE + UPDATE；节点行先删后插；
--        显式落 PUBLISHED + current_version_id，保证发布即可执行。
-- ============================================================

-- ------------------------------------------------------------
-- 1) 只读工具登记：data.overseasIndex.fetch
-- ------------------------------------------------------------
INSERT INTO ai_tools (uuid, tool_key, tool_name, tool_group, risk_level, status, ai_enabled, read_only, audit_visible, owner_module, capability_brief, input_schema, output_summary)
VALUES
  (UUID(), 'data.overseasIndex.fetch', '单源外盘指数获取', 'QUOTE', 'READ', 'ACTIVE', 1, 1, 1, 'modules/data-fetch/adapters',
   '{"key":"data.overseasIndex.fetch","name":"单源外盘指数获取","summary":"按指定数据源批量获取境外指数实时行情，源不可用时返回 ok=false","inputSchema":{"type":"object","required":["source","secids"],"properties":{"source":{"type":"string"},"secids":{"type":"array","minItems":1,"maxItems":10,"items":{"type":"string"}}},"additionalProperties":false}}',
   '{"type":"object","required":["source","secids"],"properties":{"source":{"type":"string","description":"data_sources.source_key"},"secids":{"type":"array","minItems":1,"maxItems":10,"items":{"type":"string","description":"东财全球指数 secid，如 100.KS11"}}},"additionalProperties":false}',
   '返回 {ok,source,quotes?,fetchedAt?,error?}；quotes 为 [{secid,code,name,point,change,changePct}]，缺失字段为 null')
ON DUPLICATE KEY UPDATE
  tool_name = VALUES(tool_name),
  tool_group = VALUES(tool_group),
  capability_brief = VALUES(capability_brief),
  input_schema = VALUES(input_schema),
  output_summary = VALUES(output_summary);

-- ------------------------------------------------------------
-- 2) 工作流 market_overseas_index_v1（外盘指数）
-- ------------------------------------------------------------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'market_overseas_index_v1', '外盘指数获取工作流',
        '只排序数据源：东财 push2 → 东财 push2delay → 失败标记，不调用 LLM', 'MARKET_DATA', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE workflow_name = VALUES(workflow_name), description = VALUES(description),
  biz_scene = 'MARKET_DATA', status = 'PUBLISHED', enabled = 1, deleted_at = NULL;

INSERT IGNORE INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"fetchMain","nodeType":"tool","nodeName":"东财主源","handlerKey":"data.overseasIndex.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["overseasIndexMain"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":3},{"nodeKey":"fetchDelay","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.overseasIndex.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["overseasIndexDelay"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"镜像成功?","seq":5},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":6,"outputs":["overseasIndexFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"fetchMain"},{"from":"fetchMain","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexMain.ok","value":true}},{"from":"b1","to":"fetchDelay","label":"降级镜像","priority":2,"isDefault":true},{"from":"fetchDelay","to":"b2"},{"from":"b2","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexDelay.ok","value":true}},{"from":"b2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"fetchMain","nodeType":"tool","nodeName":"东财主源","handlerKey":"data.overseasIndex.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["overseasIndexMain"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":3},{"nodeKey":"fetchDelay","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.overseasIndex.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["overseasIndexDelay"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"镜像成功?","seq":5},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":6,"outputs":["overseasIndexFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"fetchMain"},{"from":"fetchMain","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexMain.ok","value":true}},{"from":"b1","to":"fetchDelay","label":"降级镜像","priority":2,"isDefault":true},{"from":"fetchDelay","to":"b2"},{"from":"b2","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexDelay.ok","value":true}},{"from":"b2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '外盘指数获取工作流 seed（只排序）'
FROM ai_workflows w WHERE w.workflow_key = 'market_overseas_index_v1' AND w.deleted_at IS NULL;

UPDATE ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
SET v.definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"fetchMain","nodeType":"tool","nodeName":"东财主源","handlerKey":"data.overseasIndex.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["overseasIndexMain"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":3},{"nodeKey":"fetchDelay","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.overseasIndex.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["overseasIndexDelay"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"镜像成功?","seq":5},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":6,"outputs":["overseasIndexFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"fetchMain"},{"from":"fetchMain","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexMain.ok","value":true}},{"from":"b1","to":"fetchDelay","label":"降级镜像","priority":2,"isDefault":true},{"from":"fetchDelay","to":"b2"},{"from":"b2","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexDelay.ok","value":true}},{"from":"b2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
  v.definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"fetchMain","nodeType":"tool","nodeName":"东财主源","handlerKey":"data.overseasIndex.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["overseasIndexMain"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":3},{"nodeKey":"fetchDelay","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.overseasIndex.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["overseasIndexDelay"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"镜像成功?","seq":5},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":6,"outputs":["overseasIndexFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"fetchMain"},{"from":"fetchMain","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexMain.ok","value":true}},{"from":"b1","to":"fetchDelay","label":"降级镜像","priority":2,"isDefault":true},{"from":"fetchDelay","to":"b2"},{"from":"b2","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexDelay.ok","value":true}},{"from":"b2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
  v.status = 'PUBLISHED', v.published_at = NOW(), v.deleted_at = NULL
WHERE w.workflow_key = 'market_overseas_index_v1' AND v.version_no = 1;

DELETE n FROM ai_workflow_nodes n JOIN ai_workflow_versions v ON v.id = n.version_id JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'market_overseas_index_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, x.node_key, x.node_type, x.node_name, x.handler_key, x.seq, x.config, x.next_node_key
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
JOIN (
  SELECT 'start' AS node_key, 'start' AS node_type, '开始' AS node_name, NULL AS handler_key, 1 AS seq, NULL AS config, 'fetchMain' AS next_node_key
  UNION ALL SELECT 'fetchMain', 'tool', '东财主源', 'data.overseasIndex.fetch', 2, '{"paramsFrom":"input.paramsBySource.eastmoney-push2"}', 'b1'
  UNION ALL SELECT 'b1', 'branch', '主源成功?', NULL, 3, '{}', NULL
  UNION ALL SELECT 'fetchDelay', 'tool', '东财延迟镜像', 'data.overseasIndex.fetch', 4, '{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"}', 'b2'
  UNION ALL SELECT 'b2', 'branch', '镜像成功?', NULL, 5, '{}', NULL
  UNION ALL SELECT 'fail', 'rule', '全部失败', 'noop', 6, '{}', 'end'
  UNION ALL SELECT 'end', 'end', '结束', NULL, 7, NULL, NULL
) x
WHERE w.workflow_key = 'market_overseas_index_v1' AND v.version_no = 1;

UPDATE ai_workflows w JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'market_overseas_index_v1' AND w.deleted_at IS NULL;
