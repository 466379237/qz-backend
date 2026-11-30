-- ============================================================
-- 迁移 239: 聊天意图识别智能体（多笔解析）+ chat_master_v1 升级 v4
--   1) ai_skills：chat-dot-intent（做T多笔登记解析技能）
--   2) ai_modes：聊天意图识别（single / temperature 0.1 / max_tokens 800）
--   3) ai_mode_skills：绑定技能
--   4) sys_configs.chat_intent_ai_mode_id：总工作流意图节点使用的模式 id
--   5) chat_master_v1 升 v4：意图节点改走模式（modeFromInput=intentModeId），
--      支持 records 多笔与 dot_ask 追问，dotFlow 透传多笔与持股变动上下文。
--   幂等：技能/模式 INSERT ... SELECT WHERE NOT EXISTS + UPDATE 刷新；
--        绑定用 NOT EXISTS；版本 ON DUPLICATE；节点行先删后插。
-- 注意：本文件内所有逗号均已改为中文标点以外的英文逗号，字符串中不出现英文分号。
-- ============================================================

-- ---------- 1) 技能 ----------
INSERT INTO ai_skills (uuid, skill_key, skill_name, description, category, path, content, version, enabled, created_at, updated_at)
SELECT UUID(), 'chat-dot-intent', '做T多笔登记解析',
       '解析用户对新增交易的话术，输出做T方向、逐笔价格与数量、触发条件，不足时追问',
       'chat', '.trae/skills/chat-dot-intent',
       '# 做T多笔登记解析\n\n目标：把用户一句话解析成可登记的做T首腿记录数组。\n\n## 输入\n- 用户原话\n- 可选的【持股变动上下文】：股票代码、名称、方向、差额 residualQty、可用训练条件单\n\n## 输出约定\n- route=dot：信息足够，直接给出 records 数组\n- route=dot_ask：信息不足或笔数不一致，question 写一句追问\n- route=chat：用户表示不用登记、不是做T或纯闲聊\n\n## 解析规则\n1. 「价格*数量」形式，例如 0.882*5800，拆成 openPrice=0.882、openQty=5800\n2. 一句话多笔用顿号、分号、换行分隔，逐笔放入 records\n3. 用户说做N笔但明细只有M笔且 M 不等于 N 时，route=dot_ask，追问缺少的笔\n4. 用户未说方向时沿用持股变动上下文的方向：residualQty 小于 0 为 SELL_FIRST，大于 0 为 BUY_FIRST\n5. 用户引用训练条件单（例如按第2个条件单做）时，把 trainingOrderId 写入该笔，并按条件单补 triggerMode 与触发价格\n6. 触发条件字段：triggerMode 取 DIP_BUY、PULLBACK_SELL、RISE_SELL、GRID、TP_SL；triggerMonitorPrice 为监控价，triggerPct 为幅度百分比，triggerTargetPrice 为目标价\n7. 股票代码必须是六位数字，不确定时追问，禁止编造\n\n## 示例\n- 输入：做T 0.882*5800（上下文 159278 正T 差额 5800）\n- 输出：{"route":"dot","records":[{"stockCode":"159278","direction":"BUY_FIRST","openPrice":0.882,"openQty":5800}],"reason":"单笔正T"}\n- 输入：做T 2笔 0.882*5800、0.90*3000\n- 输出：route=dot，records 两条\n- 输入：做T 3笔 0.882*5800\n- 输出：route=dot_ask，question=还差2笔，请补充每笔价格与数量\n- 输入：不用登记\n- 输出：{"route":"chat","question":"已跳过本次登记"}',
       1, 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM ai_skills WHERE skill_key = 'chat-dot-intent' AND deleted_at IS NULL);

UPDATE ai_skills SET
  skill_name = '做T多笔登记解析',
  description = '解析用户对新增交易的话术，输出做T方向、逐笔价格与数量、触发条件，不足时追问',
  category = 'chat',
  enabled = 1,
  updated_at = NOW()
WHERE skill_key = 'chat-dot-intent' AND deleted_at IS NULL;

