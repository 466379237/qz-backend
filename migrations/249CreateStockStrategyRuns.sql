-- ============================================================
-- 迁移 249: 三号战法信号状态表 stock_strategy_runs
--   场景：个人复盘-个股页「交易与风控」分区新增「三号战法 v9」卡片。
--        信号引擎是纯函数（services/strategyV9.engine.ts），每天按 K 线日期推进一次状态，
--        状态必须跨日落库，第二天才能接着算（回测里这些是内存变量）。
--   按「用户 + 股票 + 战法 + 信号日」保存一行，同一天重复运行覆盖为最新结果；
--        最新一行 = 当前状态，历史行可直接回看。
--   state_json / meta_json / plan_json / params_json 分别是：可继续推进的状态、
--        当日全部中间值、下一买/卖挂单价与数量等展示值、本次使用的参数。
--   幂等：CREATE TABLE IF NOT EXISTS。
-- ============================================================

CREATE TABLE IF NOT EXISTS stock_strategy_runs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  user_id BIGINT NOT NULL COMMENT '所属用户',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码',
  stock_name VARCHAR(32) NOT NULL DEFAULT '' COMMENT '证券名称',
  strategy VARCHAR(32) NOT NULL COMMENT '战法 id，如 GRID_TREND_V9',
  version INT NOT NULL COMMENT '战法版本号',
  trade_date DATE NOT NULL COMMENT '信号日（所用 K 线最后一根的日期）',
  kline_date DATE NULL COMMENT '本次计算所用 K 线的截止日期',
  position INT NOT NULL DEFAULT 0 COMMENT '当日实际持仓数量',
  action VARCHAR(8) NOT NULL DEFAULT 'HOLD' COMMENT '当日信号 BUY/SELL/HOLD',
  trigger_price DECIMAL(12,3) NULL COMMENT '信号触发价',
  qty INT NOT NULL DEFAULT 0 COMMENT '信号对应数量（股）',
  reason VARCHAR(255) NOT NULL DEFAULT '' COMMENT '信号说明',
  initialized TINYINT NOT NULL DEFAULT 0 COMMENT '1=本行是启用日初始化状态',
  adjusted TINYINT NOT NULL DEFAULT 0 COMMENT '1=本次计算做了复权因子校正',
  state_json JSON NULL COMMENT '可继续推进的策略状态',
  meta_json JSON NULL COMMENT '当日全部中间值（趋势/偏离度/三指标/浮盈等）',
  plan_json JSON NULL COMMENT '下一买/卖挂单价与数量等展示值',
  params_json JSON NULL COMMENT '本次使用的参数（含用户覆盖项）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ssr_user_stock_strategy_date (user_id, stock_code, strategy, trade_date),
  KEY idx_ssr_user_strategy_date (user_id, strategy, trade_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='战法信号状态（按用户+股票+战法+信号日）';
