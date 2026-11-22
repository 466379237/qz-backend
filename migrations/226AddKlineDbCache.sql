-- ============================================================
-- 迁移 226: 股票日K本地缓存 + 行情工作流 DB 优先（market_kline_v1 v2）
--   口径：
--     1) 日K（前复权）落库到 stock_daily_bars，按 (code, adjust, trade_date) 幂等；
--     2) 工作流 market_kline_v1 增加首节点 data.kline.cache：
--        盘后/非交易日且库中数据齐 → 直接返回；否则走腾讯主源 → 备用 → 新浪兜底；
--     3) 外部取数成功后由 data.kline.fetch 内部 best-effort 回写本表（本迁移不建写节点）；
--     4) 开关 market_kline_db_cache_enabled（默认 true）可一键回退纯外部取数；
--     5) 幂等：CREATE TABLE IF NOT EXISTS / ON DUPLICATE KEY UPDATE / 版本号唯一。
-- ============================================================

-- ------------------------------------------------------------
-- 1) 日K缓存表
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock_daily_bars (
  id BIGINT NOT NULL AUTO_INCREMENT,
  stock_code VARCHAR(10) NOT NULL COMMENT '6 位证券代码',
  adjust_type VARCHAR(8) NOT NULL DEFAULT 'qfq' COMMENT '复权口径（当前仅 qfq）',
  trade_date DATE NOT NULL COMMENT '交易日',
  open DECIMAL(12,3) NOT NULL,
  high DECIMAL(12,3) NOT NULL,
  low DECIMAL(12,3) NOT NULL,
  close DECIMAL(12,3) NOT NULL,
  volume BIGINT NOT NULL DEFAULT 0 COMMENT '成交量（手，与腾讯源口径一致）',
  amount DECIMAL(20,2) NULL,
  source VARCHAR(32) NOT NULL DEFAULT '' COMMENT '最近一次写入的 data_sources.source_key',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_sdb_code_adjust_date (stock_code, adjust_type, trade_date),
  KEY idx_sdb_date (trade_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股票日K本地缓存（工作流 DB 优先取数）';

-- ------------------------------------------------------------
-- 2) 注册只读工具 data.kline.cache
-- ------------------------------------------------------------
INSERT INTO ai_tools (uuid, tool_key, tool_name, tool_group, risk_level, status, ai_enabled, read_only, audit_visible, owner_module, capability_brief, input_schema, output_summary)
VALUES
  (UUID(), 'data.kline.cache', '本地日K缓存读取', 'QUOTE', 'READ', 'ACTIVE', 1, 1, 1, 'modules/data-fetch',
   '{"key":"data.kline.cache","name":"本地日K缓存读取","summary":"从 stock_daily_bars 读取已缓存的日K；缓存未命中返回 ok=false，交给外部源","inputSchema":{"type":"object","required":["code"],"properties":{"code":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":500},"source":{"type":"string"}},"additionalProperties":false}}',
   '{"type":"object","required":["code"],"properties":{"code":{"type":"string","description":"6 位证券代码"},"limit":{"type":"integer","minimum":1,"maximum":500},"source":{"type":"string","description":"工作流注入的来源标识（db-cache），仅占位不参与查询"}},"additionalProperties":false}',
   '返回 {ok,source,code,rows?,complete?,reason?}；ok=false 表示缓存未命中（CACHE_DISABLED/INTRADAY_REFRESH/CACHE_INCOMPLETE/CACHE_STALE）')
ON DUPLICATE KEY UPDATE
  tool_name = VALUES(tool_name),
  tool_group = VALUES(tool_group),
  capability_brief = VALUES(capability_brief),
  input_schema = VALUES(input_schema),
  output_summary = VALUES(output_summary);

-- ------------------------------------------------------------
-- 3) 发布 market_kline_v1 v2（DB 缓存优先）
-- ------------------------------------------------------------
INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 2,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"klineCache","nodeType":"tool","nodeName":"数据库日K缓存","handlerKey":"data.kline.cache","seq":2,"config":{"paramsFrom":"input.paramsBySource.db-cache"},"outputs":["klineCache"]},{"nodeKey":"b0","nodeType":"branch","nodeName":"缓存命中?","seq":3},{"nodeKey":"k1","nodeType":"tool","nodeName":"腾讯主源","handlerKey":"data.kline.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.tencent-ifzq"},"outputs":["klineIfzq"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":5},{"nodeKey":"k2","nodeType":"tool","nodeName":"腾讯备用","handlerKey":"data.kline.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"},"outputs":["klineProxy"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"备用成功?","seq":7},{"nodeKey":"k3","nodeType":"tool","nodeName":"新浪兜底","handlerKey":"data.kline.fetch","seq":8,"config":{"paramsFrom":"input.paramsBySource.sina-kline"},"outputs":["klineSina"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"兜底成功?","seq":9},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":10,"outputs":["klineFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":11}],"edges":[{"from":"start","to":"klineCache"},{"from":"klineCache","to":"b0"},{"from":"b0","to":"end","label":"缓存命中","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineCache.ok","value":true}},{"from":"b0","to":"k1","label":"缓存未命中","priority":2,"isDefault":true},{"from":"k1","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineIfzq.ok","value":true}},{"from":"b1","to":"k2","label":"降级备用","priority":2,"isDefault":true},{"from":"k2","to":"b2"},{"from":"b2","to":"end","label":"备用成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineProxy.ok","value":true}},{"from":"b2","to":"k3","label":"降级兜底","priority":2,"isDefault":true},{"from":"k3","to":"b3"},{"from":"b3","to":"end","label":"兜底成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineSina.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"klineCache","nodeType":"tool","nodeName":"数据库日K缓存","handlerKey":"data.kline.cache","seq":2,"config":{"paramsFrom":"input.paramsBySource.db-cache"},"outputs":["klineCache"]},{"nodeKey":"b0","nodeType":"branch","nodeName":"缓存命中?","seq":3},{"nodeKey":"k1","nodeType":"tool","nodeName":"腾讯主源","handlerKey":"data.kline.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.tencent-ifzq"},"outputs":["klineIfzq"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":5},{"nodeKey":"k2","nodeType":"tool","nodeName":"腾讯备用","handlerKey":"data.kline.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"},"outputs":["klineProxy"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"备用成功?","seq":7},{"nodeKey":"k3","nodeType":"tool","nodeName":"新浪兜底","handlerKey":"data.kline.fetch","seq":8,"config":{"paramsFrom":"input.paramsBySource.sina-kline"},"outputs":["klineSina"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"兜底成功?","seq":9},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":10,"outputs":["klineFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":11}],"edges":[{"from":"start","to":"klineCache"},{"from":"klineCache","to":"b0"},{"from":"b0","to":"end","label":"缓存命中","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineCache.ok","value":true}},{"from":"b0","to":"k1","label":"缓存未命中","priority":2,"isDefault":true},{"from":"k1","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineIfzq.ok","value":true}},{"from":"b1","to":"k2","label":"降级备用","priority":2,"isDefault":true},{"from":"k2","to":"b2"},{"from":"b2","to":"end","label":"备用成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineProxy.ok","value":true}},{"from":"b2","to":"k3","label":"降级兜底","priority":2,"isDefault":true},{"from":"k3","to":"b3"},{"from":"b3","to":"end","label":"兜底成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineSina.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '日K DB 缓存优先（v2）'
FROM ai_workflows w
WHERE w.workflow_key = 'market_kline_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"klineCache","nodeType":"tool","nodeName":"数据库日K缓存","handlerKey":"data.kline.cache","seq":2,"config":{"paramsFrom":"input.paramsBySource.db-cache"},"outputs":["klineCache"]},{"nodeKey":"b0","nodeType":"branch","nodeName":"缓存命中?","seq":3},{"nodeKey":"k1","nodeType":"tool","nodeName":"腾讯主源","handlerKey":"data.kline.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.tencent-ifzq"},"outputs":["klineIfzq"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":5},{"nodeKey":"k2","nodeType":"tool","nodeName":"腾讯备用","handlerKey":"data.kline.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"},"outputs":["klineProxy"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"备用成功?","seq":7},{"nodeKey":"k3","nodeType":"tool","nodeName":"新浪兜底","handlerKey":"data.kline.fetch","seq":8,"config":{"paramsFrom":"input.paramsBySource.sina-kline"},"outputs":["klineSina"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"兜底成功?","seq":9},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":10,"outputs":["klineFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":11}],"edges":[{"from":"start","to":"klineCache"},{"from":"klineCache","to":"b0"},{"from":"b0","to":"end","label":"缓存命中","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineCache.ok","value":true}},{"from":"b0","to":"k1","label":"缓存未命中","priority":2,"isDefault":true},{"from":"k1","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineIfzq.ok","value":true}},{"from":"b1","to":"k2","label":"降级备用","priority":2,"isDefault":true},{"from":"k2","to":"b2"},{"from":"b2","to":"end","label":"备用成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineProxy.ok","value":true}},{"from":"b2","to":"k3","label":"降级兜底","priority":2,"isDefault":true},{"from":"k3","to":"b3"},{"from":"b3","to":"end","label":"兜底成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineSina.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"klineCache","nodeType":"tool","nodeName":"数据库日K缓存","handlerKey":"data.kline.cache","seq":2,"config":{"paramsFrom":"input.paramsBySource.db-cache"},"outputs":["klineCache"]},{"nodeKey":"b0","nodeType":"branch","nodeName":"缓存命中?","seq":3},{"nodeKey":"k1","nodeType":"tool","nodeName":"腾讯主源","handlerKey":"data.kline.fetch","seq":4,"config":{"paramsFrom":"input.paramsBySource.tencent-ifzq"},"outputs":["klineIfzq"]},{"nodeKey":"b1","nodeType":"branch","nodeName":"主源成功?","seq":5},{"nodeKey":"k2","nodeType":"tool","nodeName":"腾讯备用","handlerKey":"data.kline.fetch","seq":6,"config":{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"},"outputs":["klineProxy"]},{"nodeKey":"b2","nodeType":"branch","nodeName":"备用成功?","seq":7},{"nodeKey":"k3","nodeType":"tool","nodeName":"新浪兜底","handlerKey":"data.kline.fetch","seq":8,"config":{"paramsFrom":"input.paramsBySource.sina-kline"},"outputs":["klineSina"]},{"nodeKey":"b3","nodeType":"branch","nodeName":"兜底成功?","seq":9},{"nodeKey":"fail","nodeType":"rule","nodeName":"全部失败","handlerKey":"noop","seq":10,"outputs":["klineFail"]},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":11}],"edges":[{"from":"start","to":"klineCache"},{"from":"klineCache","to":"b0"},{"from":"b0","to":"end","label":"缓存命中","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineCache.ok","value":true}},{"from":"b0","to":"k1","label":"缓存未命中","priority":2,"isDefault":true},{"from":"k1","to":"b1"},{"from":"b1","to":"end","label":"主源成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineIfzq.ok","value":true}},{"from":"b1","to":"k2","label":"降级备用","priority":2,"isDefault":true},{"from":"k2","to":"b2"},{"from":"b2","to":"end","label":"备用成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineProxy.ok","value":true}},{"from":"b2","to":"k3","label":"降级兜底","priority":2,"isDefault":true},{"from":"k3","to":"b3"},{"from":"b3","to":"end","label":"兜底成功","priority":1,"conditionKey":"var.equals","conditionArgs":{"source":"vars.klineSina.ok","value":true}},{"from":"b3","to":"fail","label":"全部失败","priority":2,"isDefault":true},{"from":"fail","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":0}}', 256),
  status = 'PUBLISHED',
  published_at = NOW(),
  remark = VALUES(remark),
  deleted_at = NULL;

