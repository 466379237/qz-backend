-- ============================================================
-- 迁移 220: 外盘指数接入新浪全球指数（sina-global），东财降级 + 源级重试
--
-- 背景：
--   东财 push2 / push2delay 的 ulist.np/get 对服务端请求高频直接断连
--   （fetch failed / UND_ERR_SOCKET），两个东财源共用同一 WAF，
--   原「主源 → 延迟镜像」的降级链实际失效，首页「外盘」页签长期无数据。
--   新浪全球指数接口实测稳定（5/5），作为首选源，东财保留为降级。
--
-- 内容：
--   1) 注册数据源 sina-global（category=QUOTE）；
--   2) 三个外盘源 retry_count 为 0 时补到 2（保留运营手工调整）；
--   3) 工作流 market_overseas_index_v1 发布 v2：
--      新浪 → 东财 push2 → 东财 push2delay → 失败标记，current_version_id 指向 v2。
--
-- 幂等：source_key 唯一 + ON DUPLICATE；版本 INSERT IGNORE + UPDATE；
--       节点行先删后插；重跑不产生重复数据。
-- ============================================================

INSERT INTO data_sources (uuid, source_key, source_name, category, level, host, timeout_ms, retry_count, enabled, description)
VALUES
  (UUID(), 'sina-global', '新浪全球指数', 'QUOTE', 'L2', 'hq.sinajs.cn', 8000, 2, 1,
   '新浪全球指数（韩/日/美/港），外盘指数首选源')
ON DUPLICATE KEY UPDATE
  source_name = VALUES(source_name),
  category = VALUES(category),
  level = VALUES(level),
  host = VALUES(host),
  description = VALUES(description),
  deleted_at = NULL;

-- 源级重试：只在仍为默认 0 时补值，避免覆盖页面上的手工调整
UPDATE data_sources
SET retry_count = 2
WHERE source_key IN ('sina-global', 'eastmoney-push2', 'eastmoney-push2delay')
  AND retry_count = 0;

