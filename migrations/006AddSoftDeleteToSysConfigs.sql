-- 系统配置表添加软删除字段
ALTER TABLE sys_configs
ADD COLUMN deleted_at datetime DEFAULT NULL COMMENT '软删除时间';
