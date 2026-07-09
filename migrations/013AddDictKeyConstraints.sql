-- ============================================================
-- 迁移脚本 013: dict_key 字段约束修复
-- 功能：
--   1. 将已有 NULL 值的 dict_key 设为默认值
--   2. 添加 NOT NULL 约束
--   3. 清理重复数据
--   4. 添加唯一约束 (dict_key, dict_value)
-- ============================================================

-- 1. 将 dict_key 改为 NOT NULL：先处理已有 NULL 值的行
UPDATE data_dicts SET dict_key = 'unknown' WHERE dict_key IS NULL;

-- 2. 添加 NOT NULL 约束
ALTER TABLE data_dicts MODIFY dict_key VARCHAR(64) NOT NULL COMMENT '字典引用 key';

-- 3. 删除重复的 ITEM 行（保留 id 最小的）
-- 对每个 (dict_key, dict_value) 组合，只保留一条
DELETE t1 FROM data_dicts t1
INNER JOIN data_dicts t2
WHERE t1.id > t2.id
  AND t1.dict_key = t2.dict_key
  AND t1.dict_value = t2.dict_value
  AND t1.deleted_at IS NULL
  AND t2.deleted_at IS NULL;

-- 4. 添加唯一约束：同一字典下同一值不能重复
ALTER TABLE data_dicts ADD UNIQUE KEY uk_dict_key_value (dict_key, dict_value);
