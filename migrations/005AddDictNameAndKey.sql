-- 数据字典表新增 dict_name 和 dict_key 字段
ALTER TABLE data_dicts
  ADD COLUMN dict_name VARCHAR(64) DEFAULT NULL COMMENT '字典展示名称（如行业分类）' AFTER dict_type,
  ADD COLUMN dict_key VARCHAR(64) DEFAULT NULL COMMENT '字典引用 key（其他下拉框配置时引用）' AFTER dict_name;
