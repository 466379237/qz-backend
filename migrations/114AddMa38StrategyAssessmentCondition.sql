-- ============================================================
-- 迁移脚本 114: assessment_condition 数据字典新增"均线38战法"
-- 涉及表：data_dicts
-- 用途：在评估条件字典中新增"均线38战法"选项，
--       供股票手动评估勾选及后续战法测试逻辑识别
-- dict_value = 'strategy_ma38'，统一以 STRATEGY_PREFIX 前缀标识战法类型
-- ============================================================

-- 幂等处理：避免重复插入
DELETE FROM data_dicts WHERE dict_key = 'assessment_condition' AND dict_value = 'strategy_ma38';

-- 插入"均线38战法"字典项（sort=16，衔接现有最大 sort 15）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'ITEM', '评估条件', 'assessment_condition', '均线38战法', 'strategy_ma38', 16, TRUE,
        '均线38战法策略信号（STRATEGY 战法类型，供逻辑识别）', NOW(), NOW());