INSERT IGNORE INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 2,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"fetchSina","nodeType":"tool","nodeName":"新浪全球指数","handlerKey":"data.overseasIndex.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.sina-global"},"outputs":["overseasIndexSina"]},{"nodeKey":"bSina","nodeType":"branch","nodeName":"新浪成功?","seq":3},{"nodeKey":"fetchMain","nodeType":"tool","nodeName":"东财主源","handlerKey":"data.overseasIndex.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["overseasIndexMain"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":5},{"nodeKey":"fetchDelay","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.overseasIndex.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["overseasIndexDelay"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"镜像成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["overseasIndexFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"fetchSina"},{"from":"fetchSina","to":"bSina"},{"from":"bSina","to":"end","label":"新浪成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexSina.ok","value":true}},{"from":"bSina","to":"fetchMain","label":"降级东财","priority":2,"isDefault":true},{"from":"fetchMain","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexMain.ok","value":true}},{"from":"b1","to":"fetchDelay","label":"降级镜像","priority":2,"isDefault":true},{"from":"fetchDelay","to":"b2"},{"from":"b2","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexDelay.ok","value":true}},{"from":"b2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":30,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"fetchSina","nodeType":"tool","nodeName":"新浪全球指数","handlerKey":"data.overseasIndex.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.sina-global"},"outputs":["overseasIndexSina"]},{"nodeKey":"bSina","nodeType":"branch","nodeName":"新浪成功?","seq":3},{"nodeKey":"fetchMain","nodeType":"tool","nodeName":"东财主源","handlerKey":"data.overseasIndex.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["overseasIndexMain"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":5},{"nodeKey":"fetchDelay","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.overseasIndex.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["overseasIndexDelay"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"镜像成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["overseasIndexFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"fetchSina"},{"from":"fetchSina","to":"bSina"},{"from":"bSina","to":"end","label":"新浪成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexSina.ok","value":true}},{"from":"bSina","to":"fetchMain","label":"降级东财","priority":2,"isDefault":true},{"from":"fetchMain","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexMain.ok","value":true}},{"from":"b1","to":"fetchDelay","label":"降级镜像","priority":2,"isDefault":true},{"from":"fetchDelay","to":"b2"},{"from":"b2","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexDelay.ok","value":true}},{"from":"b2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":30,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '外盘指数：新浪优先 + 东财降级（v2）'
FROM ai_workflows w
WHERE w.workflow_key = 'market_overseas_index_v1' AND w.deleted_at IS NULL;

UPDATE ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
SET v.definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"fetchSina","nodeType":"tool","nodeName":"新浪全球指数","handlerKey":"data.overseasIndex.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.sina-global"},"outputs":["overseasIndexSina"]},{"nodeKey":"bSina","nodeType":"branch","nodeName":"新浪成功?","seq":3},{"nodeKey":"fetchMain","nodeType":"tool","nodeName":"东财主源","handlerKey":"data.overseasIndex.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["overseasIndexMain"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":5},{"nodeKey":"fetchDelay","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.overseasIndex.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["overseasIndexDelay"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"镜像成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["overseasIndexFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"fetchSina"},{"from":"fetchSina","to":"bSina"},{"from":"bSina","to":"end","label":"新浪成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexSina.ok","value":true}},{"from":"bSina","to":"fetchMain","label":"降级东财","priority":2,"isDefault":true},{"from":"fetchMain","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexMain.ok","value":true}},{"from":"b1","to":"fetchDelay","label":"降级镜像","priority":2,"isDefault":true},{"from":"fetchDelay","to":"b2"},{"from":"b2","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexDelay.ok","value":true}},{"from":"b2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":30,"maxLlmCalls":0}}',
  v.definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"fetchSina","nodeType":"tool","nodeName":"新浪全球指数","handlerKey":"data.overseasIndex.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.sina-global"},"outputs":["overseasIndexSina"]},{"nodeKey":"bSina","nodeType":"branch","nodeName":"新浪成功?","seq":3},{"nodeKey":"fetchMain","nodeType":"tool","nodeName":"东财主源","handlerKey":"data.overseasIndex.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["overseasIndexMain"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":5},{"nodeKey":"fetchDelay","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.overseasIndex.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["overseasIndexDelay"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"镜像成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["overseasIndexFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"fetchSina"},{"from":"fetchSina","to":"bSina"},{"from":"bSina","to":"end","label":"新浪成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexSina.ok","value":true}},{"from":"bSina","to":"fetchMain","label":"降级东财","priority":2,"isDefault":true},{"from":"fetchMain","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexMain.ok","value":true}},{"from":"b1","to":"fetchDelay","label":"降级镜像","priority":2,"isDefault":true},{"from":"fetchDelay","to":"b2"},{"from":"b2","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.overseasIndexDelay.ok","value":true}},{"from":"b2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":30,"maxLlmCalls":0}}', 256),
  v.status = 'PUBLISHED', v.published_at = NOW(), v.deleted_at = NULL
WHERE w.workflow_key = 'market_overseas_index_v1' AND v.version_no = 2;

DELETE n FROM ai_workflow_nodes n JOIN ai_workflow_versions v ON v.id = n.version_id JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'market_overseas_index_v1' AND v.version_no = 2;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, x.node_key, x.node_type, x.node_name, x.handler_key, x.seq, x.config, x.next_node_key
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
JOIN (
  SELECT 'start' AS node_key, 'start' AS node_type, '开始' AS node_name, NULL AS handler_key, 1 AS seq, NULL AS config, 'fetchSina' AS next_node_key
  UNION ALL SELECT 'fetchSina', 'tool', '新浪全球指数', 'data.overseasIndex.fetch', 2, '{"paramsFrom":"input.paramsBySource.sina-global"}', 'bSina'
  UNION ALL SELECT 'bSina', 'branch', '新浪成功?', NULL, 3, '{}', NULL
  UNION ALL SELECT 'fetchMain', 'tool', '东财主源', 'data.overseasIndex.fetch', 4, '{"paramsFrom":"input.paramsBySource.eastmoney-push2"}', 'b1'
  UNION ALL SELECT 'b1', 'branch', '主源成功?', NULL, 5, '{}', NULL
  UNION ALL SELECT 'fetchDelay', 'tool', '东财延迟镜像', 'data.overseasIndex.fetch', 6, '{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"}', 'b2'
  UNION ALL SELECT 'b2', 'branch', '镜像成功?', NULL, 7, '{}', NULL
  UNION ALL SELECT 'fail', 'rule', '全部失败', 'noop', 8, '{}', 'end'
  UNION ALL SELECT 'end', 'end', '结束', NULL, 9, NULL, NULL
) x
WHERE w.workflow_key = 'market_overseas_index_v1' AND v.version_no = 2;

UPDATE ai_workflows w JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 2
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'market_overseas_index_v1' AND w.deleted_at IS NULL;
