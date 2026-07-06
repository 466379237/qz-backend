-- 移除 dict_type 列的 NOT NULL 约束，统一使用 dict_key 作为字典类型唯一标识
ALTER TABLE data_dicts
  MODIFY COLUMN dict_type VARCHAR(32) DEFAULT NULL COMMENT '字典类型（已弃用，请使用 dict_key）' AFTER id;