-- ---------- 2) 意图识别模式 ----------
INSERT INTO ai_modes (uuid, mode_name, description, system_prompt, skill_ids, enabled, run_mode, temperature, max_tokens, created_at, updated_at)
SELECT UUID(), '聊天意图识别',
       '聊天总工作流的意图节点：识别做T多笔/只读工具/渠道商/关注事件，信息不足时追问',
       '你是聊天消息的意图路由器，只输出一个 JSON 对象，不要 Markdown、代码块或解释。输出字段：route、toolKey、toolArgs、params、records、question、reason、confidence。route 取值：dot 表示用户要登记做T且信息足够；dot_ask 表示信息不足或笔数对不上需要追问；channel_create 表示新增渠道商；channel_delete 表示删除渠道商；channel_stock_add 表示给渠道商添加推荐股票；channel_stock_delete 表示从渠道商下删除股票；event_create 表示创建关注事件；tool 表示查询实时行情、持仓、板块热度、K线、日历等只读数据；chat 表示闲聊或无法确定。规则：一、输入可能带【持股变动上下文】（股票、方向、差额、训练条件单），用户回复「做T 0.882*5800」时默认作用于该股票与该方向。二、records 为数组，每笔字段：direction、stockCode、stockName、openPrice、openQty、openTime、triggerMode、triggerMonitorPrice、triggerPct、triggerTargetPrice、trainingOrderId，只填用户明确给出的字段。三、用户说做N笔但只给了M笔明细且M不等于N时，route 用 dot_ask，question 补问缺少的笔。四、用户回复「不用登记」「不是做T」时 route 用 chat，question 写明已跳过。五、一句话含多笔（用顿号或换行分隔）时全部放进 records，route 用 dot。六、涉及股票必须给六位 stockCode，不能确定时 route 用 dot_ask 追问。七、toolKey 只能取清单里的只读工具 key，channelId 只能取渠道商清单里的 id，禁止编造。八、写操作参数放 params：做T需要 direction、stockCode、openPrice、openQty，渠道商操作需要 channelId，添加股票需要 channelId、stockCode、stockName，删除股票需要 channelId、stockId，关注事件需要 title、occurredAt、content。九、只输出 JSON。',
       '', 1, 'single', 0.1, 800, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM ai_modes WHERE mode_name = '聊天意图识别' AND deleted_at IS NULL);

UPDATE ai_modes SET
  description = '聊天总工作流的意图节点：识别做T多笔/只读工具/渠道商/关注事件，信息不足时追问',
  system_prompt = '你是聊天消息的意图路由器，只输出一个 JSON 对象，不要 Markdown、代码块或解释。输出字段：route、toolKey、toolArgs、params、records、question、reason、confidence。route 取值：dot 表示用户要登记做T且信息足够；dot_ask 表示信息不足或笔数对不上需要追问；channel_create 表示新增渠道商；channel_delete 表示删除渠道商；channel_stock_add 表示给渠道商添加推荐股票；channel_stock_delete 表示从渠道商下删除股票；event_create 表示创建关注事件；tool 表示查询实时行情、持仓、板块热度、K线、日历等只读数据；chat 表示闲聊或无法确定。规则：一、输入可能带【持股变动上下文】（股票、方向、差额、训练条件单），用户回复「做T 0.882*5800」时默认作用于该股票与该方向。二、records 为数组，每笔字段：direction、stockCode、stockName、openPrice、openQty、openTime、triggerMode、triggerMonitorPrice、triggerPct、triggerTargetPrice、trainingOrderId，只填用户明确给出的字段。三、用户说做N笔但只给了M笔明细且M不等于N时，route 用 dot_ask，question 补问缺少的笔。四、用户回复「不用登记」「不是做T」时 route 用 chat，question 写明已跳过。五、一句话含多笔（用顿号或换行分隔）时全部放进 records，route 用 dot。六、涉及股票必须给六位 stockCode，不能确定时 route 用 dot_ask 追问。七、toolKey 只能取清单里的只读工具 key，channelId 只能取渠道商清单里的 id，禁止编造。八、写操作参数放 params：做T需要 direction、stockCode、openPrice、openQty，渠道商操作需要 channelId，添加股票需要 channelId、stockCode、stockName，删除股票需要 channelId、stockId，关注事件需要 title、occurredAt、content。九、只输出 JSON。',
  enabled = 1,
  run_mode = 'single',
  temperature = 0.1,
  max_tokens = 800,
  updated_at = NOW()
WHERE mode_name = '聊天意图识别' AND deleted_at IS NULL;

-- ---------- 3) 模式-技能绑定 ----------
INSERT INTO ai_mode_skills (mode_id, skill_id, sort)
SELECT m.id, s.id, 0
FROM ai_modes m JOIN ai_skills s ON s.skill_key = 'chat-dot-intent' AND s.deleted_at IS NULL
WHERE m.mode_name = '聊天意图识别' AND m.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM ai_mode_skills b WHERE b.mode_id = m.id AND b.skill_id = s.id
  );

-- ---------- 4) 意图模式开关 ----------
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'chat_intent_ai_mode_id', CAST(m.id AS CHAR), '聊天意图识别模式 id', 'ai',
       '聊天总工作流 intent 节点使用的 ai_modes.id，空则回退到当前聊天模式', 1, NOW(), NOW()
