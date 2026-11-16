-- ============================================================
-- 迁移 217: 行情数据获取工作流（只负责源顺序）
--   market_quote_v1   : sina-hq → eastmoney-push2 → 失败标记
--   market_kline_v1   : tencent-ifzq → tencent-qq-proxy → sina-kline → 失败标记
--   market_sector_v1  : mx-data → eastmoney-push2 → eastmoney-push2delay → 失败标记
--
--   口径：
--     1) 节点只写 source 引用（paramsFrom 指向 orchestrator 组装的 input.paramsBySource.*），
--        不写超时/重试（由数据源管理页 data_sources 决定）；
--     2) tool 失败返回 ok=false，branch 用 var.equals 判断并自动降级；
--     3) maxLlmCalls=0：数据获取不占 LLM 配额，也不做用户白名单灰度；
--     4) 幂等：workflow_key 唯一；版本 INSERT IGNORE + UPDATE；节点行先删后插；
--        显式落 PUBLISHED + current_version_id，保证开关打开即可执行。
-- ============================================================

-- ------------------------------------------------------------
-- 1) market_quote_v1（实时行情）
-- ------------------------------------------------------------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'market_quote_v1', '行情数据获取工作流',
        '页管数据源增删启停，工作流只排序：新浪实时行情 → 东财 push2 → 失败标记', 'MARKET_DATA', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE workflow_name = VALUES(workflow_name), description = VALUES(description),
  biz_scene = 'MARKET_DATA', status = 'PUBLISHED', enabled = 1, deleted_at = NULL;

