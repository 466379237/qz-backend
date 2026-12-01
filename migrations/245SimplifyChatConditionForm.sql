-- ============================================================
-- 迁移 245: 聊天确认卡条件单彻底统一
--   1) ai_tools.write.dot.createRecords.form_schema 瘦身：
--      只保留基础字段 + triggerMode；删掉 40 个平铺条件单字段和已下线的 RISE_SELL，
--      GRID 文案改为「网格交易」。模式专属参数统一由前端 ConditionOrderForm 填写，
--      产出 triggerParams 对象（写节点 allowedFields 已支持）。
--   2) 意图技能/提示词不再让模型输出 triggerMonitorPrice/triggerPct/triggerTargetPrice：
--      模型只给 triggerMode（以及用户明确说的历史兼容字段由预填层兜底映射），
--      具体参数交给确认卡上的统一组件。
-- 幂等：整份 form_schema 覆盖写；提示词用 REPLACE，重复执行结果一致。
-- ============================================================

UPDATE ai_tools
SET form_schema = '{"title":"做T登记","payloadShape":"records","maxRecords":10,"fields":[{"prop":"stockCode","label":"股票代码","type":"input","required":true},{"prop":"stockName","label":"股票名称","type":"input"},{"prop":"direction","label":"方向","type":"select","required":true,"options":[{"label":"正T（先买后卖）","value":"BUY_FIRST"},{"label":"反T（先卖后买）","value":"SELL_FIRST"}]},{"prop":"openPrice","label":"价格","type":"number","required":true},{"prop":"openQty","label":"数量","type":"number","required":true},{"prop":"triggerMode","label":"条件单","type":"select","clearable":true,"component":"conditionOrder","options":[{"label":"反弹买入","value":"DIP_BUY"},{"label":"回落卖出","value":"PULLBACK_SELL"},{"label":"网格交易","value":"GRID"},{"label":"止盈止损","value":"TP_SL"}]}]}',
    updated_at = NOW()
WHERE tool_key = 'write.dot.createRecords';

-- 技能正文：去掉已下线模式；条件参数改由确认卡填写
UPDATE ai_skills
SET content = REPLACE(
      REPLACE(content, 'DIP_BUY、PULLBACK_SELL、RISE_SELL、GRID、TP_SL', 'DIP_BUY、PULLBACK_SELL、GRID、TP_SL'),
      '；triggerMonitorPrice 为监控价，triggerPct 为幅度百分比，triggerTargetPrice 为目标价',
      '；其余条件参数由确认卡统一填写'),
    updated_at = NOW()
WHERE skill_key = 'chat-dot-intent' AND deleted_at IS NULL;

-- 意图模式提示词：records 不再让模型编条件参数
UPDATE ai_modes
SET system_prompt = REPLACE(system_prompt, '、triggerMonitorPrice、triggerPct、triggerTargetPrice', ''),
    updated_at = NOW()
WHERE mode_name = '聊天意图识别' AND deleted_at IS NULL;

-- 工作流版本定义同步改（节点表由 definition 摊平，改 definition + hash 即可）
SET @chat_master_def = NULL;
SELECT v.definition INTO @chat_master_def
FROM ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4
LIMIT 1;

UPDATE ai_workflow_versions v
JOIN ai_workflows w ON w.id = v.workflow_id
SET v.definition = REPLACE(@chat_master_def, '、triggerMonitorPrice、triggerPct、triggerTargetPrice', ''),
    v.definition_hash = SHA2(REPLACE(@chat_master_def, '、triggerMonitorPrice、triggerPct、triggerTargetPrice', ''), 256)
WHERE w.workflow_key = 'chat_master_v1' AND v.version_no = 4 AND @chat_master_def IS NOT NULL;
