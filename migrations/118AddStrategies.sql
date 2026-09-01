-- ============================================================
-- 迁移脚本 118: 战法管理系统
-- 涉及表：strategies（新建）、trading_rounds（加列）
-- 用途：
--   1) 新建战法管理表 strategies（userId 隔离，软删），
--      作为 AI 战法维度唯一事实来源（38战法/回跌线套餐为内置种子）
--   2) trading_rounds 新增 strategy_id 列（交易轮次级归因战法）
--   3) 为存量用户播种 2 条内置战法（幂等）
-- ============================================================

-- 1) 战法管理表
CREATE TABLE IF NOT EXISTS strategies (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE COMMENT 'UUID',
  user_id BIGINT NOT NULL COMMENT '所属用户ID',
  strategy_key VARCHAR(32) NOT NULL COMMENT '维度键：内置 pullbackLine/ma3ma8；自建 strategy_<自定义>',
  strategy_name VARCHAR(64) NOT NULL COMMENT '战法名称（即AI面板维度显示名）',
  description VARCHAR(255) NULL COMMENT '战法描述',
  indicators VARCHAR(255) NULL COMMENT '关键指标名，JSON字符串数组',
  enabled TINYINT NOT NULL DEFAULT 1 COMMENT '是否启用：1启用 0停用（停用=AI维度整体下线）',
  sort INT NOT NULL DEFAULT 0 COMMENT '排序',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  UNIQUE KEY uk_user_key (user_id, strategy_key)
) COMMENT='战法管理表';

-- 2) 交易轮次归因战法（可空，兼容历史轮次；幂等：先查再加由执行侧 try/catch 兜底）
ALTER TABLE trading_rounds
  ADD COLUMN strategy_id BIGINT NULL COMMENT '关联战法ID（strategies.id）';

-- 3) 内置战法播种：回跌线套餐（幂等）
INSERT INTO strategies (uuid, user_id, strategy_key, strategy_name, description, indicators, enabled, sort, created_at, updated_at)
SELECT
  UUID(),
  u.id,
  'pullbackLine',
  '回跌线套餐',
  '基于警戒线/撤离线状态的回跌线套餐战法（默认启用）',
  '["警戒线","撤离线"]',
  1,
  1,
  NOW(),
  NOW()
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM strategies s
  WHERE s.user_id = u.id AND s.strategy_key = 'pullbackLine' AND s.deleted_at IS NULL
);

-- 4) 内置战法播种：均线38战法（幂等）
INSERT INTO strategies (uuid, user_id, strategy_key, strategy_name, description, indicators, enabled, sort, created_at, updated_at)
SELECT
  UUID(),
  u.id,
  'ma3ma8',
  '均线38战法',
  '基于MA3/MA8上下关系与金叉/死叉信号的均线38战法',
  '["3日平均价","8日平均价"]',
  1,
  2,
  NOW(),
  NOW()
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM strategies s
  WHERE s.user_id = u.id AND s.strategy_key = 'ma3ma8' AND s.deleted_at IS NULL
);
