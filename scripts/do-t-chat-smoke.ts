/**
 * 做T 聊天登记（/do-t/chat/parse、/do-t/chat/preview、POST /records source=CHAT）验证脚本
 *
 * 做法：直接 import Hono app 用 app.request 走真实路由 + JWT + MySQL；测试数据直接落库，finally 全量清理。
 * 另对 chat.provider 的上下文标的决策（resolveContextTarget）做进程内断言（串标防线）。
 *
 * 覆盖：
 *   1) 原文解析「闻泰做T卖了300股 12.26元」→ 600745 + 反T + 300股 + 12.26
 *   2) 意图门：无做T 词且无草稿 → matched:false（闲聊路径）
 *   3) 缺参追问：缺价格 / 缺数量 / 缺股票 / 无线索，一次只问一个
 *   4) 标的歧义：名单多只命中 → candidates 反问，不猜
 *   5) 上下文决策：绑 512630 问闻泰 → 注入 600745；无线索 → null（大盘语境）；多只 → ambiguous
 *   6) preview：与落库同一算价内核，feasible 读数与 confirm 落库逐位一致
 *   7) confirm（source=CHAT）落库 + sourceChannel=CHAT + 重复确认幂等（不产生第二条）
 *
 * 运行：npm run test:dot:chat
 */
