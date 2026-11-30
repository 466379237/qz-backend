-- ============================================================
-- 迁移 241: 做T聊天确认表单字段精简
--   1) 去掉「可用资金」「目标收益率」两个字段（改为后端补默认值，
--      intraday_t_records.available_cash_at_open / target_rate 列保留）
--   2) 取消「首腿」说法：首腿价格/首腿数量/首腿日期 → 价格/数量/日期
-- 幂等：整份 form_schema 覆盖写，重复执行结果一致。
-- ============================================================

UPDATE ai_tools
SET form_schema = '{"title":"做T登记","payloadShape":"records","maxRecords":10,"fields":[{"prop":"stockCode","label":"股票代码","type":"input","required":true},{"prop":"stockName","label":"股票名称","type":"input"},{"prop":"direction","label":"方向","type":"select","required":true,"options":[{"label":"正T（先买后卖）","value":"BUY_FIRST"},{"label":"反T（先卖后买）","value":"SELL_FIRST"}]},{"prop":"openPrice","label":"价格","type":"number","required":true},{"prop":"openQty","label":"数量","type":"number","required":true},{"prop":"openTime","label":"日期","type":"date"},{"prop":"triggerMode","label":"触发条件","type":"select","options":[{"label":"回落买入","value":"DIP_BUY"},{"label":"回撤卖出","value":"PULLBACK_SELL"},{"label":"冲高卖出","value":"RISE_SELL"},{"label":"网格","value":"GRID"},{"label":"止盈止损","value":"TP_SL"}]},{"prop":"triggerMonitorPrice","label":"监控价","type":"number"},{"prop":"triggerPct","label":"触发幅度(%)","type":"number"},{"prop":"triggerTargetPrice","label":"目标价","type":"number"}]}',
    updated_at = NOW()
WHERE tool_key = 'write.dot.createRecords';
