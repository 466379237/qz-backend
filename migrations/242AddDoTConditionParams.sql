-- ============================================================
-- 迁移 242: 做T聊天确认卡「条件单」对齐股感训练
--   1) intraday_t_records 增加 trigger_params JSON（与 training_order.trigger_params 同名字段）
--   2) ai_tools.write.dot.createRecords.form_schema：
--      - 「触发条件」更名「条件单」，模式文案与股感训练一致
--      - 字段扩展为训练条件单的完整参数（网格/止盈止损/回落卖出/反弹买入/上涨卖出）
--      - 移除旧的 triggerMonitorPrice/triggerPct/triggerTargetPrice（旧数据靠兼容映射）
-- 幂等：列存在性用 information_schema + PREPARE；表单 UPDATE 直接覆盖。
-- ============================================================

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'intraday_t_records' AND COLUMN_NAME = 'trigger_params'),
  'SELECT 1',
  'ALTER TABLE intraday_t_records ADD COLUMN trigger_params JSON NULL COMMENT ''条件单参数（对齐股感训练 trigger_params）'' AFTER trigger_target_price'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

UPDATE ai_tools
SET form_schema = '{"title":"做T登记","payloadShape":"records","maxRecords":10,"fields":[{"prop":"stockCode","label":"股票代码","type":"input","required":true},{"prop":"stockName","label":"股票名称","type":"input"},{"prop":"direction","label":"方向","type":"select","required":true,"options":[{"label":"正T（先买后卖）","value":"BUY_FIRST"},{"label":"反T（先卖后买）","value":"SELL_FIRST"}]},{"prop":"openPrice","label":"价格","type":"number","required":true},{"prop":"openQty","label":"数量","type":"number","required":true},{"prop":"openTime","label":"日期","type":"date"},{"prop":"triggerMode","label":"条件单","type":"select","clearable":true,"options":[{"label":"反弹买入","value":"DIP_BUY"},{"label":"回落卖出","value":"PULLBACK_SELL"},{"label":"上涨卖出","value":"RISE_SELL"},{"label":"网格","value":"GRID"},{"label":"止盈止损","value":"TP_SL"}]},{"prop":"validDays","label":"有效期","type":"select","options":[{"label":"1 个交易日","value":1},{"label":"3 个交易日","value":3},{"label":"5 个交易日","value":5},{"label":"10 个交易日","value":10},{"label":"长期有效","value":0}]},{"prop":"repeatPolicy","label":"触发次数","type":"select","options":[{"label":"仅触发一次","value":"once"},{"label":"重复触发","value":"repeat"}]},{"prop":"maxFills","label":"最多成交次数","type":"number"},{"prop":"stepType","label":"涨跌类型","type":"select","options":[{"label":"按价格差","value":"price"},{"label":"按百分比","value":"pct"},{"label":"按日涨跌幅","value":"dayPct"}]},{"prop":"basePrice","label":"基准价","type":"number"},{"prop":"riseStepValue","label":"股价每涨","type":"number"},{"prop":"fallStepValue","label":"股价每跌","type":"number"},{"prop":"lower","label":"下边界","type":"number"},{"prop":"upper","label":"上边界","type":"number"},{"prop":"multipleOrder","label":"倍数委托","type":"switch"},{"prop":"buyQty","label":"买入数量","type":"number"},{"prop":"sellQty","label":"卖出数量","type":"number"},{"prop":"buyPriceType","label":"买入委托价","type":"select","options":[{"label":"触发价","value":"trigger"},{"label":"收盘价","value":"close"}]},{"prop":"sellPriceType","label":"卖出委托价","type":"select","options":[{"label":"触发价","value":"trigger"},{"label":"收盘价","value":"close"}]},{"prop":"tpMode","label":"止盈方式","type":"select","options":[{"label":"涨幅%","value":"pct"},{"label":"价格","value":"price"}]},{"prop":"tpPct","label":"止盈幅度","type":"number"},{"prop":"tpPrice","label":"止盈价","type":"number"},{"prop":"tpTrailing","label":"回落卖出","type":"switch"},{"prop":"tpTrailingPct","label":"回落幅度","type":"number"},{"prop":"slMode","label":"止损方式","type":"select","options":[{"label":"跌幅%","value":"pct"},{"label":"价格","value":"price"}]},{"prop":"slPct","label":"止损幅度","type":"number"},{"prop":"slPrice","label":"止损价","type":"number"},{"prop":"orderPriceType","label":"委托价","type":"select","options":[{"label":"触发价委托","value":"trigger"},{"label":"自定义","value":"custom"}]},{"prop":"tpOrderPrice","label":"止盈委托价","type":"number"},{"prop":"slOrderPrice","label":"止损委托价","type":"number"},{"prop":"monitorPrice","label":"监控价","type":"number"},{"prop":"pullbackPct","label":"累计回落","type":"number"},{"prop":"bouncePct","label":"累计反弹","type":"number"},{"prop":"priceMode","label":"委托价","type":"select","options":[{"label":"触发价","value":"trigger"},{"label":"收盘价","value":"close"}]},{"prop":"riseType","label":"触发方式","type":"select","options":[{"label":"指定目标价","value":"price"},{"label":"较成本上涨","value":"gain"}]},{"prop":"basis","label":"判定基准","type":"select","options":[{"label":"最高价触及","value":"high"},{"label":"收盘确认","value":"close"}]},{"prop":"targetPrice","label":"目标价","type":"number"},{"prop":"gainPct","label":"涨幅","type":"number"}]}',
    updated_at = NOW()
WHERE tool_key = 'write.dot.createRecords';