import { strict as assert } from 'node:assert';
import { and, eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import { users, stockPool, intradayTRecords, intradayTFills, chatConversations, chatMessages } from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { latestTradingDay } from '../src/utils/tradingDays.js';
import { chatService } from '../src/modules/data-analysis/providers/chat.provider.js';
import { stockCandidatesService } from '../src/services/stockCandidates.service.js';

let passed = 0;
function check(label: string): void {
  passed += 1;
  console.log(`✔ ${label}`);
}

async function api(
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function expectOk(result: { json: any }, label: string): any {
  assert.equal(result.json?.code, 0, `${label}：期望 code=0，实际 ${result.json?.code} / ${result.json?.message}`);
  return result.json.data;
}

async function main() {
  await initDatabase();
  const db = getDb();

  const username = `qa_dot_chat_${Date.now()}`;
  const insertedUser = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA做T聊天',
    role: 'ADMIN',
  }).$returningId();
  const userId = insertedUser[0]?.id as number;
  assert.ok(userId > 0);

  const token = jwt.sign({ userId, username, role: 'ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' });

  // 持仓：闻泰科技 + 卫星ETF（复现串标场景）+ 一只带「闻泰」前缀的歧义股（后加）
  await db.insert(stockPool).values([
    { uuid: generateUuid(), userId, stockCode: '600745', stockName: '闻泰科技', securityType: 'STOCK', quantity: 1000, costPrice: '12.000', latestPrice: '12.300' },
    { uuid: generateUuid(), userId, stockCode: '512630', stockName: '卫星ETF', securityType: 'ETF', quantity: 5000, costPrice: '1.200', latestPrice: '1.250' },
  ]);

  const tradeDay = latestTradingDay();
  const openTime = `${tradeDay} 10:05:00`;

  try {
    // ---- 1) 意图门：闲聊不触发 ----
    let res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '今天大盘气氛如何' });
    let data = expectOk(res, '闲聊 parse');
    assert.equal(data.matched, false, '无做T 词应返回 matched:false');
    check('意图门：闲聊不触发做T 解析');

    // ---- 2) 原文解析 ----
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '闻泰做T卖了300股 12.26元' });
    data = expectOk(res, '原文 parse');
    assert.equal(data.matched, true, '原文应命中做T 意图');
    assert.equal(data.draft.stockCode, '600745', `标的应解析为 600745，实际 ${data.draft.stockCode}`);
    assert.equal(data.draft.stockName, '闻泰科技');
    assert.equal(data.draft.direction, 'SELL_FIRST');
    assert.equal(data.draft.openQty, 300);
    assert.equal(data.draft.openPrice, 12.26);
    assert.equal(data.missing, null, `完整指令不应有缺失项，实际 ${JSON.stringify(data.missing)}`);
    assert.equal(data.candidates.length, 0);
    check('原文解析：闻泰→600745、反T、300股、12.26元');

    // ---- 3) preview：与落库同一内核 ----
    res = await api(token, 'POST', '/api/v1/do-t/chat/preview', { ...data.draft, openTime });
    const preview = expectOk(res, 'preview');
    assert.equal(preview.feasible, true, `preview 应可行，实际 ${JSON.stringify(preview)}`);
    assert.equal(preview.stockCode, '600745');
    assert.equal(preview.openQty, 300);
    assert.ok(preview.breakevenClosePrice > 0 && preview.targetClosePrice > 0);
    assert.ok(preview.openFee.total > 0);
    const breakeven = preview.breakevenClosePrice;
    const target = preview.targetClosePrice;
    check(`preview：不亏回买价 ${breakeven} / 目标回买价 ${target} / 首腿费用 ${preview.openFee.total}`);

    // ---- 4) confirm（source=CHAT）落库 ----
    res = await api(token, 'POST', '/api/v1/do-t/records', { ...data.draft, openTime, source: 'CHAT', note: '聊天登记' });
    const created = expectOk(res, 'confirm 落库');
    assert.equal(created.record.stockCode, '600745');
    assert.equal(Number(created.record.breakevenClosePrice), breakeven, '落库不亏价应与 preview 逐位一致');
    assert.equal(Number(created.record.targetClosePrice), target, '落库目标价应与 preview 逐位一致');
    check(`confirm 落库：${created.record.stockName} 反T 300股@${created.record.openPrice}，不亏价 ${created.record.breakevenClosePrice}`);

    // sourceChannel=CHAT 直查 DB
    const [row] = await db.select().from(intradayTRecords)
      .where(and(eq(intradayTRecords.userId, userId), eq(intradayTRecords.stockCode, '600745'))).limit(1);
    assert.ok(row, '记录应已落库');
    assert.equal(row.sourceChannel, 'CHAT', `sourceChannel 应为 CHAT，实际 ${row.sourceChannel}`);
    check('落库来源 sourceChannel=CHAT');

    // ---- 5) 幂等：重复确认不产生第二条 ----
    res = await api(token, 'POST', '/api/v1/do-t/records', { ...data.draft, openTime, source: 'CHAT' });
    const dup = expectOk(res, '重复 confirm');
    assert.equal(dup.duplicated, true, '重复提交应返回 duplicated=true');
    const rows = await db.select().from(intradayTRecords)
      .where(and(eq(intradayTRecords.userId, userId), eq(intradayTRecords.stockCode, '600745')));
    assert.equal(rows.length, 1, `重复确认不应产生第二条，实际 ${rows.length}`);
    check('重复确认幂等：duplicated=true 且仅一条');

    // ---- 6) 上下文决策（串标防线，进程内断言；先测单只持仓场景）----
    const conv = await chatService.createConversation(userId, { stockCode: '512630', stockName: '卫星ETF' });
    const convUuid = conv.uuid;
    // 6.1 绑 512630 问闻泰 → 文本优先，必须 600745
    let ctxTarget = await (chatService as any).resolveContextTarget('闻泰做T卖了300股 12.26元', userId);
    assert.equal(ctxTarget.keyword, '600745', `绑 A 问 B 必须解析出 B，实际 ${JSON.stringify(ctxTarget)}`);
    assert.equal(ctxTarget.fromQuestion, true);
    check('绑512630问闻泰：上下文标的=600745（不出现512630）');
    // 6.2 无任何股票线索 → null（大盘语境），不拿绑定/持仓兜底
    ctxTarget = await (chatService as any).resolveContextTarget('帮我看看那个', userId);
    assert.equal(ctxTarget.keyword, null, `无线索必须返回 null，实际 ${JSON.stringify(ctxTarget)}`);
    assert.equal(ctxTarget.ambiguous.length, 0);
    check('无线索问句：无标的语境（不兜底 512630/持仓）');

    // ---- 7) 缺参追问：一次只问一个 ----
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '闻泰做T卖了12.26元' });
    data = expectOk(res, '缺数量 parse');
    assert.equal(data.draft.stockCode, '600745');
    assert.equal(data.draft.openQty, null);
    assert.equal(data.missing?.field, 'qty');
    assert.ok(data.missing.question.includes('数量'));
    check('缺数量 → 追问数量');

    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '闻泰做T卖了300股' });
    data = expectOk(res, '缺价格 parse');
    assert.equal(data.missing?.field, 'price');
    check('缺价格 → 追问价格');

    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '做T卖了300股 12.26元' });
    data = expectOk(res, '缺股票 parse');
    assert.equal(data.draft.stockCode, '');
    assert.equal(data.missing?.field, 'stock');
    assert.ok(data.missing.question.includes('股票名称或代码'));
    check('缺股票 → 追问标的');

    // 追问补全（草稿合并）：上一轮缺数量，回答「300股」应合并出完整草稿
    const baseParse = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '闻泰做T卖了12.26元' });
    const baseData = expectOk(baseParse, '合并基准');
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '300股', draft: baseData.draft });
    data = expectOk(res, '追问合并');
    assert.equal(data.missing, null, `补全后应完整，实际 ${JSON.stringify(data.missing)}`);
    assert.equal(data.draft.openQty, 300);
    assert.equal(data.draft.openPrice, 12.26);
    assert.equal(data.draft.stockCode, '600745');
    check('追问草稿合并：300股 → 完整草稿');

    // ---- 8) 标的歧义：多只命中不猜 ----
    await db.insert(stockPool).values({
      uuid: generateUuid(), userId, stockCode: '600746', stockName: '闻泰二号', securityType: 'STOCK',
      quantity: 1000, costPrice: '5.000', latestPrice: '5.100',
    });
    stockCandidatesService.invalidate(userId);
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '闻泰做T卖了300股 12.26元' });
    data = expectOk(res, '歧义 parse');
    assert.equal(data.candidates.length, 2, `应返回 2 个候选，实际 ${JSON.stringify(data.candidates)}`);
    assert.equal(data.missing?.field, 'stock');
    assert.ok(data.missing.question.includes('多个匹配'), `反问文案应提示歧义，实际「${data.missing.question}」`);
    assert.equal(data.draft.stockCode, '', '歧义时不得选定任何标的');
    check('标的歧义：candidates 反问，不猜不选');

    // 8.1 文本同时命中两只 → ambiguous（上下文决策）
    ctxTarget = await (chatService as any).resolveContextTarget('闻泰怎么样', userId);
    assert.equal(ctxTarget.keyword, null);
    assert.equal(ctxTarget.ambiguous.length, 2, `应返回 2 个歧义候选，实际 ${JSON.stringify(ctxTarget.ambiguous)}`);
    check('一提两只：ambiguous 反问，不注入任何数据');
    // 8.2 会话解绑后问大盘（解绑即无 chip，仍是无标的语境）
    await chatService.updateConversation(userId, convUuid, { stockCode: null, stockName: null });
    ctxTarget = await (chatService as any).resolveContextTarget('今天大盘怎么样', userId);
    assert.equal(ctxTarget.keyword, null);
    check('解绑后问大盘：仍为无标的语境');

    // ---- 9) 取消不落库：parse/preview 全程未触发写接口，上面已有断言；此处确认记录总数 ----
    const total = await db.select().from(intradayTRecords)
      .where(and(eq(intradayTRecords.userId, userId), eq(intradayTRecords.stockCode, '600745')));
    assert.equal(total.length, 1, '全程只应有 confirm 那一条记录');
    check('取消确认不落库（记录总数仍为 1）');
  } finally {
    // ---- 清理测试数据 ----
    await db.delete(intradayTRecords).where(eq(intradayTRecords.userId, userId));
    await db.delete(intradayTFills).where(eq(intradayTFills.userId, userId));
    await db.delete(stockPool).where(eq(stockPool.userId, userId));
    await db.delete(chatMessages).where(eq(chatMessages.userId, userId));
    await db.delete(chatConversations).where(eq(chatConversations.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    stockCandidatesService.invalidate(userId);
  }

  console.log(`\n全部 ${passed} 项断言通过`);
  // MySQL 连接池会让事件循环挂住，显式退出
  process.exit(0);
}

main().catch((err) => {
  console.error('✘ 测试失败:', err?.message || err);
  process.exit(1);
});
