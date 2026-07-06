-- 新增 dict_row_type 字段，区分字典类目(CATALOG)和字典值(ITEM)
ALTER TABLE data_dicts
  ADD COLUMN dict_row_type ENUM('CATALOG', 'ITEM') NOT NULL DEFAULT 'ITEM' COMMENT '行类型: CATALOG=字典类目, ITEM=字典值' AFTER id;

-- 将已存在的占位行（dictLabel=dictName AND dictValue=dictKey）标记为 CATALOG
UPDATE data_dicts
SET dict_row_type = 'CATALOG', dict_label = NULL, dict_value = NULL
WHERE dict_label = dict_name AND dict_value = dict_key;

-- 其余行标记为 ITEM（默认已是 ITEM，此处保障所有行都有正确标记）
UPDATE data_dicts
SET dict_row_type = 'ITEM'
WHERE dict_row_type IS NULL;