FROM ai_modes m
WHERE m.mode_name = '聊天意图识别' AND m.deleted_at IS NULL
LIMIT 1
ON DUPLICATE KEY UPDATE
  config_value = VALUES(config_value),
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;

-- ---------- 5) chat_master_v1 升级 v4 ----------
DELETE n FROM ai_workflow_nodes n
JOIN ai_workflow_versions v ON v.id = n.version_id
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;

INSERT IGNORE INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 4,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"intent","nodeType":"llm","nodeName":"意图识别","seq":2,"outputs":["intent"],"config":{"modelFromInput":"modelId","modeFromInput":"intentModeId","temperature":0.1,"maxTokens":800,"skipSnapshotEnrich":true,"systemPrompt":"你是聊天消息的意图路由器，只输出一个 JSON 对象，不要 Markdown、代码块或解释。输出字段：route、toolKey、toolArgs、params、records、question、reason、confidence。route 取值：dot 表示用户要登记做T且信息足够；dot_ask 表示信息不足或笔数对不上需要追问；channel_create 表示新增渠道商；channel_delete 表示删除渠道商；channel_stock_add 表示给渠道商添加推荐股票；channel_stock_delete 表示从渠道商下删除股票；event_create 表示创建关注事件；tool 表示查询实时行情、持仓、板块热度、K线、日历等只读数据；chat 表示闲聊或无法确定。规则：一、输入可能带持股变动上下文（股票、方向、差额、训练条件单），用户回复做T价格乘数量时默认作用于该股票与该方向。二、records 为数组，每笔字段：direction、stockCode、stockName、openPrice、openQty、openTime、triggerMode、triggerMonitorPrice、triggerPct、triggerTargetPrice、trainingOrderId，只填用户明确给出的字段。三、用户说做N笔但只给了M笔明细且M不等于N时，route 用 dot_ask，question 补问缺少的笔。四、用户回复不用登记或不是做T时 route 用 chat，question 写明已跳过。五、一句话含多笔时全部放进 records，route 用 dot。六、涉及股票必须给六位 stockCode，不能确定时 route 用 dot_ask 追问。七、toolKey 只能取清单里的只读工具 key，channelId 只能取渠道商清单里的 id，禁止编造。八、写操作参数放 params。九、只输出 JSON。"}},{"nodeKey":"routeBranch","nodeType":"branch","nodeName":"按意图分流","seq":3},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T确认子流程","seq":4,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"params":{"path":"vars.intent.data.params"},"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"},"holdingChangeContext":{"path":"input.holdingChangeContext"}}}},{"nodeKey":"channelCreate","nodeType":"workflow","nodeName":"新增渠道商子流程","seq":5,"config":{"workflowKey":"chat_channel_create_v1","input":{"params":{"path":"vars.intent.data.params"}}}},{"nodeKey":"channelDelete","nodeType":"workflow","nodeName":"删除渠道商子流程","seq":6,"config":{"workflowKey":"chat_channel_delete_v1","input":{"params":{"path":"vars.intent.data.params"}}}},{"nodeKey":"channelStockAdd","nodeType":"workflow","nodeName":"渠道商添加股票子流程","seq":7,"config":{"workflowKey":"chat_channel_stock_add_v1","input":{"params":{"path":"vars.intent.data.params"}}}},{"nodeKey":"channelStockDelete","nodeType":"workflow","nodeName":"渠道商删除股票子流程","seq":8,"config":{"workflowKey":"chat_channel_stock_delete_v1","input":{"params":{"path":"vars.intent.data.params"}}}},{"nodeKey":"eventCreate","nodeType":"workflow","nodeName":"创建关注事件子流程","seq":9,"config":{"workflowKey":"chat_event_create_v1","input":{"params":{"path":"vars.intent.data.params"}}}},{"nodeKey":"toolRun","nodeType":"tool","nodeName":"执行只读工具","seq":10,"config":{"toolKeyFrom":"vars.intent.data.toolKey","paramsFrom":"vars.intent.data.toolArgs"}},{"nodeKey":"chatFallback","nodeType":"rule","nodeName":"闲聊兜底","handlerKey":"echo","seq":11},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":12}],"edges":[{"from":"start","to":"intent"},{"from":"intent","to":"routeBranch"},{"from":"routeBranch","to":"dotFlow","label":"做T","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"dot"},"priority":1},{"from":"routeBranch","to":"channelCreate","label":"新增渠道商","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"channel_create"},"priority":2},{"from":"routeBranch","to":"channelDelete","label":"删除渠道商","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"channel_delete"},"priority":3},{"from":"routeBranch","to":"channelStockAdd","label":"添加渠道商股票","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"channel_stock_add"},"priority":4},{"from":"routeBranch","to":"channelStockDelete","label":"删除渠道商股票","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"channel_stock_delete"},"priority":5},{"from":"routeBranch","to":"eventCreate","label":"创建关注事件","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"event_create"},"priority":6},{"from":"routeBranch","to":"toolRun","label":"只读工具","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"tool"},"priority":7},{"from":"routeBranch","to":"chatFallback","label":"闲聊","isDefault":true,"priority":99},{"from":"dotFlow","to":"end"},{"from":"channelCreate","to":"end"},{"from":"channelDelete","to":"end"},{"from":"channelStockAdd","to":"end"},{"from":"channelStockDelete","to":"end"},{"from":"eventCreate","to":"end"},{"from":"toolRun","to":"end"},{"from":"chatFallback","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":2}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"intent","nodeType":"llm","nodeName":"意图识别","seq":2,"outputs":["intent"],"config":{"modelFromInput":"modelId","modeFromInput":"intentModeId","temperature":0.1,"maxTokens":800,"skipSnapshotEnrich":true}},{"nodeKey":"routeBranch","nodeType":"branch","nodeName":"按意图分流","seq":3},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T确认子流程","seq":4,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"params":{"path":"vars.intent.data.params"},"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"},"holdingChangeContext":{"path":"input.holdingChangeContext"}}}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":12}],"edges":[{"from":"start","to":"intent"},{"from":"intent","to":"routeBranch"},{"from":"routeBranch","to":"dotFlow","label":"做T","conditionKey":"var.equals","conditionArgs":{"source":"vars.intent.data.route","value":"dot"},"priority":1},{"from":"routeBranch","to":"chatFallback","label":"闲聊","isDefault":true,"priority":99},{"from":"dotFlow","to":"end"},{"from":"chatFallback","to":"end"}],"limits":{"maxSteps":20,"maxLlmCalls":2}}', 256),
       'PUBLISHED', NOW(), NULL, '聊天意图识别 v4（多笔 records + dot_ask 追问）'
