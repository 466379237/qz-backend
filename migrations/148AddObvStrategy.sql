-- ============================================================
-- 迁移脚本 148: 新增内置「OBV能量潮战法」
-- 涉及表：strategies / data_dicts
-- 用途：
--   1) strategies 表为存量用户播种内置战法 obv（幂等，同 124/125 播种模式）
--   2) 播种 OBV能量潮战法契约（input_fields/output_fields/contract_note，幂等，同 125 模式）
--   3) assessment_condition 数据字典新增"OBV能量潮战法"（strategy_obv，幂等，同 125 模式）
-- 理论汇总：OBV（能量潮）按收盘涨跌累加/累减成交量，反映量能资金流向；
--   OBV 高于其 30 日均线 = 量能配合（资金流入占优，看涨），低于 = 量能不济（资金流出占优，看跌）。
-- ============================================================

-- 1) 内置战法播种：OBV能量潮战法（幂等：仅当同用户无同名未删记录时插入）
INSERT INTO strategies (uuid, user_id, strategy_key, strategy_name, description, indicators, enabled, sort, created_at, updated_at)
SELECT
  UUID(),
  u.id,
  'obv',
  'OBV能量潮战法',
  '基于OBV(能量潮)对比其30日均线的量价配合战法：OBV在均线上方=量能配合看涨，下方=量能不济看跌',
  '["OBV","OBV30日均线"]',
  1,
  5,
  NOW(),
  NOW()
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM strategies s
  WHERE s.user_id = u.id AND s.strategy_key = 'obv' AND s.deleted_at IS NULL
);

-- 2) 内置战法契约播种：OBV能量潮战法（仅当为空时写入，幂等）
-- 核心框架：OBV=收盘涨当日累加成交量、跌当日累减、平盘不变（量能累计，单位手）；
-- OBV30日均线=OBV 的 30 日简单移动平均；量能状态=OBV 与均线上下关系；交叉=OBV 上穿/下穿均线。
UPDATE strategies
SET input_fields = '[{"name":"close","label":"现价","type":"number","desc":"最新收盘价"},{"name":"obv","label":"OBV","type":"number","desc":"能量潮累计值（手），收盘涨加量/跌减量"},{"name":"obvMa30","label":"OBV30日均线","type":"number","desc":"OBV 的 30 日简单移动平均"}]',
    output_fields = '[{"name":"signal","label":"信号","type":"string","desc":"量能状态+交叉拼接"},{"name":"obv","label":"OBV","type":"number","desc":""},{"name":"obvMa30","label":"OBV30日均线","type":"number","desc":""},{"name":"state","label":"量能状态","type":"string","desc":"OBV位于30日均线上方（量能配合）/下方（量能不济）/粘合"},{"name":"cross","label":"交叉","type":"string","desc":"金叉（OBV上穿均线，量能转强）/死叉（OBV下穿均线，量能转弱）/无"}]',
    contract_note = 'OBV能量潮战法统一信号契约：OBV（能量潮）按收盘价涨当日累加成交量、跌当日累减、平盘不变，反映量能资金流向（单位：手）。核心判据为 OBV 与其 30 日简单移动平均的上下关系：OBV 位于均线上方 = 量能配合（资金流入占优，方向看涨）；下方 = 量能不济（资金流出占优，方向看跌）；粘合 = 中性。辅以 OBV 上穿/下穿均线的金叉/死叉捕捉量能拐点。用法：1) 量价配合（价涨 OBV 涨）趋势可信，量价背离（价新高 OBV 不新高）警惕见顶；2) OBV 金叉先于价格金叉可作为先行指标；3) 震荡市 OBV 频繁上下穿均线，信号噪音大，宜结合趋势类战法过滤。输入现价/OBV/OBV30日均线；输出统一signal（量能状态+交叉拼接）与values{obv,obvMa30,state,cross}。数值由后端权威计算，AI仅写analysis。'
WHERE strategy_key = 'obv' AND input_fields IS NULL AND deleted_at IS NULL;

-- 3) 评估条件字典新增"OBV能量潮战法"（幂等：避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'assessment_condition' AND dict_value = 'strategy_obv';

-- 插入"OBV能量潮战法"字典项（sort=19，衔接现有最大 sort 18）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'ITEM', '评估条件', 'assessment_condition', 'OBV能量潮战法', 'strategy_obv', 19, TRUE,
        'OBV能量潮战法策略信号（STRATEGY 战法类型，供逻辑识别）', NOW(), NOW());
