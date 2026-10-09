-- ============================================================
-- 迁移脚本 149: 新增内置「RSI相对强弱战法」
-- 涉及表：strategies / data_dicts
-- 用途：
--   1) strategies 表为存量用户播种内置战法 rsi（幂等，同 124/125 播种模式）
--   2) 播种 RSI相对强弱战法契约（input_fields/output_fields/contract_note，幂等，同 125 模式）
--   3) assessment_condition 数据字典新增"RSI相对强弱战法"（strategy_rsi，幂等，同 125 模式）
-- 理论汇总：RSI(14)（Wilder 平滑）衡量涨跌动能强弱；
--   以 50 为界定多空（>50 看涨、<50 看跌），>70 超买警惕回调、<30 超卖关注反弹。
-- ============================================================

-- 1) 内置战法播种：RSI相对强弱战法（幂等：仅当同用户无同名未删记录时插入）
INSERT INTO strategies (uuid, user_id, strategy_key, strategy_name, description, indicators, enabled, sort, created_at, updated_at)
SELECT
  UUID(),
  u.id,
  'rsi',
  'RSI相对强弱战法',
  '基于RSI(14)以50分界定多空的强弱战法：>50看涨/<50看跌，>70超买警惕回调、<30超卖关注反弹',
  '["RSI(14)"]',
  1,
  6,
  NOW(),
  NOW()
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM strategies s
  WHERE s.user_id = u.id AND s.strategy_key = 'rsi' AND s.deleted_at IS NULL
);

-- 2) 内置战法契约播种：RSI相对强弱战法（仅当为空时写入，幂等）
-- 核心框架：RSI(14)=14周期相对强弱指标（Wilder 平滑），衡量多空动能；区间=超买(>70)/超卖(<30)/强势区/弱势区/中性。
UPDATE strategies
SET input_fields = '[{"name":"close","label":"现价","type":"number","desc":"最新收盘价"},{"name":"rsi","label":"RSI(14)","type":"number","desc":"14 周期相对强弱指标（Wilder 平滑）"}]',
    output_fields = '[{"name":"signal","label":"信号","type":"string","desc":"区间+较昨日变化拼接"},{"name":"rsi","label":"RSI(14)","type":"number","desc":""},{"name":"zone","label":"区间","type":"string","desc":"超买（>70）/超卖（<30）/强势区（50~70）/弱势区（30~50）/中性（50附近）"},{"name":"change","label":"较昨日","type":"string","desc":"上升/下降/持平"}]',
    contract_note = 'RSI相对强弱战法统一信号契约：RSI(14)（Wilder 平滑）衡量一段时期内涨跌动能的相对强弱，取值 0~100。方向以 50 为界：RSI>50 多头占优（看涨）、RSI<50 空头占优（看跌）、=50 中性。区间判读：>70 为超买（警惕回调，不宜追高）、<30 为超卖（关注超跌反弹）、50~70 强势区（多头占优）、30~50 弱势区（空头占优）。辅以较昨日上升/下降判断动能边际变化。用法：1) 超买区不追多、超卖区不追空；2) 强势区回踩 50 不破可视为多头中继；3) 单边趋势中 RSI 可长期钝化在超买/超卖区，宜结合趋势类战法（如 MACD/38战法）过滤。输入现价/RSI(14)；输出统一signal（区间+较昨日变化拼接）与values{rsi,zone,change}。数值由后端权威计算，AI仅写analysis。'
WHERE strategy_key = 'rsi' AND input_fields IS NULL AND deleted_at IS NULL;

-- 3) 评估条件字典新增"RSI相对强弱战法"（幂等：避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'assessment_condition' AND dict_value = 'strategy_rsi';

-- 插入"RSI相对强弱战法"字典项（sort=20，衔接现有最大 sort 19）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'ITEM', '评估条件', 'assessment_condition', 'RSI相对强弱战法', 'strategy_rsi', 20, TRUE,
        'RSI相对强弱战法策略信号（STRATEGY 战法类型，供逻辑识别）', NOW(), NOW());
