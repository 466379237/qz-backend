-- ============================================================
-- 迁移 201: 聊天动态化 —— 写接口登记为 ai_tools WRITE 工具 + 独立确认单表
--   1) ai_tools 增加 form_schema 列（确认表单 UI 配置，FieldConfig 数组）
--   2) 新建 ai_chat_confirmations（聊天写接口确认单，解耦工作流 runId）
--   3) 把 6 个聊天写 handler 登记为 WRITE 工具（risk_level=WRITE, read_only=0）
-- 安全口径：
--   WRITE 工具只做「声明 + 表单 schema + 白名单开关」；实际写 handler 仍编译期固定（writeRegistry）。
--   WRITE 工具不可直接执行，必须由 chatWriteActionService 建确认单、用户回填后确认。
-- 幂等：ALTER 用信息函数判断列是否存在；CREATE 用 IF NOT EXISTS；INSERT 用 ON DUPLICATE KEY UPDATE。
-- ============================================================

-- 1) ai_tools 增加 form_schema 列（仅当列不存在时）
SET @form_schema_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ai_tools' AND COLUMN_NAME = 'form_schema'
);
SET @add_form_schema_sql = IF(@form_schema_exists = 0,
  'ALTER TABLE ai_tools ADD COLUMN form_schema JSON DEFAULT NULL COMMENT ''确认表单 UI 配置（FieldConfig 数组），WRITE 工具必填'' AFTER input_schema',
  'SELECT 1');
