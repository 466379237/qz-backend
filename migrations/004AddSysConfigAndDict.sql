-- 系统配置表
CREATE TABLE IF NOT EXISTS sys_configs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  config_key VARCHAR(64) NOT NULL,
  config_value VARCHAR(256) NOT NULL,
  config_name VARCHAR(64) NOT NULL,
  config_group VARCHAR(32) NOT NULL DEFAULT 'system',
  description VARCHAR(128) DEFAULT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_config_key (config_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 数据字典表
CREATE TABLE IF NOT EXISTS data_dicts (
  id BIGINT NOT NULL AUTO_INCREMENT,
  dict_type VARCHAR(32) NOT NULL,
  dict_label VARCHAR(64) NOT NULL,
  dict_value VARCHAR(64) NOT NULL,
  sort INT NOT NULL DEFAULT 0,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  description VARCHAR(128) DEFAULT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_dict_type (dict_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 系统配置初始数据
INSERT INTO sys_configs (config_key, config_value, config_name, config_group, description) VALUES
('sync_interval', '30', '股价同步间隔(分钟)', 'system', '自动同步股价的时间间隔'),
('sms_notification', 'true', '短信通知开关', 'notification', '是否接收短信通知'),
('trade_confirm_auto', 'false', '交易确认自动化', 'system', '是否自动确认交易信号');

-- 数据字典初始数据
INSERT INTO data_dicts (dict_type, dict_label, dict_value, sort, description) VALUES
('industry', '银行', 'BANK', 1, '银行行业'),
('industry', '证券', 'SECURITIES', 2, '证券行业'),
('industry', '科技', 'TECH', 3, '科技行业'),
('trade_direction', '买入', 'BUY', 1, '买入方向'),
('trade_direction', '卖出', 'SELL', 2, '卖出方向'),
('signal_type', '买入信号', 'BUY', 1, NULL),
('signal_type', '卖出信号', 'SELL', 2, NULL),
('signal_type', '止损信号', 'STOP_LOSS', 3, NULL),
('signal_type', '止盈信号', 'TAKE_PROFIT', 4, NULL),
('signal_type', '关注信号', 'WATCH', 5, NULL);
