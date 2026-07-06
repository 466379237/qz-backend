/**
 * 手动创建缺失的表并添加交易记录
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const url = process.env.DATABASE_URL;

async function main() {
  console.log('正在连接数据库...');
  const conn = await mysql.createConnection({ uri: url });
  console.log('数据库连接成功\n');
  
  try {
    // 1. 创建 trading_rounds 表
    console.log('→ 创建 trading_rounds 表...');
    await conn.execute(`
      CREATE TABLE IF NOT EXISTS trading_rounds (
        id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '轮次ID',
        stock_code VARCHAR(10) NOT NULL COMMENT '股票代码',
        stock_name VARCHAR(32) NOT NULL COMMENT '股票名称',
        round_number INT NOT NULL COMMENT '轮次序号（同一股票递增）',
        status ENUM('ACTIVE', 'CLOSED') DEFAULT 'ACTIVE' COMMENT '轮次状态：ACTIVE-进行中，CLOSED-已结束',
        open_date DATETIME NOT NULL COMMENT '开仓时间（首次买入时间）',
        close_date DATETIME COMMENT '平仓时间（持仓清零时间）',
        total_profit DECIMAL(12,2) COMMENT '本轮次总盈亏',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        deleted_at DATETIME,
        INDEX idx_stock_code (stock_code),
        INDEX idx_status (status)
      ) COMMENT='交易轮次表 - 记录每只股票的交易轮次'
    `);
    console.log('✓ trading_rounds 表创建成功\n');
    
    // 2. 创建 stop_loss_configs 表
    console.log('→ 创建 stop_loss_configs 表...');
    await conn.execute(`
      CREATE TABLE IF NOT EXISTS stop_loss_configs (
        id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '配置ID',
        stock_code VARCHAR(10) NOT NULL COMMENT '股票代码',
        stop_loss_price DECIMAL(10,3) COMMENT '固定止损价格',
        stop_loss_ratio DECIMAL(5,2) COMMENT '止损比例（百分比，如-5表示-5%）',
        trailing_stop_ratio DECIMAL(5,2) COMMENT '追踪止损比例（从最高点回落百分比）',
        is_active TINYINT(1) DEFAULT 1 COMMENT '是否启用',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        deleted_at DATETIME,
        UNIQUE KEY uk_stock_code (stock_code)
      ) COMMENT='止损配置表 - 存储每只股票的止损线配置'
    `);
    console.log('✓ stop_loss_configs 表创建成功\n');
    
    // 3. 检查并添加 trades 表的 reason 和 round_id 字段
    console.log('→ 检查 trades 表字段...');
    const [columns] = await conn.execute("SHOW COLUMNS FROM trades LIKE 'reason'");
    if (columns.length === 0) {
      console.log('  添加 reason 字段...');
      await conn.execute("ALTER TABLE trades ADD COLUMN reason TEXT COMMENT '交易理由（买入时必填，卖出时选填）'");
    }
    
    const [roundIdColumns] = await conn.execute("SHOW COLUMNS FROM trades LIKE 'round_id'");
    if (roundIdColumns.length === 0) {
      console.log('  添加 round_id 字段...');
      await conn.execute("ALTER TABLE trades ADD COLUMN round_id BIGINT COMMENT '关联的交易轮次ID'");
      await conn.execute("ALTER TABLE trades ADD INDEX idx_round_id (round_id)");
    }
    console.log('✓ trades 表字段检查完成\n');
    
    // 4. 添加交易记录
    const stockCode = '000063';
    const stockName = '中兴通讯';
    const tradeType = 'BUY';
    const quantity = 100;
    const price = 60;
    const amount = quantity * price;
    const tradeTime = new Date();
    
    console.log('准备添加交易记录:');
    console.log(`  股票: ${stockCode} ${stockName}`);
    console.log(`  方向: ${tradeType}`);
    console.log(`  数量: ${quantity}股`);
    console.log(`  价格: ¥${price}`);
    console.log(`  金额: ¥${amount}\n`);
    
    // 创建交易轮次
    console.log('→ 创建交易轮次...');
    const [roundResult] = await conn.execute(
      'INSERT INTO trading_rounds (stock_code, stock_name, round_number, status, open_date) VALUES (?, ?, 1, "ACTIVE", ?)',
      [stockCode, stockName, tradeTime]
    );
    const roundId = roundResult.insertId;
    console.log(`✓ 轮次创建成功: ID=${roundId}\n`);
    
    // 插入交易记录
    console.log('→ 插入交易记录...');
    const [result] = await conn.execute(
      `INSERT INTO trades (stock_code, stock_name, trade_type, quantity, price, amount, trade_time, source, parse_status, reason, round_id) 
       VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', 'SUCCESS', '手动添加持仓', ?)`,
      [stockCode, stockName, tradeType, quantity, price.toString(), amount.toFixed(2), tradeTime, roundId]
    );
    
    console.log('\n✓ 交易记录创建成功!');
    console.log(`  交易ID: ${result.insertId}`);
    console.log(`  关联轮次ID: ${roundId}`);
    console.log('\n请刷新 http://localhost:3002/dashboard 查看持仓数据');
    
  } catch (error) {
    console.error('\n✗ 操作失败:', error.message);
    throw error;
  } finally {
    await conn.end();
    console.log('\n数据库连接已关闭');
  }
}

main().catch(err => {
  console.error('\n错误:', err.message);
  process.exit(1);
});
