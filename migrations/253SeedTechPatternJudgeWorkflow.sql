-- ============================================================
-- 迁移脚本 253: seed 通用技术面判断子工作流 tech_pattern_judge_v1
-- 说明：
--   1) 定位：洗盘结构 / 破位有效性 / 洗盘结束五维的通用判断子流程，
--      供股票测评、复盘逐股等链路以 workflow 节点按需复用（本期不接线，行为零变化）；
--   2) 节点链：start → rule:techPatternJudge → llm → rule:techPatternFinalize → end；
--   3) 只读：无 writeEffect 节点，不写任何业务表；筹码为代理口径并由 handler 在 dataWarnings 标注；
--   4) 幂等：全部 INSERT/UPDATE ON DUPLICATE KEY UPDATE，可重复执行。
-- ============================================================

-- 系统提示词与 llm 节点配置只写一份，definition 与节点表共用，避免两处漂移
SET @tech_pattern_prompt = '你是A股技术面判读助手，只解释服务端已计算好的确定性判定结果，不重新判断。口径：一、洗盘发生在上升趋势中途，目的是抬高市场平均成本并降低自身持仓成本，洗盘不会破坏关键支撑位。二、洗盘结构四种：箱体（振幅不超过10%、持续缩量、不破箱底）、下降三角（回调10%到15%、不破前期涨幅二分之一、缩量）、上升三角（压力位固定、低点抬高、温和放量）、收敛三角（波动收窄、形态隐蔽、风险最高）。三、破位：收盘跌破支撑3%以上且连续2到3个交易日未收回为有效破位；跌破5日10日均线为短线走弱，跌破60日线为中线走弱，跌破120日250日线为长线走弱；假破位会在1到3天内快速收回且缩量。四、洗盘结束五维：量能地量后放量阳线、低点抬高且支撑不破、均线缠绕后向上发散、筹码主峰不移且集中度收敛、大盘跳水时逆势抗跌。五、误区：单一信号不可靠，需多信号共振；强势洗盘通常3到5个交易日结束，超过7天未反弹大概率洗盘失败或主力出逃。硬约束：只能引用输入中 authoritative 与 metrics 的数值，禁止编造任何指标、价格与成交量；筹码为代理口径，必须说明是估算值；盘面维度与SAR本期无数据，不得臆测。输出要求：只输出严格JSON，不要markdown代码块，不要额外解释；conclusion 不超过60字；evidence 给3条且每条不超过40字；riskWarnings 给1到3条；operationAdvice 不超过40字。JSON格式为对象，必填字段：conclusion（字符串）、evidence（字符串数组）、riskWarnings（字符串数组）、operationAdvice（字符串）。';

-- 直连模型单次 JSON 调用：避免模式技能/多角色改写输出，保证 conclusion/evidence/riskWarnings 契约稳定
SET @tech_pattern_explain_cfg = CONCAT('{"directModel":true,"modelFromInput":"modelId","temperature":0.2,"maxTokens":1600,"systemPrompt":"', @tech_pattern_prompt, '"}');

SET @tech_pattern_def = CONCAT('{"nodes":[{"nodeKey":"start","nodeType":"start","nodeName":"开始","seq":1},{"nodeKey":"techPatternJudge","nodeType":"rule","nodeName":"取数与规则判定","handlerKey":"techPatternJudge","seq":2,"config":{}},{"nodeKey":"explain","nodeType":"llm","nodeName":"AI 解释","seq":3,"config":', @tech_pattern_explain_cfg, '},{"nodeKey":"finalize","nodeType":"rule","nodeName":"合并权威结果","handlerKey":"techPatternFinalize","seq":4,"config":{}},{"nodeKey":"end","nodeType":"end","nodeName":"结束","seq":5}],"edges":[{"from":"start","to":"techPatternJudge"},{"from":"techPatternJudge","to":"explain"},{"from":"explain","to":"finalize"},{"from":"finalize","to":"end"}],"limits":{"maxLlmCalls":1,"maxSteps":8,"maxCostYuan":0.2}}');

INSERT INTO ai_workflows (uuid, workflow_key, workflow_name, description, biz_scene, status, enabled, created_by)
VALUES (UUID(), 'tech_pattern_judge_v1', '通用技术面判断（洗盘/破位）',
        '洗盘结构识别 + 破位有效性 + 洗盘结束五维信号；只读子工作流，供其他链路以 workflow 节点复用',
        'TECH_PATTERN', 'PUBLISHED', 1, NULL)
ON DUPLICATE KEY UPDATE
  workflow_name = VALUES(workflow_name),
  description = VALUES(description),
  biz_scene = VALUES(biz_scene),
  status = 'PUBLISHED',
  enabled = 1,
  deleted_at = NULL;

INSERT INTO ai_workflow_versions (uuid, workflow_id, version_no, definition, definition_hash, status, published_at, published_by, remark)
SELECT UUID(), w.id, 1, @tech_pattern_def, SHA2(@tech_pattern_def, 256), 'PUBLISHED', NOW(), NULL, 'seed tech_pattern_judge_v1'
FROM ai_workflows w
WHERE w.workflow_key = 'tech_pattern_judge_v1' AND w.deleted_at IS NULL
ON DUPLICATE KEY UPDATE
  definition = VALUES(definition),
  definition_hash = VALUES(definition_hash),
  status = 'PUBLISHED',
  published_at = NOW(),
  deleted_at = NULL;

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'start', 'start', '开始', NULL, 1, NULL, 'techPatternJudge'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'tech_pattern_judge_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'start', node_name = '开始', handler_key = NULL, seq = 1, config = NULL, next_node_key = 'techPatternJudge';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'techPatternJudge', 'rule', '取数与规则判定', 'techPatternJudge', 2, '{}', 'explain'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'tech_pattern_judge_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '取数与规则判定', handler_key = 'techPatternJudge', seq = 2, config = '{}', next_node_key = 'explain';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'explain', 'llm', 'AI 解释', NULL, 3, @tech_pattern_explain_cfg, 'contract'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'tech_pattern_judge_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'llm', node_name = 'AI 解释', handler_key = NULL, seq = 3,
  config = VALUES(config), next_node_key = 'contract';

-- 早期版本曾放 validate 节点；LLM 叙述改为规则兜底后移除，避免截断时整条 run 失败
DELETE n FROM ai_workflow_nodes n
JOIN ai_workflow_versions v ON v.id = n.version_id
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'tech_pattern_judge_v1' AND v.version_no = 1 AND n.node_key = 'contract';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'finalize', 'rule', '合并权威结果', 'techPatternFinalize', 4, '{}', 'end'
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'tech_pattern_judge_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'rule', node_name = '合并权威结果', handler_key = 'techPatternFinalize', seq = 4, config = '{}', next_node_key = 'end';

INSERT INTO ai_workflow_nodes (uuid, version_id, node_key, node_type, node_name, handler_key, seq, config, next_node_key)
SELECT UUID(), v.id, 'end', 'end', '结束', NULL, 5, NULL, NULL
FROM ai_workflow_versions v JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'tech_pattern_judge_v1' AND w.deleted_at IS NULL AND v.version_no = 1
ON DUPLICATE KEY UPDATE node_type = 'end', node_name = '结束', handler_key = NULL, seq = 5, config = NULL, next_node_key = NULL;

UPDATE ai_workflows w
JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.version_no = 1
SET w.current_version_id = v.id, w.status = 'PUBLISHED', w.enabled = 1
WHERE w.workflow_key = 'tech_pattern_judge_v1' AND w.deleted_at IS NULL;
