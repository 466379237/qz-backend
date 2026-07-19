-- ============================================================
-- 迁移 037：增大 calendar_events.color 列长度以支持 rgb/rgba
-- 前端 el-color-picker 有 show-alpha 时返回 rgb()/rgba() 格式
-- 原 varchar(10) 只能存 hex(#409eff)，改为 varchar(30) 兼容
-- ============================================================

ALTER TABLE `calendar_events` MODIFY COLUMN `color` VARCHAR(30) NOT NULL DEFAULT '#409eff' COMMENT '颜色标识(hex/rgb/rgba)';