-- 归档其它已发布版本（最多一个 PUBLISHED）
UPDATE ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
SET v.status = 'ARCHIVED'
WHERE w.workflow_key = 'market_kline_v1' AND v.version_no <> 2 AND v.status = 'PUBLISHED';

-- 回指当前生效版本（不动 enabled 灰度）
UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 2
SET w.current_version_id = v.id,
    w.status = 'PUBLISHED',
    w.description = '数据库缓存优先（盘后读库）→ 腾讯主源 → 腾讯备用 → 新浪兜底 → 失败标记',
    w.updated_at = NOW()
WHERE w.workflow_key = 'market_kline_v1' AND w.deleted_at IS NULL;

-- 摊平节点行（编辑器与运行期都读这张表）
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, x.node_key, x.node_type, x.node_name, x.handler_key, x.seq, x.config, x.next_node_key
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
JOIN (
  SELECT 'start' AS node_key, 'start' AS node_type, '开始' AS node_name, NULL AS handler_key, 1 AS seq, NULL AS config, 'klineCache' AS next_node_key
  UNION ALL SELECT 'klineCache', 'tool', '数据库日K缓存', 'data.kline.cache', 2, '{"paramsFrom":"input.paramsBySource.db-cache"}', 'b0'
  UNION ALL SELECT 'b0', 'branch', '缓存命中?', NULL, 3, '{}', NULL
  UNION ALL SELECT 'k1', 'tool', '腾讯主源', 'data.kline.fetch', 4, '{"paramsFrom":"input.paramsBySource.tencent-ifzq"}', 'b1'
  UNION ALL SELECT 'b1', 'branch', '主源成功?', NULL, 5, '{}', NULL
  UNION ALL SELECT 'k2', 'tool', '腾讯备用', 'data.kline.fetch', 6, '{"paramsFrom":"input.paramsBySource.tencent-qq-proxy"}', 'b2'
  UNION ALL SELECT 'b2', 'branch', '备用成功?', NULL, 7, '{}', NULL
  UNION ALL SELECT 'k3', 'tool', '新浪兜底', 'data.kline.fetch', 8, '{"paramsFrom":"input.paramsBySource.sina-kline"}', 'b3'
  UNION ALL SELECT 'b3', 'branch', '兜底成功?', NULL, 9, '{}', NULL
  UNION ALL SELECT 'fail', 'rule', '全部失败', 'noop', 10, '{}', 'end'
  UNION ALL SELECT 'end', 'end', '结束', NULL, 11, NULL, NULL
) x
WHERE w.workflow_key = 'market_kline_v1' AND v.version_no = 2
ON DUPLICATE KEY UPDATE
  node_type = VALUES(node_type),
  node_name = VALUES(node_name),
  handler_key = VALUES(handler_key),
  seq = VALUES(seq),
  config = VALUES(config),
  next_node_key = VALUES(next_node_key);

-- ------------------------------------------------------------
-- 4) 开关配置（置 false 回退纯外部取数）
-- ------------------------------------------------------------
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'market_kline_db_cache_enabled',
  'true',
  '日K数据库缓存',
  'market_data',
  '行情工作流是否优先读取 stock_daily_bars 本地缓存（盘后/非交易日生效；置 false 回退纯外部取数）',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'market_kline_db_cache_enabled' AND deleted_at IS NULL
);
