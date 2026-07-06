-- 数据字典表新增软删除字段
ALTER TABLE data_dicts
  ADD COLUMN deleted_at DATETIME DEFAULT NULL COMMENT '软删除时间' AFTER updated_at,
  ADD COLUMN deleted_by VARCHAR(50) DEFAULT NULL COMMENT '删除者' AFTER deleted_at;
