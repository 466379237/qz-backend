-- ============================================================
-- 迁移脚本 119: 战法契约（输入/输出字段）+ 统一信号接口种子
-- 涉及表：strategies（加列）
-- 用途：
--   1) strategies 新增 3 列：input_fields / output_fields / contract_note
--      —— 结构化描述战法数据契约：输入字段、输出字段、契约备注大文本
--   2) 为内置战法（pullbackLine/ma3ma8）播种统一契约（幂等：仅当为空时写入）
--   3) 统一信号契约 StrategySignalResult { dimension, analysis, signal, values }
--      由后端 review.service 回写链路保证，无需数据迁移
-- ============================================================

-- 1) 加列（幂等：由执行侧 try/catch 兜底）
ALTER TABLE strategies
  ADD COLUMN input_fields TEXT NULL COMMENT '输入字段契约，JSON数组 [{name,label,type,desc}]（type: number|string|bool）',
  ADD COLUMN output_fields TEXT NULL COMMENT '输出字段契约，JSON数组 [{name,label,type,desc}]',
  ADD COLUMN contract_note TEXT NULL COMMENT '契约备注大文本';

-- 2) 内置战法契约播种：回跌线套餐（仅当为空时写入，幂等）
UPDATE strategies
SET input_fields = '[{"name":"close","label":"现价","type":"number","desc":"最新收盘价"},{"name":"warningPrice","label":"警戒价","type":"number","desc":"review_holdings 固化值或 stock_pool 实时值"},{"name":"withdrawalPrice","label":"撤离价","type":"number","desc":"review_holdings 固化值或 stock_pool 实时值"}]',
    output_fields = '[{"name":"signal","label":"信号","type":"string","desc":"高于警戒线/触发警戒/触发撤离/数据不足"},{"name":"warningPrice","label":"警戒价","type":"number","desc":""},{"name":"withdrawalPrice","label":"撤离价","type":"number","desc":""},{"name":"close","label":"现价","type":"number","desc":""}]',
    contract_note = '回跌线套餐统一信号契约：输入现价/警戒价/撤离价三个数值字段；输出统一 signal（高于警戒线/触发警戒/触发撤离）与 values{warningPrice,withdrawalPrice,close}。数值由后端权威计算，AI 仅写 analysis。'
WHERE strategy_key = 'pullbackLine' AND input_fields IS NULL AND deleted_at IS NULL;

-- 3) 内置战法契约播种：均线38战法（仅当为空时写入，幂等）
UPDATE strategies
SET input_fields = '[{"name":"ma3","label":"3日平均价","type":"number","desc":"近3日收盘均价"},{"name":"ma8","label":"8日平均价","type":"number","desc":"近8日收盘均价"},{"name":"close","label":"现价","type":"number","desc":"最新收盘价"}]',
    output_fields = '[{"name":"signal","label":"信号","type":"string","desc":"state+cross 拼接，如 多头可持有；金叉"},{"name":"ma3","label":"MA3","type":"number","desc":""},{"name":"ma8","label":"MA8","type":"number","desc":""},{"name":"state","label":"上下关系","type":"string","desc":"多头可持有/空头减仓/粘合"},{"name":"cross","label":"交叉","type":"string","desc":"金叉(买入)/死叉(卖出)/无"},{"name":"diffPct","label":"相差%","type":"number","desc":"(MA3-MA8)/MA8*100，正=多头"},{"name":"diffChange","label":"较昨日","type":"string","desc":"放大/缩小/持平"}]',
    contract_note = '均线38战法统一信号契约：输入 MA3/MA8/现价；输出统一 signal（state 与 cross 拼接）与 values{ma3,ma8,close,state,cross,diffPct,diffChange}。数值由后端权威计算（含相差值历史持久化），AI 仅写 analysis。'
WHERE strategy_key = 'ma3ma8' AND input_fields IS NULL AND deleted_at IS NULL;
