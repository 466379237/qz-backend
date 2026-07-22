-- 计划模板表
CREATE TABLE IF NOT EXISTS `plan_templates` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `uuid` VARCHAR(36) NOT NULL COMMENT '唯一标识',
  `type` VARCHAR(32) NOT NULL COMMENT '模板类型标识（如 BUY_STOCK/SELL_STOCK/POSITION_CTRL）',
  `name` VARCHAR(64) NOT NULL COMMENT '模板名称（如 买入股票）',
  `action` ENUM('BUY', 'SELL', 'WATCH') NOT NULL COMMENT '默认操作方向',
  `priority` INT NOT NULL DEFAULT 2 COMMENT '默认优先级 1=高 2=中 3=低',
  `color` VARCHAR(10) DEFAULT '#409eff' COMMENT '默认颜色',
  `content` TEXT COMMENT '默认计划内容模板',
  `note` TEXT COMMENT '默认备注模板',
  `sort` INT NOT NULL DEFAULT 0 COMMENT '排序号',
  `enabled` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否启用',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_uuid` (`uuid`),
  UNIQUE KEY `uk_type` (`type`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='计划模板表';

-- 插入默认模板
INSERT INTO `plan_templates` (`uuid`, `type`, `name`, `action`, `priority`, `color`, `content`, `sort`, `enabled`) VALUES
(UUID(), 'BUY_STOCK', '买入股票', 'BUY', 2, '#409eff', '买入 {stockName}({stockCode})，目标价 ¥{targetPrice}', 1, 1),
(UUID(), 'SELL_STOCK', '卖出股票', 'SELL', 2, '#f56c6c', '卖出 {stockName}({stockCode})，目标价 ¥{targetPrice}', 2, 1),
(UUID(), 'POSITION_CTRL', '仓位控制', 'WATCH', 1, '#e6a23c', '仓位控制管理：建议仓位控制在 {targetPrice}% 以下', 3, 1);

-- weekly_plans 表新增 plan_type 字段
ALTER TABLE `weekly_plans`
  ADD COLUMN `plan_type` VARCHAR(32) DEFAULT NULL COMMENT '模板类型标识（关联 plan_templates.type）' AFTER `source`;