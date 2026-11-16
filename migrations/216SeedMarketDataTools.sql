-- ============================================================
-- 迁移 216: 行情数据获取只读工具登记（data.quote.fetch / data.kline.fetch / data.sector.fetch）
--   口径：
--     1) 三个工具都只读（risk_level=READ、read_only=1），登记即可审计可见；
--     2) 幂等：tool_key 唯一，冲突时只刷新展示/入参字段，不覆盖 ai_enabled / status，
--        避免重跑把运营手工开关改掉；
--     3) 失败语义：源不可用返回 {ok:false}，不抛错（branch 才能降级）。
-- ============================================================

INSERT INTO ai_tools (uuid, tool_key, tool_name, tool_group, risk_level, status, ai_enabled, read_only, audit_visible, owner_module, capability_brief, input_schema, output_summary)
VALUES
  (UUID(), 'data.quote.fetch', '单源实时行情获取', 'QUOTE', 'READ', 'ACTIVE', 1, 1, 1, 'modules/data-fetch/adapters',
   '{"key":"data.quote.fetch","name":"单源实时行情获取","summary":"按指定数据源获取 1-50 只证券的实时行情，源不可用时返回 ok=false","inputSchema":{"type":"object","required":["codes","source"],"properties":{"codes":{"type":"array","minItems":1,"maxItems":50,"items":{"type":"string"}},"source":{"type":"string"}},"additionalProperties":false}}',
   '{"type":"object","required":["codes","source"],"properties":{"codes":{"type":"array","minItems":1,"maxItems":50,"items":{"type":"string","description":"6 位证券代码"}},"source":{"type":"string","description":"data_sources.source_key"}},"additionalProperties":false}',
   '返回 {ok,source,quotes?,prices?,error?}；源停用/不存在时 ok=false 且 error=SOURCE_DISABLED/SOURCE_NOT_FOUND'),

  (UUID(), 'data.kline.fetch', '单源日K获取', 'QUOTE', 'READ', 'ACTIVE', 1, 1, 1, 'modules/data-fetch/adapters',
   '{"key":"data.kline.fetch","name":"单源日K获取","summary":"按指定数据源获取单只证券日K，源不可用时返回 ok=false","inputSchema":{"type":"object","required":["code","source"],"properties":{"code":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":500},"source":{"type":"string"}},"additionalProperties":false}}',
   '{"type":"object","required":["code","source"],"properties":{"code":{"type":"string","description":"6 位证券代码"},"limit":{"type":"integer","minimum":1,"maximum":500},"source":{"type":"string","description":"data_sources.source_key"}},"additionalProperties":false}',
   '返回 {ok,source,rows?,error?}；rows 为 [{date,open,close,high,low,volume,amount}]，volume 单位「手」'),

  (UUID(), 'data.sector.fetch', '单源板块数据获取', 'SECTOR', 'READ', 'ACTIVE', 1, 1, 1, 'modules/data-fetch/adapters',
   '{"key":"data.sector.fetch","name":"单源板块数据获取","summary":"按指定数据源获取板块收盘序列或日K，源不可用时返回 ok=false","inputSchema":{"type":"object","required":["source"],"properties":{"boardCode":{"type":"string"},"boardName":{"type":"string"},"source":{"type":"string"}},"additionalProperties":false}}',
   '{"type":"object","required":["source"],"properties":{"boardCode":{"type":"string","description":"东财板块代码（BK 开头）"},"boardName":{"type":"string","description":"板块名称（妙想源必填）"},"source":{"type":"string","description":"data_sources.source_key"}},"additionalProperties":false}',
   '返回 {ok,source,bars?|closes?,error?}；东财返回 OHLC 日K，妙想返回 {dates,closes} 收盘序列')
ON DUPLICATE KEY UPDATE
  tool_name = VALUES(tool_name),
  tool_group = VALUES(tool_group),
  capability_brief = VALUES(capability_brief),
  input_schema = VALUES(input_schema),
  output_summary = VALUES(output_summary);
