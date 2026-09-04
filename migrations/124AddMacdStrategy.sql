-- ============================================================
-- 迁移脚本 124: 新增内置「MACD战法」
-- 涉及表：strategies / data_dicts
-- 用途：
--   1) strategies 表为存量用户播种内置战法 macd（幂等，同 118 播种模式）
--   2) 播种 MACD 战法契约（input_fields/output_fields/contract_note，幂等，同 119 模式）
--   3) assessment_condition 数据字典新增"MACD战法"（strategy_macd，幂等，同 114 模式）
-- 理论汇总：DIF=速度 / DEA=速度趋势 / MACD柱=加速度；零轴定档位、金叉死叉定油门刹车
-- ============================================================

-- 1) 内置战法播种：MACD战法（幂等：仅当同用户无同名未删记录时插入）
INSERT INTO strategies (uuid, user_id, strategy_key, strategy_name, description, indicators, enabled, sort, created_at, updated_at)
SELECT
  UUID(),
  u.id,
  'macd',
  'MACD战法',
  '基于MACD零轴档位、金叉死叉与柱状动能关系的MACD战法',
  '["DIF","DEA","MACD柱"]',
  1,
  3,
  NOW(),
  NOW()
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM strategies s
  WHERE s.user_id = u.id AND s.strategy_key = 'macd' AND s.deleted_at IS NULL
);

-- 2) 内置战法契约播种：MACD战法（仅当为空时写入，幂等）
-- 核心框架：DIF=EMA(12)-EMA(26)=速度，DEA=EMA(DIF,9)=速度趋势（平均车速），MACD柱=(DIF-DEA)*2=加速度（动能增减）
UPDATE strategies
SET input_fields = '[{"name":"close","label":"现价","type":"number","desc":"最新收盘价"},{"name":"dif","label":"DIF","type":"number","desc":"EMA(12)-EMA(26)，速度；>0为D档 <0为R档"},{"name":"dea","label":"DEA","type":"number","desc":"EMA(DIF,9)，速度的趋势（平均车速）"},{"name":"macdBar","label":"MACD柱","type":"number","desc":"(DIF-DEA)*2，加速度（动能增减）"}]',
    output_fields = '[{"name":"signal","label":"信号","type":"string","desc":"零轴档位+交叉位置+柱变化拼接"},{"name":"dif","label":"DIF","type":"number","desc":""},{"name":"dea","label":"DEA","type":"number","desc":""},{"name":"macdBar","label":"MACD柱","type":"number","desc":""},{"name":"zone","label":"零轴档位","type":"string","desc":"零轴上方（D档）/零轴下方（R档）"},{"name":"cross","label":"交叉","type":"string","desc":"金叉/死叉/无"},{"name":"crossZone","label":"交叉位置","type":"string","desc":"水上金叉（强势买入）/水下金叉（反弹，谨慎）/水上死叉（强势股回调）/水下死叉（弱势看空）/无"},{"name":"barChange","label":"柱变化","type":"string","desc":"红柱放大（动能增强）/红柱缩短（动能减弱）/绿柱缩短（动能减弱）/绿柱放大（动能增强）/柱走平"}]',
    contract_note = 'MACD战法统一信号契约：核心框架 DIF=EMA(12)-EMA(26)（速度/涨跌急缓）、DEA=EMA(DIF,9)（速度的趋势/平均车速）、MACD柱=(DIF-DEA)*2（加速度/动能增减）。零轴定档位：DIF>0=零上D档（前进），DIF<0=零下R档（倒车），金叉死叉定油门刹车。滞后根源：EMA是无限记忆递归加权平均（α=2/(N+1)），26天前数据权重合计仍占约15%，调小参数只能减轻滞后不能消除。假信号原因：震荡市DIF围绕零轴频繁摆动，两线缠绕，金叉死叉带不动价格。三个用法：1)水上金叉才是信号，水下金叉只是反弹（R档踩刹车，不是反转）；2)柱子看背离，价格新高但红柱缩=松油门，动能衰竭时收紧止损；3)回踩看DEA，DIF回踩不破=减速非掉头。终极口诀：方向看零轴、反转看柱子、进场看回踩、震荡别用MACD。输入现价/DIF/DEA/MACD柱；输出统一signal（零轴档位+交叉位置+柱变化拼接）与values{dif,dea,macdBar,zone,cross,crossZone,barChange}。数值由后端权威计算，AI仅写analysis。'
WHERE strategy_key = 'macd' AND input_fields IS NULL AND deleted_at IS NULL;

-- 3) 评估条件字典新增"MACD战法"（幂等：避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'assessment_condition' AND dict_value = 'strategy_macd';

-- 插入"MACD战法"字典项（sort=17，衔接现有最大 sort 16）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'ITEM', '评估条件', 'assessment_condition', 'MACD战法', 'strategy_macd', 17, TRUE,
        'MACD战法策略信号（STRATEGY 战法类型，供逻辑识别）', NOW(), NOW());