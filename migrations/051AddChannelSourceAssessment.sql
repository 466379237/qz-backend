-- ============================================================
-- 051 新增"来自渠道商"评估条件字典项
-- 涉及表：data_dicts
-- 用途：在 assessment_condition 字典中新增一条"来自渠道商"，
--       用于标注该评估条件来源于外部渠道商推荐
-- ============================================================

-- 幂等处理：避免重复插入
DELETE FROM data_dicts WHERE dict_key = 'assessment_condition' AND dict_value = 'from_channel';

-- 插入"来自渠道商"字典项（sort=15，与现有最大 sort 14 衔接）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'ITEM', '评估条件', 'assessment_condition', '来自渠道商', 'from_channel', 15, TRUE,
        '该评估条件来自外部渠道商推荐（信号源/牛人团等）', NOW(), NOW());
