-- ============================================================
-- 迁移脚本 164: 只读工具注册表 ai_tools + 12 条 P0 只读工具 seed
-- 口径（A2/A3）：
--   1) 注册表是接口清单的唯一事实源，登记即可审计可见（audit_visible=1）；
--   2) 「可被模型调用」由 ai_enabled 逐条放开，默认 0；P0 只有前 7 条为 1；
--   3) P0 只登记只读工具，risk_level 全部为 READ、read_only=1，写接口 P1 才登记；
--   4) capability_brief 只含 key/name/summary/inputSchema，绝不含 url / method / route_path。
-- 幂等性：
--   tool_key 唯一键保证不重复；冲突时只刷新展示类字段（名称/分组/说明/schema），
--   不覆盖 ai_enabled / status / risk_level / read_only，避免重跑把运营手工开的工具关掉。
-- ============================================================

CREATE TABLE IF NOT EXISTS ai_tools (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  tool_key VARCHAR(64) NOT NULL COMMENT '模型唯一可见标识，如 quote.get',
  tool_name VARCHAR(128) NOT NULL COMMENT '中文名',
  tool_group VARCHAR(32) NOT NULL COMMENT 'QUOTE/PORTFOLIO/SECTOR/FUNDAMENTAL/STRATEGY/REVIEW',
  risk_level VARCHAR(16) NOT NULL DEFAULT 'READ' COMMENT 'P0 只允许 READ',
  status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' COMMENT 'ACTIVE/DISABLED/RESERVED',
  ai_enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT '白名单开关，默认关',
  read_only TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'P0 恒为 1；WRITE 工具必须为 0',
  audit_visible TINYINT(1) NOT NULL DEFAULT 1 COMMENT '登记即可审计可见',
  owner_module VARCHAR(64) NOT NULL COMMENT '归属模块，如 data-analysis/quote',
  capability_brief JSON DEFAULT NULL COMMENT '只含 key/name/summary/inputSchema，不含 url/method',
  input_schema JSON DEFAULT NULL COMMENT 'JSON Schema 子集（type/required/enum/description）',
  output_summary VARCHAR(500) DEFAULT NULL COMMENT '返回结构的人话描述',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_tool_uuid (uuid),
  UNIQUE KEY uk_ai_tool_key (tool_key),
  KEY idx_ai_tool_group_enabled (tool_group, ai_enabled),
  KEY idx_ai_tool_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='只读工具注册表（接口注册制事实源）';

INSERT INTO ai_tools (uuid, tool_key, tool_name, tool_group, risk_level, status, ai_enabled, read_only, audit_visible, owner_module, capability_brief, input_schema, output_summary)
VALUES
  (UUID(), 'quote.get', '行情快照', 'QUOTE', 'READ', 'ACTIVE', 1, 1, 1, 'data-analysis/quote',
   '{"key":"quote.get","name":"行情快照","summary":"按股票代码或名称取最新价、涨跌幅、数据日期","inputSchema":{"type":"object","required":["keyword"],"properties":{"keyword":{"type":"string","description":"股票代码或名称"}}}}',
   '{"type":"object","required":["keyword"],"properties":{"keyword":{"type":"string","description":"股票代码或名称"}},"additionalProperties":false}',
   '返回 code/name/latestPrice/changePercent/dataDate 等行情快照字段'),
  (UUID(), 'stockpool.list', '股池列表', 'PORTFOLIO', 'READ', 'ACTIVE', 1, 1, 1, 'services/stockPool',
   '{"key":"stockpool.list","name":"股池列表","summary":"按用户取股池股票，可按代码/名称/类型过滤","inputSchema":{"type":"object","properties":{"keyword":{"type":"string"},"securityType":{"type":"string","enum":["STOCK","ETF","CB"]},"page":{"type":"integer","minimum":1},"pageSize":{"type":"integer","minimum":1,"maximum":200}}}}',
   '{"type":"object","properties":{"keyword":{"type":"string"},"securityType":{"type":"string","enum":["STOCK","ETF","CB"]},"page":{"type":"integer","minimum":1},"pageSize":{"type":"integer","minimum":1,"maximum":200}},"additionalProperties":false}',
   '返回 {list,total,page,pageSize}，item 含 stockCode/stockName/securityType/latestPrice'),
  (UUID(), 'holding.list', '持仓列表', 'PORTFOLIO', 'READ', 'ACTIVE', 1, 1, 1, 'services/holding',
   '{"key":"holding.list","name":"持仓列表","summary":"取当前持仓与浮动盈亏","inputSchema":{"type":"object","properties":{"stockCode":{"type":"string"}}}}',
   '{"type":"object","properties":{"stockCode":{"type":"string"}},"additionalProperties":false}',
   '返回持仓条目，含 stockCode/quantity/costPrice/marketValue/unrealizedPnl'),
  (UUID(), 'sector.heat', '板块热度', 'SECTOR', 'READ', 'ACTIVE', 1, 1, 1, 'services/monthlySector',
   '{"key":"sector.heat","name":"板块热度","summary":"取当前板块热度与冷热分层","inputSchema":{"type":"object","properties":{}}}',
   '{"type":"object","properties":{},"additionalProperties":false}',
   '返回板块名称、热度分值、分层（热/温/冷）'),
  (UUID(), 'holder.trend', '股东户数趋势', 'FUNDAMENTAL', 'READ', 'ACTIVE', 1, 1, 1, 'services/stockHolder',
   '{"key":"holder.trend","name":"股东户数趋势","summary":"按股票代码取股东户数变化趋势","inputSchema":{"type":"object","required":["stockCode"],"properties":{"stockCode":{"type":"string","description":"6 位股票代码"}}}}',
   '{"type":"object","required":["stockCode"],"properties":{"stockCode":{"type":"string","pattern":"^[0-9]{6}$"}},"additionalProperties":false}',
   '返回报告期序列与户数变化率'),
  (UUID(), 'margin.info', '融资融券', 'FUNDAMENTAL', 'READ', 'ACTIVE', 1, 1, 1, 'services/stockMargin',
   '{"key":"margin.info","name":"融资融券","summary":"按股票代码取融资余额、融券余额与变化","inputSchema":{"type":"object","required":["stockCode"],"properties":{"stockCode":{"type":"string"},"stockName":{"type":"string"}}}}',
   '{"type":"object","required":["stockCode"],"properties":{"stockCode":{"type":"string"},"stockName":{"type":"string"}},"additionalProperties":false}',
   '返回融资余额/融券余额/占比及近期变化'),
  (UUID(), 'strategy.directions', '战法方向', 'STRATEGY', 'READ', 'ACTIVE', 1, 1, 1, 'services/strategyIndicator',
   '{"key":"strategy.directions","name":"战法方向","summary":"按股票代码取最近一次战法 signal/values","inputSchema":{"type":"object","required":["stockCodes"],"properties":{"stockCodes":{"type":"array","items":{"type":"string"},"maxItems":20}}}}',
   '{"type":"object","required":["stockCodes"],"properties":{"stockCodes":{"type":"array","items":{"type":"string"},"maxItems":20}},"additionalProperties":false}',
   '返回每只股票的战法名称、signal 与各维度取值'),
  (UUID(), 'hotspot.latestWeekly', '最新周度热点', 'SECTOR', 'READ', 'ACTIVE', 0, 1, 1, 'services/hotspot',
   '{"key":"hotspot.latestWeekly","name":"最新周度热点","summary":"取最近一次周度热点分析结果","inputSchema":{"type":"object","properties":{}}}',
   '{"type":"object","properties":{},"additionalProperties":false}',
   '返回周度分析批次、板块与结论摘要'),
  (UUID(), 'review.records', '复盘记录', 'REVIEW', 'READ', 'ACTIVE', 0, 1, 1, 'providers/review',
   '{"key":"review.records","name":"复盘记录","summary":"按用户与时间范围取历史复盘记录","inputSchema":{"type":"object","properties":{"startDate":{"type":"string","format":"date"},"endDate":{"type":"string","format":"date"},"page":{"type":"integer","minimum":1},"pageSize":{"type":"integer","minimum":1,"maximum":200}}}}',
   '{"type":"object","properties":{"startDate":{"type":"string","format":"date"},"endDate":{"type":"string","format":"date"},"page":{"type":"integer","minimum":1},"pageSize":{"type":"integer","minimum":1,"maximum":200}},"additionalProperties":false}',
   '返回 {list,total}，item 含日期、结论、市场状态'),
  (UUID(), 'kline.daily', '日K线', 'QUOTE', 'READ', 'ACTIVE', 0, 1, 1, 'providers/stockKline',
   '{"key":"kline.daily","name":"日K线","summary":"按股票代码取最近 N 个交易日日K","inputSchema":{"type":"object","required":["stockCode"],"properties":{"stockCode":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":250}}}}',
   '{"type":"object","required":["stockCode"],"properties":{"stockCode":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":250}},"additionalProperties":false}',
   '返回开高低收、成交量、成交额序列'),
  (UUID(), 'calendar.events', '日历事件', 'REVIEW', 'READ', 'ACTIVE', 0, 1, 1, 'services/calendarEvent',
   '{"key":"calendar.events","name":"日历事件","summary":"按用户取日历事件（可按日期范围过滤）","inputSchema":{"type":"object","properties":{"startDate":{"type":"string","format":"date"},"endDate":{"type":"string","format":"date"}}}}',
   '{"type":"object","properties":{"startDate":{"type":"string","format":"date"},"endDate":{"type":"string","format":"date"}},"additionalProperties":false}',
   '返回事件列表，含日期、优先级、标题、状态'),
  (UUID(), 'dot.quotes', '做T行情', 'QUOTE', 'READ', 'ACTIVE', 0, 1, 1, 'services/doTQuote',
   '{"key":"dot.quotes","name":"做T行情","summary":"取做T监听名单相关的最新行情","inputSchema":{"type":"object","properties":{"stockCodes":{"type":"array","items":{"type":"string"}}}}}',
   '{"type":"object","properties":{"stockCodes":{"type":"array","items":{"type":"string"}}},"additionalProperties":false}',
   '返回做T候选股票的实时价与涨跌幅')
ON DUPLICATE KEY UPDATE
  tool_name = VALUES(tool_name),
  tool_group = VALUES(tool_group),
  owner_module = VALUES(owner_module),
  capability_brief = VALUES(capability_brief),
  input_schema = VALUES(input_schema),
  output_summary = VALUES(output_summary),
  updated_at = NOW();