INSERT IGNORE INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"quoteSina","nodeType":"tool","nodeName":"新浪行情","handlerKey":"data.quote.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.sina-hq"},"outputs":["quoteSina"]},{"nodeKey":"q1","nodeType":"branch","nodeName":"新浪成功?","seq":3},{"nodeKey":"quoteEast","nodeType":"tool","nodeName":"东财行情兜底","handlerKey":"data.quote.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["quoteEast"]},{"nodeKey":"q2","nodeType":"branch","nodeName":"东财成功?","seq":5},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":6,"outputs":["quoteFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"quoteSina"},{"from":"quoteSina","to":"q1"},{"from":"q1","to":"end","label":"新浪成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.quoteSina.ok","value":true}},{"from":"q1","to":"quoteEast","label":"降级东财","priority":2,"isDefault":true},{"from":"quoteEast","to":"q2"},{"from":"q2","to":"end","label":"东财成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.quoteEast.ok","value":true}},{"from":"q2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"quoteSina","nodeType":"tool","nodeName":"新浪行情","handlerKey":"data.quote.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.sina-hq"},"outputs":["quoteSina"]},{"nodeKey":"q1","nodeType":"branch","nodeName":"新浪成功?","seq":3},{"nodeKey":"quoteEast","nodeType":"tool","nodeName":"东财行情兜底","handlerKey":"data.quote.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["quoteEast"]},{"nodeKey":"q2","nodeType":"branch","nodeName":"东财成功?","seq":5},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":6,"outputs":["quoteFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"quoteSina"},{"from":"quoteSina","to":"q1"},{"from":"q1","to":"end","label":"新浪成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.quoteSina.ok","value":true}},{"from":"q1","to":"quoteEast","label":"降级东财","priority":2,"isDefault":true},{"from":"quoteEast","to":"q2"},{"from":"q2","to":"end","label":"东财成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.quoteEast.ok","value":true}},{"from":"q2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '行情数据获取工作流 seed（只排序）'
FROM ai_workflows w WHERE w.workflow_key = 'market_quote_v1' AND w.deleted_at IS NULL;

UPDATE ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
SET v.definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"quoteSina","nodeType":"tool","nodeName":"新浪行情","handlerKey":"data.quote.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.sina-hq"},"outputs":["quoteSina"]},{"nodeKey":"q1","nodeType":"branch","nodeName":"新浪成功?","seq":3},{"nodeKey":"quoteEast","nodeType":"tool","nodeName":"东财行情兜底","handlerKey":"data.quote.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["quoteEast"]},{"nodeKey":"q2","nodeType":"branch","nodeName":"东财成功?","seq":5},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":6,"outputs":["quoteFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"quoteSina"},{"from":"quoteSina","to":"q1"},{"from":"q1","to":"end","label":"新浪成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.quoteSina.ok","value":true}},{"from":"q1","to":"quoteEast","label":"降级东财","priority":2,"isDefault":true},{"from":"quoteEast","to":"q2"},{"from":"q2","to":"end","label":"东财成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.quoteEast.ok","value":true}},{"from":"q2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
  v.definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"quoteSina","nodeType":"tool","nodeName":"新浪行情","handlerKey":"data.quote.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.sina-hq"},"outputs":["quoteSina"]},{"nodeKey":"q1","nodeType":"branch","nodeName":"新浪成功?","seq":3},{"nodeKey":"quoteEast","nodeType":"tool","nodeName":"东财行情兜底","handlerKey":"data.quote.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["quoteEast"]},{"nodeKey":"q2","nodeType":"branch","nodeName":"东财成功?","seq":5},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":6,"outputs":["quoteFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":7}],"edges":[{"from":"start","to":"quoteSina"},{"from":"quoteSina","to":"q1"},{"from":"q1","to":"end","label":"新浪成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.quoteSina.ok","value":true}},{"from":"q1","to":"quoteEast","label":"降级东财","priority":2,"isDefault":true},{"from":"quoteEast","to":"q2"},{"from":"q2","to":"end","label":"东财成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.quoteEast.ok","value":true}},{"from":"q2","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
  v.status = 'PUBLISHED', v.published_at = NOW(), v.deleted_at = NULL
WHERE w.workflow_key = 'market_quote_v1' AND v.version_no = 1;

DELETE n FROM ai_workflow_nodes n JOIN ai_workflow_versions v ON v.id = n.version_id JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'market_quote_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, x.node_key, x.node_type, x.node_name, x.handler_key, x.seq, x.config, x.next_node_key
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
JOIN (
  SELECT 'start' AS node_key, 'start' AS node_type, '开始' AS node_name, NULL AS handler_key, 1 AS seq, NULL AS config, 'quoteSina' AS next_node_key
  UNION ALL SELECT 'quoteSina', 'tool', '新浪行情', 'data.quote.fetch', 2, '{"paramsFrom":"input.paramsBySource.sina-hq"}', 'q1'
  UNION ALL SELECT 'q1', 'branch', '新浪成功?', NULL, 3, '{}', NULL
  UNION ALL SELECT 'quoteEast', 'tool', '东财行情兜底', 'data.quote.fetch', 4, '{"paramsFrom":"input.paramsBySource.eastmoney-push2"}', 'q2'
  UNION ALL SELECT 'q2', 'branch', '东财成功?', NULL, 5, '{}', NULL
  UNION ALL SELECT 'fail', 'rule', '全部失败', 'noop', 6, '{}', 'end'
  UNION ALL SELECT 'end', 'end', '结束', NULL, 7, NULL, NULL
) x
WHERE w.workflow_key = 'market_quote_v1' AND v.version_no = 1;

UPDATE ai_workflows w JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'market_quote_v1' AND w.deleted_at IS NULL;

-- ------------------------------------------------------------
-- 2) market_kline_v1（日K）
-- ------------------------------------------------------------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'market_kline_v1', '日K数据获取工作流',
        '页管数据源增删启停，工作流只排序：腾讯主源 → 腾讯备用 → 新浪兜底 → 失败标记', 'MARKET_DATA', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE workflow_name = VALUES(workflow_name), description = VALUES(description),
  biz_scene = 'MARKET_DATA', status = 'PUBLISHED', enabled = 1, deleted_at = NULL;

