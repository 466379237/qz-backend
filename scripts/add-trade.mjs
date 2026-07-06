/**
 * 手动添加交易记录脚本
 * 用于在dashboard中添加持仓数据
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const url = process.env.DATABASE_URL;

async function main() {
  console.log('正在连接数据库...');
  const conn = await mysql.createConnection({ uri: url });
  console.log('数据库连接成功\n');
  
  // 交易信息：买入中兴通讯100股，价格60元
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
  
  try {
    // 检查是否已有活跃轮次
    const [rounds] = await conn.execute(
      'SELECT id, round_number FROM trading_rounds WHERE stock_code = ? AND status = "ACTIVE" AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
      [stockCode]
    );
    
    let roundId;
    if (rounds.length > 0) {
      roundId = rounds[0].id;
      console.log(`✓ 找到活跃轮次: ID=${roundId}, 第${rounds[0].round_number}轮`);
    } else {
      // 获取该股票的最大轮次号
      const [maxResult] = await conn.execute(
        'SELECT MAX(round_number) as maxRound FROM trading_rounds WHERE stock_code = ? AND deleted_at IS NULL',
        [stockCode]
      );
      const nextRoundNumber = (maxResult[0]?.maxRound || 0) + 1;
      
      // 创建新轮次
      console.log(`→ 创建新轮次: 第${nextRoundNumber}轮`);
      const [insertResult] = await conn.execute(
        'INSERT INTO trading_rounds (stock_code, stock_name, round_number, status, open_date) VALUES (?, ?, ?, "ACTIVE", ?)',
        [stockCode, stockName, nextRoundNumber, tradeTime]
      );
      roundId = insertResult.insertId;
      console.log(`✓ 轮次创建成功: ID=${roundId}\n`);
    }
    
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
