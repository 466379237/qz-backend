-- ============================================================
-- 迁移脚本 125: 新增内置「MACD快速战法」（参数 6/13/5）
-- 涉及表：strategies / data_dicts
-- 用途：
--   1) strategies 表为存量用户播种内置战法 macdFast（幂等，同 124 播种模式）
--   2) 播种 MACD快速战法契约（input_fields/output_fields/contract_note，幂等，同 119 模式）
--   3) assessment_condition 数据字典新增"MACD快速战法"（strategy_macd_fast，幂等，同 124 模式）
-- 理论汇总：参考 MACD 战法延伸的快周期版本，参数 EMA(6)-EMA(13)+EMA(DIF,5)，
--   以 6 天为周期更快反应行情变化；滞后更轻但震荡市更易假信号，需结合趋势过滤。
-- ============================================================

-- 1) 内置战法播种：MACD快速战法（幂等：仅当同用户无同名未删记录时插入）
INSERT INTO strategies (uuid, user_id, strategy_key, strategy_name, description, indicators, enabled, sort, created_at, updated_at)
SELECT
  UUID(),
  u.id,
  'macdFast',
  'MACD快速战法',
  '基于MACD快速参数(6/13/5)的MACD战法，按6天周期更快反应行情变化',
  '["DIF","DEA","MACD柱"]',
  1,
  4,
  NOW(),
  NOW()
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM strategies s
  WHERE s.user_id = u.id AND s.strategy_key = 'macdFast' AND s.deleted_at IS NULL
);

-- 2) 内置战法契约播种：MACD快速战法（仅当为空时写入，幂等）
-- 核心框架：DIF=EMA(6)-EMA(13)=速度，DEA=EMA(DIF,5)=速度趋势（平均车速），MACD柱=(DIF-DEA)*2=加速度（动能增减）
-- 与标准 MACD(12,26,9) 相比：以 6 天为周期，EMA 记忆更短、反应更快；代价是震荡市更易产生假信号。
UPDATE strategies
SET input_fields = '[{"name":"close","label":"现价","type":"number","desc":"最新收盘价"},{"name":"dif","label":"DIF","type":"number","desc":"EMA(6)-EMA(13)，速度；>0为D档 <0为R档"},{"name":"dea","label":"DEA","type":"number","desc":"EMA(DIF,5)，速度的趋势（平均车速）"},{"name":"macdBar","label":"MACD柱","type":"number","desc":"(DIF-DEA)*2，加速度（动能增减）"}]',
    output_fields = '[{"name":"signal","label":"信号","type":"string","desc":"零轴档位+交叉位置+柱变化拼接"},{"name":"dif","label":"DIF","type":"number","desc":""},{"name":"dea","label":"DEA","type":"number","desc":""},{"name":"macdBar","label":"MACD柱","type":"number","desc":""},{"name":"zone","label":"零轴档位","type":"string","desc":"零轴上方（D档）/零轴下方（R档）"},{"name":"cross","label":"交叉","type":"string","desc":"金叉/死叉/无"},{"name":"crossZone","label":"交叉位置","type":"string","desc":"水上金叉（强势买入）/水下金叉（反弹，谨慎）/水上死叉（强势股回调）/水下死叉（弱势看空）/无"},{"name":"barChange","label":"柱变化","type":"string","desc":"红柱放大（动能增强）/红柱缩短（动能减弱）/绿柱缩短（动能减弱）/绿柱放大（动能增强）/柱走平"}]',
    contract_note = 'MACD快速战法统一信号契约：参考 MACD 战法延伸的快周期版本，核心框架 DIF=EMA(6)-EMA(13)（速度/涨跌急缓）、DEA=EMA(DIF,5)（速度的趋势/平均车速）、MACD柱=(DIF-DEA)*2（加速度/动能增减）。以 6 天为周期，比标准 MACD(12,26,9) 反应更快，能更及时捕捉行情转折；代价是 EMA 记忆短、对噪音更敏感，震荡市更容易出现假信号，需结合大级别趋势/均线过滤。用法与 MACD 战法一致：1)水上金叉才是信号，水下金叉只是反弹；2)柱子看背离，价格新高但红柱缩=动能衰竭；3)回踩看 DEA，DIF 回踩不破=减速非掉头。输入现价/DIF/DEA/MACD柱；输出统一signal（零轴档位+交叉位置+柱变化拼接）与values{dif,dea,macdBar,zone,cross,crossZone,barChange}。数值由后端权威计算，AI仅写analysis。'
WHERE strategy_key = 'macdFast' AND input_fields IS NULL AND deleted_at IS NULL;

-- 3) 评估条件字典新增"MACD快速战法"（幂等：避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'assessment_condition' AND dict_value = 'strategy_macd_fast';

-- 插入"MACD快速战法"字典项（sort=18，衔接现有最大 sort 17）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'ITEM', '评估条件', 'assessment_condition', 'MACD快速战法', 'strategy_macd_fast', 18, TRUE,
        'MACD快速战法策略信号（STRATEGY 战法类型，供逻辑识别）', NOW(), NOW());