INSERT IGNORE INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"k1","nodeType":"tool","nodeName":"腾讯主源","handlerKey":"data.kline.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.tencent-ifzq"},"outputs":["klineIfzq"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":3},{"nodeKey":"k2","nodeType":"tool","nodeName":"腾讯备用","handlerKey":"data.kline.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"},"outputs":["klineProxy"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"备用成功?","seq":5},{"nodeKey":"k3","nodeType":"tool","nodeName":"新浪兜底","handlerKey":"data.kline.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.sina-kline"},"outputs":["klineSina"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"兜底成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["klineFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"k1"},{"from":"k1","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineIfzq.ok","value":true}},{"from":"b1","to":"k2","label":"降级备用","priority":2,"isDefault":true},{"from":"k2","to":"b2"},{"from":"b2","to":"end","label":"备用成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineProxy.ok","value":true}},{"from":"b2","to":"k3","label":"降级兜底","priority":2,"isDefault":true},{"from":"k3","to":"b3"},{"from":"b3","to":"end","label":"兜底成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineSina.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"k1","nodeType":"tool","nodeName":"腾讯主源","handlerKey":"data.kline.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.tencent-ifzq"},"outputs":["klineIfzq"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":3},{"nodeKey":"k2","nodeType":"tool","nodeName":"腾讯备用","handlerKey":"data.kline.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"},"outputs":["klineProxy"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"备用成功?","seq":5},{"nodeKey":"k3","nodeType":"tool","nodeName":"新浪兜底","handlerKey":"data.kline.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.sina-kline"},"outputs":["klineSina"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"兜底成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["klineFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"k1"},{"from":"k1","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineIfzq.ok","value":true}},{"from":"b1","to":"k2","label":"降级备用","priority":2,"isDefault":true},{"from":"k2","to":"b2"},{"from":"b2","to":"end","label":"备用成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineProxy.ok","value":true}},{"from":"b2","to":"k3","label":"降级兜底","priority":2,"isDefault":true},{"from":"k3","to":"b3"},{"from":"b3","to":"end","label":"兜底成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineSina.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '日K数据获取工作流 seed（只排序）'
FROM ai_workflows w WHERE w.workflow_key = 'market_kline_v1' AND w.deleted_at IS NULL;

UPDATE ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
SET v.definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"k1","nodeType":"tool","nodeName":"腾讯主源","handlerKey":"data.kline.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.tencent-ifzq"},"outputs":["klineIfzq"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":3},{"nodeKey":"k2","nodeType":"tool","nodeName":"腾讯备用","handlerKey":"data.kline.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"},"outputs":["klineProxy"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"备用成功?","seq":5},{"nodeKey":"k3","nodeType":"tool","nodeName":"新浪兜底","handlerKey":"data.kline.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.sina-kline"},"outputs":["klineSina"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"兜底成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["klineFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"k1"},{"from":"k1","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineIfzq.ok","value":true}},{"from":"b1","to":"k2","label":"降级备用","priority":2,"isDefault":true},{"from":"k2","to":"b2"},{"from":"b2","to":"end","label":"备用成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineProxy.ok","value":true}},{"from":"b2","to":"k3","label":"降级兜底","priority":2,"isDefault":true},{"from":"k3","to":"b3"},{"from":"b3","to":"end","label":"兜底成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineSina.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
  v.definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"k1","nodeType":"tool","nodeName":"腾讯主源","handlerKey":"data.kline.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.tencent-ifzq"},"outputs":["klineIfzq"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":3},{"nodeKey":"k2","nodeType":"tool","nodeName":"腾讯备用","handlerKey":"data.kline.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"},"outputs":["klineProxy"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"备用成功?","seq":5},{"nodeKey":"k3","nodeType":"tool","nodeName":"新浪兜底","handlerKey":"data.kline.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.sina-kline"},"outputs":["klineSina"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"兜底成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["klineFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"k1"},{"from":"k1","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineIfzq.ok","value":true}},{"from":"b1","to":"k2","label":"降级备用","priority":2,"isDefault":true},{"from":"k2","to":"b2"},{"from":"b2","to":"end","label":"备用成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineProxy.ok","value":true}},{"from":"b2","to":"k3","label":"降级兜底","priority":2,"isDefault":true},{"from":"k3","to":"b3"},{"from":"b3","to":"end","label":"兜底成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineSina.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
  v.status = 'PUBLISHED', v.published_at = NOW(), v.deleted_at = NULL
WHERE w.workflow_key = 'market_kline_v1' AND v.version_no = 1;

DELETE n FROM ai_workflow_nodes n JOIN ai_workflow_versions v ON v.id = n.version_id JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'market_kline_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, x.node_key, x.node_type, x.node_name, x.handler_key, x.seq, x.config, x.next_node_key
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
JOIN (
  SELECT 'start' AS node_key, 'start' AS node_type, '开始' AS node_name, NULL AS handler_key, 1 AS seq, NULL AS config, 'k1' AS next_node_key
  UNION ALL SELECT 'k1', 'tool', '腾讯主源', 'data.kline.fetch', 2, '{"paramsFrom":"input.paramsBySource.tencent-ifzq"}', 'b1'
  UNION ALL SELECT 'b1', 'branch', '主源成功?', NULL, 3, '{}', NULL
  UNION ALL SELECT 'k2', 'tool', '腾讯备用', 'data.kline.fetch', 4, '{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"}', 'b2'
  UNION ALL SELECT 'b2', 'branch', '备用成功?', NULL, 5, '{}', NULL
  UNION ALL SELECT 'k3', 'tool', '新浪兜底', 'data.kline.fetch', 6, '{"paramsFrom":"input.paramsBySource.sina-kline"}', 'b3'
  UNION ALL SELECT 'b3', 'branch', '兜底成功?', NULL, 7, '{}', NULL
  UNION ALL SELECT 'fail', 'rule', '全部失败', 'noop', 8, '{}', 'end'
  UNION ALL SELECT 'end', 'end', '结束', NULL, 9, NULL, NULL
) x
WHERE w.workflow_key = 'market_kline_v1' AND v.version_no = 1;

UPDATE ai_workflows w JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'market_kline_v1' AND w.deleted_at IS NULL;

-- ------------------------------------------------------------
-- 3) market_sector_v1（板块）
-- ------------------------------------------------------------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'market_sector_v1', '板块数据获取工作流',
        '页管数据源增删启停，工作流只排序：妙想 → 东财 push2 → 东财延迟镜像 → 失败标记', 'MARKET_DATA', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE workflow_name = VALUES(workflow_name), description = VALUES(description),
  biz_scene = 'MARKET_DATA', status = 'PUBLISHED', enabled = 1, deleted_at = NULL;

INSERT IGNORE INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"s1","nodeType":"tool","nodeName":"妙想板块","handlerKey":"data.sector.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.mx-data"},"outputs":["sectorMx"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"妙想成功?","seq":3},{"nodeKey":"s2","nodeType":"tool","nodeName":"东财板块","handlerKey":"data.sector.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["sectorEast"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"东财成功?","seq":5},{"nodeKey":"s3","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.sector.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["sectorDelay"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"镜像成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["sectorFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"s1"},{"from":"s1","to":"b1"},{"from":"b1","to":"end","label":"妙想成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorMx.ok","value":true}},{"from":"b1","to":"s2","label":"降级东财","priority":2,"isDefault":true},{"from":"s2","to":"b2"},{"from":"b2","to":"end","label":"东财成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorEast.ok","value":true}},{"from":"b2","to":"s3","label":"降级镜像","priority":2,"isDefault":true},{"from":"s3","to":"b3"},{"from":"b3","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorDelay.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"s1","nodeType":"tool","nodeName":"妙想板块","handlerKey":"data.sector.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.mx-data"},"outputs":["sectorMx"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"妙想成功?","seq":3},{"nodeKey":"s2","nodeType":"tool","nodeName":"东财板块","handlerKey":"data.sector.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["sectorEast"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"东财成功?","seq":5},{"nodeKey":"s3","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.sector.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["sectorDelay"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"镜像成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["sectorFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"s1"},{"from":"s1","to":"b1"},{"from":"b1","to":"end","label":"妙想成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorMx.ok","value":true}},{"from":"b1","to":"s2","label":"降级东财","priority":2,"isDefault":true},{"from":"s2","to":"b2"},{"from":"b2","to":"end","label":"东财成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorEast.ok","value":true}},{"from":"b2","to":"s3","label":"降级镜像","priority":2,"isDefault":true},{"from":"s3","to":"b3"},{"from":"b3","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorDelay.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '板块数据获取工作流 seed（只排序）'
FROM ai_workflows w WHERE w.workflow_key = 'market_sector_v1' AND w.deleted_at IS NULL;

UPDATE ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
SET v.definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"s1","nodeType":"tool","nodeName":"妙想板块","handlerKey":"data.sector.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.mx-data"},"outputs":["sectorMx"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"妙想成功?","seq":3},{"nodeKey":"s2","nodeType":"tool","nodeName":"东财板块","handlerKey":"data.sector.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["sectorEast"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"东财成功?","seq":5},{"nodeKey":"s3","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.sector.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["sectorDelay"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"镜像成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["sectorFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"s1"},{"from":"s1","to":"b1"},{"from":"b1","to":"end","label":"妙想成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorMx.ok","value":true}},{"from":"b1","to":"s2","label":"降级东财","priority":2,"isDefault":true},{"from":"s2","to":"b2"},{"from":"b2","to":"end","label":"东财成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorEast.ok","value":true}},{"from":"b2","to":"s3","label":"降级镜像","priority":2,"isDefault":true},{"from":"s3","to":"b3"},{"from":"b3","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorDelay.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
  v.definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"s1","nodeType":"tool","nodeName":"妙想板块","handlerKey":"data.sector.fetch","seq":2,"config":{"paramsFrom":"input.paramsBySource.mx-data"},"outputs":["sectorMx"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"妙想成功?","seq":3},{"nodeKey":"s2","nodeType":"tool","nodeName":"东财板块","handlerKey":"data.sector.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2"},"outputs":["sectorEast"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"东财成功?","seq":5},{"nodeKey":"s3","nodeType":"tool","nodeName":"东财延迟镜像","handlerKey":"data.sector.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"},"outputs":["sectorDelay"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"镜像成功?","seq":7},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":8,"outputs":["sectorFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":9}],"edges":[{"from":"start","to":"s1"},{"from":"s1","to":"b1"},{"from":"b1","to":"end","label":"妙想成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorMx.ok","value":true}},{"from":"b1","to":"s2","label":"降级东财","priority":2,"isDefault":true},{"from":"s2","to":"b2"},{"from":"b2","to":"end","label":"东财成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorEast.ok","value":true}},{"from":"b2","to":"s3","label":"降级镜像","priority":2,"isDefault":true},{"from":"s3","to":"b3"},{"from":"b3","to":"end","label":"镜像成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.sectorDelay.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
  v.status = 'PUBLISHED', v.published_at = NOW(), v.deleted_at = NULL
WHERE w.workflow_key = 'market_sector_v1' AND v.version_no = 1;

DELETE n FROM ai_workflow_nodes n JOIN ai_workflow_versions v ON v.id = n.version_id JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'market_sector_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, x.node_key, x.node_type, x.node_name, x.handler_key, x.seq, x.config, x.next_node_key
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
JOIN (
  SELECT 'start' AS node_key, 'start' AS node_type, '开始' AS node_name, NULL AS handler_key, 1 AS seq, NULL AS config, 's1' AS next_node_key
  UNION ALL SELECT 's1', 'tool', '妙想板块', 'data.sector.fetch', 2, '{"paramsFrom":"input.paramsBySource.mx-data"}', 'b1'
  UNION ALL SELECT 'b1', 'branch', '妙想成功?', NULL, 3, '{}', NULL
  UNION ALL SELECT 's2', 'tool', '东财板块', 'data.sector.fetch', 4, '{"paramsFrom":"input.paramsBySource.eastmoney-push2"}', 'b2'
  UNION ALL SELECT 'b2', 'branch', '东财成功?', NULL, 5, '{}', NULL
  UNION ALL SELECT 's3', 'tool', '东财延迟镜像', 'data.sector.fetch', 6, '{"paramsFrom":"input.paramsBySource.eastmoney-push2delay"}', 'b3'
  UNION ALL SELECT 'b3', 'branch', '镜像成功?', NULL, 7, '{}', NULL
  UNION ALL SELECT 'fail', 'rule', '全部失败', 'noop', 8, '{}', 'end'
  UNION ALL SELECT 'end', 'end', '结束', NULL, 9, NULL, NULL
) x
WHERE w.workflow_key = 'market_sector_v1' AND v.version_no = 1;

UPDATE ai_workflows w JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'market_sector_v1' AND w.deleted_at IS NULL;
