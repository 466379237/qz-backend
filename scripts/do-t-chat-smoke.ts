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
  // 故意用收盘后时刻：验证时段硬门禁已移除，首腿时间只保留日期
  const openTime = `${tradeDay} 16:40:00`;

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
    assert.ok(data.draft.openTime?.endsWith('00:00:00'), `聊天默认首腿日期应为零点，实际 ${data.draft.openTime}`);
    assert.equal(data.missing, null, `完整指令不应有缺失项，实际 ${JSON.stringify(data.missing)}`);
    assert.equal(data.candidates.length, 0);
    check('原文解析：闻泰→600745、反T、300股、12.26元、日期零点');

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

    // ---- 10) 一句话多笔：解析 / 批量预览 / 整批事务落库 / 幂等 ----
    await db.insert(stockPool).values({
      uuid: generateUuid(), userId, stockCode: '000063', stockName: '中兴通讯', securityType: 'STOCK',
      quantity: 3800, costPrice: '28.000', latestPrice: '28.200',
    });
    stockCandidatesService.invalidate(userId);

    const batchText = '帮我记录 中兴通讯 做了3笔做T 价格*股数 分别是 28.55*700、28.21*1300 、27.97*800 都是卖了 记录3笔';
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: batchText });
    data = expectOk(res, '批量 parse');
    assert.equal(data.matched, true);
    assert.equal(data.declaredCount, 3, `声明笔数应为 3，实际 ${data.declaredCount}`);
    assert.equal(data.records.length, 3, `应解析出 3 笔，实际 ${data.records.length}`);
    assert.equal(data.draft.stockCode, '000063');
    assert.equal(data.draft.stockName, '中兴通讯');
    assert.equal(data.draft.direction, 'SELL_FIRST');
    assert.deepEqual(
      data.records.map((r: any) => [r.openPrice, r.openQty]),
      [[28.55, 700], [28.21, 1300], [27.97, 800]],
      `价格/数量应与原文一致，实际 ${JSON.stringify(data.records.map((r: any) => [r.openPrice, r.openQty]))}`,
    );
    assert.equal(data.missing, null);
    check('批量解析：原文 → 3 笔（28.55*700 / 28.21*1300 / 27.97*800）');

    // 全角数字 + 全角乘号/顿号
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', {
      text: '中兴通讯 做T 卖了 ２８．５５＊７００、２８．２１＊１３００',
    });
    data = expectOk(res, '全角 parse');
    assert.deepEqual(data.records.map((r: any) => [r.openPrice, r.openQty]), [[28.55, 700], [28.21, 1300]]);
    check('写法兼容：全角数字/乘号/顿号');

    // 倒序写法「700股@28.55」
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '中兴通讯 做T 卖了 700股@28.55、1300股@28.21' });
    data = expectOk(res, '股数@价格 parse');
    assert.deepEqual(data.records.map((r: any) => [r.openPrice, r.openQty]), [[28.55, 700], [28.21, 1300]]);
    check('写法兼容：700股@28.55');

    // 只说 3 笔、没给价格数量 → 反问（不猜）
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: '中兴通讯 做了3笔做T 都是卖了' });
    data = expectOk(res, '缺价量 parse');
    assert.equal(data.missing?.field, 'price');
    assert.ok(data.missing.question.includes('3 笔'), `反问应提到 3 笔，实际「${data.missing.question}」`);
    assert.ok(data.missing.question.includes('0 笔'), `反问应说明只解析到 0 笔，实际「${data.missing.question}」`);
    check('笔数不符：先说 3 笔但没给价格数量 → 反问');

    // 批量预览（逐笔同一算价内核，不落库）
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: batchText });
    data = expectOk(res, '批量 parse 复取');
    const batchDrafts = data.records.map((r: any) => ({ ...r, openTime }));
    res = await api(token, 'POST', '/api/v1/do-t/chat/preview', { records: batchDrafts });
    const batchPreview = expectOk(res, '批量 preview');
    assert.equal(batchPreview.feasible, true, `批量预览应可行，实际 ${JSON.stringify(batchPreview)}`);
    assert.equal(batchPreview.items.length, 3);
    assert.equal(batchPreview.summary.totalQty, 2800, `合计股数应为 2800，实际 ${batchPreview.summary.totalQty}`);
    assert.equal(batchPreview.summary.totalAmount, 79034, `合计金额应为 79034，实际 ${batchPreview.summary.totalAmount}`);
    const expectAmounts = [19985, 36673, 22376];
    batchPreview.items.forEach((item: any, index: number) => {
      assert.equal(item.openAmount, expectAmounts[index], `第 ${index + 1} 笔金额应为 ${expectAmounts[index]}，实际 ${item.openAmount}`);
      assert.equal(Number(item.breakevenClosePrice.toFixed(2)), item.breakevenClosePrice, '不亏价应落在 0.01 tick 上');
      assert.equal(Number(item.targetClosePrice.toFixed(2)), item.targetClosePrice, '目标价应落在 0.01 tick 上');
    });
    check(`批量预览：合计 ${batchPreview.summary.totalQty} 股 / ¥${batchPreview.summary.totalAmount} / 费用 ¥${batchPreview.summary.totalFee}`);

    // 前端日期控件只传 YYYY-MM-DD：后端应接受并归一到当天 00:00:00
    res = await api(token, 'POST', '/api/v1/do-t/chat/preview', {
      records: batchDrafts.map((r: any) => ({ ...r, openTime: tradeDay })),
    });
    const dateOnlyPreview = expectOk(res, '批量 preview 仅日期');
    assert.equal(dateOnlyPreview.feasible, true, '只传日期且非盘中时刻也应可行');
    assert.equal(dateOnlyPreview.items[0].openTime, `${tradeDay} 00:00:00`, '仅日期入参应归一为零点');
    check('日期-only 入参：非盘中可预览，openTime 归一为 00:00:00');

    // 整批落库（同一事务）
    res = await api(token, 'POST', '/api/v1/do-t/records/batch', { records: batchDrafts, source: 'CHAT' });
    const batchCreated = expectOk(res, '批量 confirm');
    assert.equal(batchCreated.created, 3, `应新建 3 笔，实际 ${batchCreated.created}`);
    assert.equal(batchCreated.items[0].detail.record.openTime, `${tradeDay} 00:00:00`, '落库首腿时间应为当天零点');
    assert.equal(batchCreated.total, 3);
    assert.equal(batchCreated.duplicated, false);
    batchCreated.items.forEach((item: any, index: number) => {
      const previewItem = batchPreview.items[index];
      assert.equal(item.detail.record.stockCode, '000063');
      assert.equal(Number(item.detail.record.breakevenClosePrice), previewItem.breakevenClosePrice, '落库不亏价应与预览逐位一致');
      assert.equal(Number(item.detail.record.targetClosePrice), previewItem.targetClosePrice, '落库目标价应与预览逐位一致');
    });
    const batchRows = await db.select().from(intradayTRecords)
      .where(and(eq(intradayTRecords.userId, userId), eq(intradayTRecords.stockCode, '000063')));
    assert.equal(batchRows.length, 3, `库里应有 3 条，实际 ${batchRows.length}`);
    assert.ok(batchRows.every((row) => row.sourceChannel === 'CHAT'), '批量落库来源应为 CHAT');
    check('批量落库：一次事务写入 3 笔，数值与预览逐位一致');

    // 重复确认：整批已存在 → duplicated=true，不重复落库
    res = await api(token, 'POST', '/api/v1/do-t/records/batch', { records: batchDrafts, source: 'CHAT' });
    const batchDup = expectOk(res, '批量重复 confirm');
    assert.equal(batchDup.duplicated, true, '重复确认应返回 duplicated=true');
    assert.equal(batchDup.created, 0);
    const afterDup = await db.select().from(intradayTRecords)
      .where(and(eq(intradayTRecords.userId, userId), eq(intradayTRecords.stockCode, '000063')));
    assert.equal(afterDup.length, 3, `重复确认不应新增，实际 ${afterDup.length}`);
    check('批量幂等：重复确认 only once（仍 3 条）');

    // 非法数量（350 股）→ 指出第几笔，且整批不落库
    const invalidRecords = batchDrafts.map((r: any, index: number) => (index === 2 ? { ...r, openQty: 350 } : r));
    res = await api(token, 'POST', '/api/v1/do-t/chat/preview', { records: invalidRecords });
    const invalidPreview = expectOk(res, '非法数量 preview');
    assert.equal(invalidPreview.feasible, false);
    assert.equal(invalidPreview.items[2].feasible, false);
    assert.ok(invalidPreview.items[2].reason.includes('100 的整数倍'), `原因应提示 100 股整数倍，实际「${invalidPreview.items[2].reason}」`);
    res = await api(token, 'POST', '/api/v1/do-t/records/batch', { records: invalidRecords, source: 'CHAT' });
    assert.equal(res.json?.code, 1001);
    assert.ok(String(res.json?.message).includes('第 3 笔'), `错误应指出第 3 笔，实际「${res.json?.message}」`);
    const afterInvalid = await db.select().from(intradayTRecords)
      .where(and(eq(intradayTRecords.userId, userId), eq(intradayTRecords.stockCode, '000063')));
    assert.equal(afterInvalid.length, 3, '非法批次不应写入任何记录');
    check(`非法数量：${invalidPreview.items[2].reason} → 「${res.json?.message}」，整批未写入`);

    // 超出底仓（单行 5000 股 > 3800）→ 整批回滚
    const overRecords = [
      ...batchDrafts,
      { ...batchDrafts[0], openPrice: 27.5, openQty: 5000 },
    ];
    res = await api(token, 'POST', '/api/v1/do-t/records/batch', { records: overRecords, source: 'CHAT' });
    assert.notEqual(res.json?.code, 0, '超出底仓应被拒绝');
    assert.ok(String(res.json?.message).includes('第 4 笔'), `错误应指出第 4 笔，实际「${res.json?.message}」`);
    const afterOver = await db.select().from(intradayTRecords)
      .where(and(eq(intradayTRecords.userId, userId), eq(intradayTRecords.stockCode, '000063')));
    assert.equal(afterOver.length, 3, '超出底仓的批次必须整批回滚');
    check(`超出底仓：${res.json?.message}（整批回滚，仍 3 条）`);

    // 超过 10 笔 → 明确提示（不静默截断）
    const elevenPairs = Array.from({ length: 11 }, (_, i) => `${(28.55 - i * 0.1).toFixed(2)}*100`).join('、');
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: `中兴通讯 做T 卖了 ${elevenPairs} 共11笔` });
    data = expectOk(res, '11 笔 parse');
    assert.equal(data.records.length, 11, `应解析出 11 笔，实际 ${data.records.length}`);
    res = await api(token, 'POST', '/api/v1/do-t/chat/preview', {
      records: data.records.map((r: any) => ({ ...r, openTime })),
    });
    const overLimitPreview = expectOk(res, '11 笔 preview');
    assert.equal(overLimitPreview.feasible, false);
    assert.ok(String(overLimitPreview.reason).includes('10 笔'), `应提示上限 10 笔，实际「${overLimitPreview.reason}」`);
    res = await api(token, 'POST', '/api/v1/do-t/records/batch', {
      records: data.records.map((r: any) => ({ ...r, openTime })), source: 'CHAT',
    });
    assert.equal(res.json?.code, 1001);
    assert.ok(String(res.json?.message).includes('10 笔'), `接口应明确提示上限，实际「${res.json?.message}」`);
    check(`超过上限：${overLimitPreview.reason}`);

    // ---- 11) 方向词收尾差异：A/B 只差一个「了」，都必须解析成 3 笔（回归 bare 卖/买）----
    const batchTextSellLe = '中兴通讯 做了3笔做T  价格*股数 分别是 28.55*700、28.21*1300 、27.97*800  都是卖了';
    const batchTextSellBare = '中兴通讯 做了3笔做T  价格*股数 分别是 28.55*700、28.21*1300 、27.97*800  都是卖';
    const expectPairs = [[28.55, 700], [28.21, 1300], [27.97, 800]];
    for (const [label, text] of [
      ['A（都是卖了）', batchTextSellLe],
      ['B（都是卖）', batchTextSellBare],
    ] as const) {
      res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text });
      data = expectOk(res, `${label} parse`);
      assert.equal(data.matched, true, `${label} 应命中做T 意图`);
      assert.equal(data.draft.direction, 'SELL_FIRST', `${label} 方向应为反T，实际 ${data.draft.direction}`);
      assert.equal(data.records.length, 3, `${label} 应解析出 3 笔，实际 ${data.records.length}`);
      assert.deepEqual(
        data.records.map((r: any) => [r.openPrice, r.openQty]),
        expectPairs,
        `${label} 价格/数量应与原文一致，实际 ${JSON.stringify(data.records.map((r: any) => [r.openPrice, r.openQty]))}`,
      );
      assert.equal(data.missing, null, `${label} 不应有缺失项，实际 ${JSON.stringify(data.missing)}`);
      const totalQty = data.records.reduce((sum: number, r: any) => sum + r.openQty, 0);
      const totalAmount = data.records.reduce((sum: number, r: any) => sum + r.openPrice * r.openQty, 0);
      assert.equal(totalQty, 2800, `${label} 合计股数应为 2800，实际 ${totalQty}`);
      assert.equal(Number(totalAmount.toFixed(2)), 79034, `${label} 合计金额应为 79034，实际 ${totalAmount}`);
      check(`方向收尾差异回归：${label} → 3 笔 / 2800 股 / ¥79034`);
    }

    // 方向说法变体：裸卖/裸买、都/全是/全部、句中/句末，卖=反T、买=正T
    const directionVariants: { label: string; text: string; direction: string }[] = [
      { label: '都是卖出', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 都是卖出', direction: 'SELL_FIRST' },
      { label: '都卖了', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 都卖了', direction: 'SELL_FIRST' },
      { label: '全是卖', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 全是卖', direction: 'SELL_FIRST' },
      { label: '全部卖出', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 全部卖出', direction: 'SELL_FIRST' },
      { label: '都是卖掉', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 都是卖掉', direction: 'SELL_FIRST' },
      { label: '句末只剩卖字', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 卖', direction: 'SELL_FIRST' },
      { label: '方向词在句中', text: '中兴通讯 都是卖 做了3笔做T 28.55*700、28.21*1300、27.97*800', direction: 'SELL_FIRST' },
      { label: '都买了', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 都买了', direction: 'BUY_FIRST' },
      { label: '全是买', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 全是买', direction: 'BUY_FIRST' },
      { label: '全部买入', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 全部买入', direction: 'BUY_FIRST' },
      { label: '都是买', text: '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800 都是买', direction: 'BUY_FIRST' },
      { label: '先买后卖（不能误判反T）', text: '中兴通讯 先买后卖 做T 28.55*700、28.21*1300、27.97*800', direction: 'BUY_FIRST' },
    ];
    for (const item of directionVariants) {
      res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: item.text });
      data = expectOk(res, `方向变体 ${item.label}`);
      assert.equal(data.draft.direction, item.direction, `${item.label} 方向应为 ${item.direction}，实际 ${data.draft.direction}`);
      assert.equal(data.records.length, 3, `${item.label} 应解析出 3 笔，实际 ${data.records.length}`);
      check(`方向变体：${item.label} → ${item.direction} / 3 笔`);
    }

    // 多笔只缺方向：追问回答「卖」时要保留每一笔，不能塌缩成单笔
    const noDirectionText = '中兴通讯 做了3笔做T 28.55*700、28.21*1300、27.97*800';
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: noDirectionText });
    data = expectOk(res, '缺方向 parse');
    assert.equal(data.missing?.field, 'direction');
    assert.equal(data.records.length, 3, `缺方向时也应保留 3 笔，实际 ${data.records.length}`);
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', {
      text: '卖',
      draft: data.records[0],
      records: data.records,
    });
    const merged = expectOk(res, '缺方向追问合并');
    assert.equal(merged.draft.direction, 'SELL_FIRST');
    assert.equal(merged.records.length, 3, `追问补方向后不能塌缩，实际 ${merged.records.length} 笔`);
    assert.deepEqual(merged.records.map((r: any) => [r.openPrice, r.openQty]), expectPairs);
    assert.equal(merged.missing, null);
    check('缺方向追问：只回答「卖」仍保留 3 笔，不塌缩成单笔');

    // ---- 12) B 句落库：真写 3 条，且不被日期级幂等键当重复 ----
    await db.insert(stockPool).values({
      uuid: generateUuid(), userId, stockCode: '000002', stockName: '万科A', securityType: 'STOCK',
      quantity: 3800, costPrice: '28.000', latestPrice: '28.200',
    });
    stockCandidatesService.invalidate(userId);
    const bareSellText = '万科A 做了3笔做T 28.55*700、28.21*1300、27.97*800 都是卖';
    res = await api(token, 'POST', '/api/v1/do-t/chat/parse', { text: bareSellText });
    data = expectOk(res, 'B 句落库前 parse');
    assert.equal(data.records.length, 3);
    const bareDrafts = data.records.map((r: any) => ({ ...r, openTime }));
    res = await api(token, 'POST', '/api/v1/do-t/records/batch', { records: bareDrafts, source: 'CHAT' });
    const bareCreated = expectOk(res, 'B 句批量落库');
    assert.equal(bareCreated.created, 3, `裸「卖」应真写 3 条，实际 ${bareCreated.created}`);
    assert.equal(bareCreated.duplicated, false, '三笔价格数量各异，不应被幂等键当成重复');
    assert.equal(bareCreated.total, 3);
    res = await api(token, 'GET', '/api/v1/do-t/records?page=1&pageSize=50&stockCode=000002');
    const bareList = expectOk(res, 'B 句落库后列表');
    assert.equal(bareList.total, 3, `列表 total 应为 3，实际 ${bareList.total}`);
    check('裸「卖」句落库：created=3、duplicated=false、GET /records total=3');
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