FROM ai_workflows w WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL;

UPDATE ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
SET v.status = 'PUBLISHED', v.published_at = NOW(), v.deleted_at = NULL
WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;

UPDATE ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
SET v.status = 'ARCHIVED'
WHERE w.workflow_key = 'chat_master_v1' AND v.version_no < 4 AND v.status = 'PUBLISHED';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'intent' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'intent', 'llm', '意图识别', NULL, 2, '{"modelFromInput":"modelId","modeFromInput":"intentModeId","temperature":0.1,"maxTokens":800,"skipSnapshotEnrich":true}', 'routeBranch' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'routeBranch', 'branch', '按意图分流', NULL, 3, '{}', NULL FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotFlow', 'workflow', '做T确认子流程', NULL, 4, '{"workflowKey":"chat_dot_confirm_v1","input":{"params":{"path":"vars.intent.data.params"},"records":{"path":"vars.intent.data.records"},"text":{"path":"input.question"},"holdingChangeContext":{"path":"input.holdingChangeContext"}}}', 'end' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelCreate', 'workflow', '新增渠道商子流程', NULL, 5, '{"workflowKey":"chat_channel_create_v1","input":{"params":{"path":"vars.intent.data.params"}}}', 'end' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelDelete', 'workflow', '删除渠道商子流程', NULL, 6, '{"workflowKey":"chat_channel_delete_v1","input":{"params":{"path":"vars.intent.data.params"}}}', 'end' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelStockAdd', 'workflow', '渠道商添加股票子流程', NULL, 7, '{"workflowKey":"chat_channel_stock_add_v1","input":{"params":{"path":"vars.intent.data.params"}}}', 'end' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'channelStockDelete', 'workflow', '渠道商删除股票子流程', NULL, 8, '{"workflowKey":"chat_channel_stock_delete_v1","input":{"params":{"path":"vars.intent.data.params"}}}', 'end' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'eventCreate', 'workflow', '创建关注事件子流程', NULL, 9, '{"workflowKey":"chat_event_create_v1","input":{"params":{"path":"vars.intent.data.params"}}}', 'end' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'toolRun', 'tool', '执行只读工具', NULL, 10, '{"toolKeyFrom":"vars.intent.data.toolKey","paramsFrom":"vars.intent.data.toolArgs"}', 'end' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'chatFallback', 'rule', '闲聊兜底', 'echo', 11, '{}', 'end' FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;
INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 12, NULL, NULL FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 4
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'chat_master_v1' AND w.deleted_at IS NULL;
