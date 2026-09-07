// 一次性脚本：添加「美国8月CPI公布」关注事件 + 周四(9/10)仓位控制70%提醒计划
//
// 背景：2026-09-11（周五）北京时间 20:30 公布美国8月CPI，为美联储 9/15-16 议息前
//       最后一份关键通胀数据。需要：
//   1. investment_events 新增一条「高」等级关注事件（发生时间 9/11 20:30，关注1周）
//   2. weekly_plans 新增一条 POS_CTRL 仓位控制提醒（plan_date=2026-09-10，70%以下）
//      注意：source 必须为 MANUAL——calendar-overview 每次加载会软删重建当月
//      SYSTEM+POS_CTRL 计划（generateReminderPlans），MANUAL 才能持久。
//
// 幂等：两步均先判重，存在则跳过，可安全重复执行。
//
// 运行：node scripts/add-cpi-event-position-plan.mjs  （通过 .env 的 DATABASE_URL 直连）
import 'dotenv/config';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';

const EVENT_TITLE = '美国8月CPI数据公布（9/11 周五 20:30，美联储议息前最后一份通胀数据）';
const EVENT_CONTENT =
  '北京时间9月11日（周五）20:30公布美国8月CPI，为美联储9月15-16日议息会议前最后一份关键通胀数据。' +
  '核心CPI环比≥0.3%将升温加息预期，压制高估值成长股与黄金；≤0.2%则利好风险资产。' +
  '前序事件：9月10日（周四）20:15欧央行利率决议、20:30美国8月PPI。';
const EVENT_NOTE = '操作预案：周四(9/10)起仓位控制在70%以下，数据落地前不加仓。';
const PLAN_CONTENT = '美国CPI公布前提醒（9/11 周五 20:30）：仓位控制在70%以下，数据落地前不加仓';

async function run() {
  const DATABASE_URL = process.env.DATABASE_URL;
  if (!DATABASE_URL) {
    console.error('[ERR] 缺少 DATABASE_URL 环境变量，请检查 qz-backend/.env');
    process.exit(1);
  }

  const conn = await mysql.createConnection({
    uri: DATABASE_URL,
    charset: 'utf8mb4',
    multipleStatements: true,
  });

  try {
    // ============================================================
    // 0. 确定 userId（取最近登录的活跃用户；系统存在 admin 测试账号）
    // ============================================================
    const [users] = await conn.query(
      'SELECT id, username, display_name FROM users ORDER BY last_login_at DESC, id ASC LIMIT 5',
    );
    if (users.length === 0) {
      console.error('[ERR] users 表中无有效用户，终止');
      process.exit(1);
    }
    if (users.length > 1) {
      console.log(`[WARN] 检测到 ${users.length} 个用户，取最近登录者：`, users.map((u) => `${u.id}/${u.username}`).join(', '));
    }
    const userId = users[0].id;
    console.log(`[0/2] 目标用户: id=${userId}, username=${users[0].username}（${users[0].display_name}）`);

    const now = new Date();

    // ============================================================
    // 1. 插入关注事件 investment_events（判重：同用户同标题存活记录）
    // ============================================================
    console.log('\n[1/2] 插入关注事件 ...');
    const [dupEvents] = await conn.query(
      'SELECT id FROM investment_events WHERE user_id = ? AND title = ? AND deleted_at IS NULL LIMIT 1',
      [userId, EVENT_TITLE],
    );
    let eventId = dupEvents[0]?.id ?? null;
    if (eventId) {
      console.log(`[SKIP] 事件已存在 id=${eventId}，跳过插入`);
    } else {
      const [ret] = await conn.query(
        `INSERT INTO investment_events
          (uuid, user_id, title, content, occurred_at, followed_at, follow_expire_at,
           level, status, ai_eval_status, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, '2026-09-11 20:30:00', NOW(), '2026-09-18 20:30:00',
           'HIGH', 'FOLLOWING', 'PENDING', ?, ?, ?)`,
        [crypto.randomUUID(), userId, EVENT_TITLE, EVENT_CONTENT, EVENT_NOTE, now, now],
      );
      eventId = ret.insertId;
      console.log(`[OK] 事件已创建 id=${eventId}`);
    }

    // ============================================================
    // 2. 插入仓位控制提醒 weekly_plans（plan_date=2026-09-10）
    //    判重：同用户当日 POS_CTRL 且内容含 CPI 的存活记录
    //    周字段与 weeklyPlan.service.getWeekInfo 口径一致（周一为周起始，ISO周数）
    // ============================================================
    console.log('\n[2/2] 插入仓位控制提醒计划 ...');
    const [dupPlans] = await conn.query(
      `SELECT id FROM weekly_plans
       WHERE user_id = ? AND plan_date = '2026-09-10' AND stock_code = 'POS_CTRL'
         AND content LIKE '%CPI%' AND deleted_at IS NULL LIMIT 1`,
      [userId],
    );
    let planId = dupPlans[0]?.id ?? null;
    if (planId) {
      console.log(`[SKIP] 提醒计划已存在 id=${planId}，跳过插入`);
    } else {
      const [ret] = await conn.query(
        `INSERT INTO weekly_plans
          (uuid, user_id, stock_code, stock_name, title, action, status, source, priority,
           content, color, plan_date, plan_year, plan_month,
           week_year, week_number, week_start_date, week_end_date,
           created_at, updated_at)
         VALUES (?, ?, 'POS_CTRL', '仓位控制', '仓位控制', 'WATCH', 'PENDING', 'MANUAL', 1,
           ?, '#f56c6c', '2026-09-10', 2026, 9,
           2026, 37, '2026-09-07', '2026-09-13', ?, ?)`,
        [crypto.randomUUID(), userId, PLAN_CONTENT, now, now],
      );
      planId = ret.insertId;
      console.log(`[OK] 提醒计划已创建 id=${planId}（plan_date=2026-09-10, source=MANUAL）`);
    }

    console.log(`\n[DONE] 事件 id=${eventId}, 仓位控制提醒计划 id=${planId}`);
  } finally {
    await conn.end();
  }
}

run().catch((err) => {
  console.error('[ERR]', err.message);
  process.exit(1);
});
