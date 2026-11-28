-- ============================================================
-- 迁移 232: 个人复盘「持股数量较上一交易日增减」聊天窗主动提示
--   1) 新增工作流 chat_holding_change_v1：
--      start → prepare(rule: holdingChangeDirection) → dotFlow(子流程 chat_dot_confirm_v1) → end
--      规则节点按 deltaQty 正负判断正T（BUY_FIRST）/ 反T（SELL_FIRST），并组装首腿草稿；
--      子流程复用既有 chat_dot_confirm_v1（本人确认 → write.dot.createRecords 落库）。
--   2) 新增开关：chat_holding_change_prompt_enabled（默认 true）、
--      chat_holding_change_workflow_key（默认 chat_holding_change_v1）。
--   3) 修正做T 确认表单（ai_tools.write.dot.createRecords.form_schema）：
--      direction 选项改为 BUY_FIRST/SELL_FIRST（原 BUY/SELL 与后端校验不一致），
--      文案改通用（首腿价格/数量/日期），并补充 availableCash（正T 必填、可编辑）。
-- 幂等：workflow 用 ON DUPLICATE；版本用 INSERT ... ON DUPLICATE；节点行先删后插；
--       sys_configs / ai_tools 用 ON DUPLICATE / UPDATE。
-- ============================================================

-- ---------- 1) 工作流 ----------
INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'chat_holding_change_v1', '持股变动聊天提示工作流',
        '个人复盘进入个股页时：判断今日持股较上一交易日多/少，生成正T/反T 首腿确认并走聊天确认卡',
        'CHAT', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE workflow_name = VALUES(workflow_name), description = VALUES(description),
  biz_scene = 'CHAT', status = 'PUBLISHED', enabled = 1, deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1,
       '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"prepare","nodeType":"rule","nodeName":"判断多空方向","handlerKey":"holdingChangeDirection","seq":2,"outputs":["prepared"]},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T确认子流程","seq":3,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"params":{"path":"vars.prepared.draft"},"records":{"path":"vars.prepared.records"},"text":{"path":"vars.prepared.text"}}}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":4}],"edges":[{"from":"start","to":"prepare"},{"from":"prepare","to":"dotFlow"},{"from":"dotFlow","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":0}}',
       SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"prepare","nodeType":"rule","nodeName":"判断多空方向","handlerKey":"holdingChangeDirection","seq":2,"outputs":["prepared"]},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T确认子流程","seq":3,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"params":{"path":"vars.prepared.draft"},"records":{"path":"vars.prepared.records"},"text":{"path":"vars.prepared.text"}}}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":4}],"edges":[{"from":"start","to":"prepare"},{"from":"prepare","to":"dotFlow"},{"from":"dotFlow","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":0}}', 256),
       'PUBLISHED', NOW(), NULL, '个人复盘持股变动聊天提示 seed'
FROM ai_workflows w
WHERE w.workflow_key = 'chat_holding_change_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = '{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"prepare","nodeType":"rule","nodeName":"判断多空方向","handlerKey":"holdingChangeDirection","seq":2,"outputs":["prepared"]},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T确认子流程","seq":3,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"params":{"path":"vars.prepared.draft"},"records":{"path":"vars.prepared.records"},"text":{"path":"vars.prepared.text"}}}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":4}],"edges":[{"from":"start","to":"prepare"},{"from":"prepare","to":"dotFlow"},{"from":"dotFlow","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":0}}',
  definition_hash = SHA2('{"schemaVersion":2,"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"prepare","nodeType":"rule","nodeName":"判断多空方向","handlerKey":"holdingChangeDirection","seq":2,"outputs":["prepared"]},{"nodeKey":"dotFlow","nodeType":"workflow","nodeName":"做T确认子流程","seq":3,"config":{"workflowKey":"chat_dot_confirm_v1","input":{"params":{"path":"vars.prepared.draft"},"records":{"path":"vars.prepared.records"},"text":{"path":"vars.prepared.text"}}}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":4}],"edges":[{"from":"start","to":"prepare"},{"from":"prepare","to":"dotFlow"},{"from":"dotFlow","to":"end"}],"limits":{"maxSteps":8,"maxLlmCalls":0}}', 256),
  status = 'PUBLISHED', published_at = NOW(), deleted_at = NULL;

DELETE n FROM ai_workflow_nodes n
JOIN ai_workflow_versions v ON v.id = n.version_id
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_holding_change_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'prepare'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_holding_change_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'prepare', 'rule', '判断多空方向', 'holdingChangeDirection', 2, '{}', 'dotFlow'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_holding_change_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'dotFlow', 'workflow', '做T确认子流程', NULL, 3,
       '{"workflowKey":"chat_dot_confirm_v1","input":{"params":{"path":"vars.prepared.draft"},"records":{"path":"vars.prepared.records"},"text":{"path":"vars.prepared.text"}}}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_holding_change_v1' AND v.version_no = 1;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 4, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_holding_change_v1' AND v.version_no = 1;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'chat_holding_change_v1' AND w.deleted_at IS NULL;

-- ---------- 2) 开关 ----------
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'chat_holding_change_prompt_enabled', 'true', '持股变动聊天提示开关', 'ai',
   '个人复盘进入个股页时，是否在全局聊天窗主动推送正T/反T 确认', 1, NOW(), NOW()),
  (UUID(), 'chat_holding_change_workflow_key', 'chat_holding_change_v1', '持股变动聊天提示工作流 key', 'ai',
   '空=关闭；填 workflowKey 后由该工作流判断多/少并生成确认卡', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), config_name = VALUES(config_name),
  config_group = VALUES(config_group), description = VALUES(description), enabled = 1, deleted_at = NULL;

-- ---------- 3) 做T 确认表单修正 ----------
UPDATE ai_tools
SET form_schema = '{"title":"做T登记","payloadShape":"records","fields":[{"prop":"stockCode","label":"股票代码","type":"input","required":true},{"prop":"stockName","label":"股票名称","type":"input"},{"prop":"direction","label":"方向","type":"select","required":true,"options":[{"label":"正T（先买后卖）","value":"BUY_FIRST"},{"label":"反T（先卖后买）","value":"SELL_FIRST"}]},{"prop":"openPrice","label":"首腿价格","type":"number","required":true},{"prop":"openQty","label":"首腿数量","type":"number","required":true},{"prop":"availableCash","label":"可用资金（正T必填）","type":"number"},{"prop":"targetRate","label":"目标收益率","type":"number"},{"prop":"openTime","label":"首腿日期","type":"date"}]}',
    updated_at = NOW()
WHERE tool_key = 'write.dot.createRecords';
