-- ============================================================
-- 迁移脚本 148: stock_pool 市场状态 + 网格状态系数配置
-- 功能：① 给 stock_pool 新增 market_status 列（上升/下跌/震荡/超买/超卖），
--          个人复盘切股时与 AI 推断状态对比，不一致弹窗确认后落库；
--       ② 写入 sys_configs.grid_status_factors（状态→网格档位系数 JSON），
--          弹窗确认状态后按「推荐档位(涨跌幅算法) × 状态系数」自动改写涨/跌档位。
-- 分组：grid_trading（常用设置「网格交易」分组，仍可在页面改）
-- 幂等：重复执行相同 ALTER ADD COLUMN 会因列已存在而报错，由 migrate.ts 的 try/catch 静默跳过；
--       sys_configs 用 INSERT ... WHERE NOT EXISTS。
-- ============================================================

ALTER TABLE stock_pool
  ADD COLUMN market_status VARCHAR(16) NULL COMMENT '市场状态:上升/下跌/震荡/超买/超卖(个人复盘弹窗确认,AI推断辅助,空=未设置)' AFTER stock_status;

-- 状态→网格档位系数（up=涨档卖出%系数 / down=跌档买入%系数）：
-- 下跌 down×1.5 跌档调大、超买 up×1.25 冲高卖出机会大、超卖 down×0.8 低位易反弹买入档收窄、上升/震荡不调
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'grid_status_factors',
  '{"上升":{"up":1,"down":1},"下跌":{"up":1,"down":1.5},"震荡":{"up":1,"down":1},"超买":{"up":1.25,"down":1},"超卖":{"up":1,"down":0.8}}',
  '市场状态网格档位系数',
  'grid_trading',
  '状态→网格档位系数(JSON:up=涨档系数,down=跌档系数)。基准取涨跌幅推荐档位(grid_tier)，确认状态后乘算修正；下跌down×1.5、超买up×1.25、超卖down×0.8、上升/震荡不调',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'grid_status_factors');
