-- ============================================================
-- 迁移 036：创建日历事件表 calendar_events
-- ============================================================

CREATE TABLE IF NOT EXISTS `calendar_events` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `date` DATE NOT NULL COMMENT '事件日期',
  `priority` INT NOT NULL COMMENT '优先级: 1-3',
  `title` VARCHAR(100) NOT NULL COMMENT '事件标题',
  `content` TEXT NOT NULL COMMENT '事件内容',
  `status` VARCHAR(20) NOT NULL DEFAULT 'todo' COMMENT '状态: todo/done',
  `color` VARCHAR(10) NOT NULL DEFAULT '#409eff' COMMENT '颜色标识',
  `note` TEXT COMMENT '备注',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  `deleted_at` DATETIME DEFAULT NULL COMMENT '逻辑删除时间',
  `deleted_by` VARCHAR(50) DEFAULT NULL COMMENT '删除操作者',
  PRIMARY KEY (`id`),
  KEY `idx_date` (`date`),
  KEY `idx_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='日历事件表';