PREPARE stmt FROM @add_form_schema_sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 2) 聊天写接口确认单表
CREATE TABLE IF NOT EXISTS ai_chat_confirmations (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  tool_key VARCHAR(64) NOT NULL COMMENT '写工具 key（对应 ai_tools.tool_key / writeCatalog.writeKey）',
  biz_key VARCHAR(64) DEFAULT NULL COMMENT '会话业务键（conversationUuid）',
  message_uuid VARCHAR(36) DEFAULT NULL COMMENT '触发确认的聊天消息 uuid',
  draft JSON DEFAULT NULL COMMENT '大模型意图解析的预填值',
  form_schema JSON DEFAULT NULL COMMENT '确认表单 UI 配置快照（FieldConfig 数组）',
  payload JSON DEFAULT NULL COMMENT '用户最终回填结果',
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING' COMMENT 'PENDING/APPROVED/REJECTED/EXPIRED',
  expires_at DATETIME NOT NULL,
  decided_at DATETIME DEFAULT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_chat_conf_uuid (uuid),
  KEY idx_ai_chat_conf_user_status (user_id, status, expires_at),
  KEY idx_ai_chat_conf_biz (biz_key),
  KEY idx_ai_chat_conf_message (message_uuid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='聊天写接口确认单（写接口先确认后落库）';

-- 3) 6 个聊天写工具登记为 WRITE 工具
INSERT INTO ai_tools (uuid, tool_key, tool_name, tool_group, risk_level, status, ai_enabled, read_only, audit_visible, owner_module, capability_brief, input_schema, form_schema, output_summary)
VALUES
  (UUID(), 'write.dot.createRecords', '做T登记', 'WRITE', 'WRITE', 'ACTIVE', 1, 0, 1, 'services/doTRecord',
   '{"key":"write.dot.createRecords","name":"做T登记","summary":"登记一笔做T交易（方向/代码/价格/数量）","inputSchema":{"type":"object","properties":{"records":{"type":"array","items":{"type":"object"}}}}}',
   '{"type":"object","properties":{"records":{"type":"array","items":{"type":"object","properties":{"direction":{"type":"string","enum":["BUY","SELL"]},"stockCode":{"type":"string"},"stockName":{"type":"string"},"openPrice":{"type":"number"},"openQty":{"type":"number"},"openTime":{"type":"string"},"targetMode":{"type":"string"},"targetRate":{"type":"number"}}}}}}',
   '{"title":"做T登记","payloadShape":"records","fields":[{"prop":"stockCode","label":"股票代码","type":"input","required":true},{"prop":"stockName","label":"股票名称","type":"input"},{"prop":"direction","label":"方向","type":"select","required":true,"options":[{"label":"买入","value":"BUY"},{"label":"卖出","value":"SELL"}]},{"prop":"openPrice","label":"买入价","type":"number","required":true},{"prop":"openQty","label":"买入量","type":"number","required":true},{"prop":"openTime","label":"买入时间","type":"date"},{"prop":"targetMode","label":"目标模式","type":"input"},{"prop":"targetRate","label":"目标收益率","type":"number"}]}',
   '返回 {created,total,duplicated} 等登记结果'),
  (UUID(), 'write.channel.create', '新增渠道商', 'WRITE', 'WRITE', 'ACTIVE', 1, 0, 1, 'services/channel',
   '{"key":"write.channel.create","name":"新增渠道商","summary":"新建一个渠道商","inputSchema":{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"remark":{"type":"string"},"enabled":{"type":"boolean"}}}}',
   '{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"remark":{"type":"string"},"enabled":{"type":"boolean"}},"additionalProperties":false}',
   '{"title":"新增渠道商","fields":[{"prop":"name","label":"渠道商名称","type":"input","required":true},{"prop":"remark","label":"备注","type":"textarea"},{"prop":"enabled","label":"启用","type":"switch"}]}',
   '返回 {message,record} 等新增结果'),
  (UUID(), 'write.channel.delete', '删除渠道商', 'WRITE', 'WRITE', 'ACTIVE', 1, 0, 1, 'services/channel',
   '{"key":"write.channel.delete","name":"删除渠道商","summary":"软删一个渠道商（连带其下股票）","inputSchema":{"type":"object","required":["channelId"],"properties":{"channelId":{"type":"integer","minimum":1}}}}',
   '{"type":"object","required":["channelId"],"properties":{"channelId":{"type":"integer","minimum":1}},"additionalProperties":false}',
   '{"title":"删除渠道商","fields":[{"prop":"channelId","label":"渠道商ID","type":"number","required":true}]}',
   '返回 {message} 删除结果'),
  (UUID(), 'write.channel.stock.add', '渠道商添加股票', 'WRITE', 'WRITE', 'ACTIVE', 1, 0, 1, 'services/channel',
   '{"key":"write.channel.stock.add","name":"渠道商添加股票","summary":"给渠道商添加一只推荐股票","inputSchema":{"type":"object","required":["channelId","stockCode","stockName"],"properties":{"channelId":{"type":"integer","minimum":1},"stockCode":{"type":"string"},"stockName":{"type":"string"},"buyRange":{"type":"string"},"stopLossRange":{"type":"string"},"position":{"type":"string"},"note":{"type":"string"}}}}',
   '{"type":"object","required":["channelId","stockCode","stockName"],"properties":{"channelId":{"type":"integer","minimum":1},"stockCode":{"type":"string"},"stockName":{"type":"string"},"buyRange":{"type":"string"},"stopLossRange":{"type":"string"},"position":{"type":"string"},"note":{"type":"string"}},"additionalProperties":false}',
   '{"title":"渠道商添加股票","fields":[{"prop":"channelId","label":"渠道商ID","type":"number","required":true},{"prop":"stockCode","label":"股票代码","type":"input","required":true},{"prop":"stockName","label":"股票名称","type":"input","required":true},{"prop":"buyRange","label":"买入区间","type":"input"},{"prop":"stopLossRange","label":"止损区间","type":"input"},{"prop":"position","label":"仓位","type":"input"},{"prop":"note","label":"备注","type":"textarea"}]}',
   '返回 {message,record} 添加结果'),
  (UUID(), 'write.channel.stock.delete', '渠道商删除股票', 'WRITE', 'WRITE', 'ACTIVE', 1, 0, 1, 'services/channel',
   '{"key":"write.channel.stock.delete","name":"渠道商删除股票","summary":"从渠道商下删除一只股票","inputSchema":{"type":"object","required":["channelId","stockId"],"properties":{"channelId":{"type":"integer","minimum":1},"stockId":{"type":"integer","minimum":1},"stockCode":{"type":"string"},"stockName":{"type":"string"}}}}',
   '{"type":"object","required":["channelId","stockId"],"properties":{"channelId":{"type":"integer","minimum":1},"stockId":{"type":"integer","minimum":1},"stockCode":{"type":"string"},"stockName":{"type":"string"}},"additionalProperties":false}',
   '{"title":"渠道商删除股票","fields":[{"prop":"channelId","label":"渠道商ID","type":"number","required":true},{"prop":"stockId","label":"股票关联ID","type":"number","required":true},{"prop":"stockCode","label":"股票代码","type":"input"},{"prop":"stockName","label":"股票名称","type":"input"}]}',
   '返回 {message} 删除结果'),
  (UUID(), 'write.investmentEvent.create', '创建关注事件', 'WRITE', 'WRITE', 'ACTIVE', 1, 0, 1, 'services/investmentEvent',
   '{"key":"write.investmentEvent.create","name":"创建关注事件","summary":"创建一条关注事件（标题/内容/发生时间/级别/关联股票）","inputSchema":{"type":"object","required":["title","occurredAt"],"properties":{"title":{"type":"string"},"content":{"type":"string"},"occurredAt":{"type":"string"},"level":{"type":"string","enum":["HIGH","MEDIUM","LOW"]},"status":{"type":"string","enum":["FOLLOWING","URGENT","IGNORED","DEFERRED"]},"followExpireAt":{"type":"string"},"note":{"type":"string"},"stockCodes":{"type":"array","items":{"type":"string"}}}}}',
   '{"type":"object","required":["title","occurredAt"],"properties":{"title":{"type":"string"},"content":{"type":"string"},"occurredAt":{"type":"string"},"level":{"type":"string","enum":["HIGH","MEDIUM","LOW"]},"status":{"type":"string","enum":["FOLLOWING","URGENT","IGNORED","DEFERRED"]},"followExpireAt":{"type":"string"},"note":{"type":"string"},"stockCodes":{"type":"array","items":{"type":"string"}}},"additionalProperties":false}',
   '{"title":"创建关注事件","fields":[{"prop":"title","label":"事件标题","type":"input","required":true},{"prop":"content","label":"事件内容","type":"textarea"},{"prop":"occurredAt","label":"发生时间","type":"date","required":true},{"prop":"level","label":"级别","type":"select","options":[{"label":"高","value":"HIGH"},{"label":"中","value":"MEDIUM"},{"label":"低","value":"LOW"}]},{"prop":"status","label":"状态","type":"select","options":[{"label":"跟进中","value":"FOLLOWING"},{"label":"紧急","value":"URGENT"},{"label":"已忽略","value":"IGNORED"},{"label":"已延期","value":"DEFERRED"}]},{"prop":"followExpireAt","label":"跟进截止","type":"date"},{"prop":"note","label":"备注","type":"textarea"},{"prop":"stockCodes","label":"关联股票","type":"tagsSelect"}]}',
   '返回 {message,record} 创建结果')
ON DUPLICATE KEY UPDATE
  tool_name = VALUES(tool_name),
  tool_group = VALUES(tool_group),
  owner_module = VALUES(owner_module),
  capability_brief = VALUES(capability_brief),
  input_schema = VALUES(input_schema),
  form_schema = VALUES(form_schema),
  output_summary = VALUES(output_summary),
  updated_at = NOW();
