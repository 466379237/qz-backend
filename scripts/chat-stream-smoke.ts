/**
 * 聊天流式可靠性回归脚本。
 *
 * 覆盖：请求幂等与重试、finalize 不重复计数、部分正文保留、取消状态、
 *       工作流 CANCELLED、历史 SQL 过滤、遗留 streaming 清理。
 *
 * 运行：npm run test:chat
 * 前置：测试库已执行 migrations/210AddChatRequestIdempotency.sql；本脚本不会执行迁移。
 */
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import {
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  aiWorkflowVersions,
  aiWorkflows,
  chatConversations,
  chatMessages,
  sysConfigs,
  users,
} from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { chatService } from '../src/modules/data-analysis/providers/chat.provider.js';
import { chatOrchestratorService } from '../src/services/chatOrchestrator.service.js';
import { RULE_HANDLERS } from '../src/modules/ai-workflow/handlers/rule.handlers.js';
import { getRunController } from '../src/modules/ai-workflow/runRegistry.js';
import type { WorkflowDefinition } from '../src/modules/ai-workflow/types.js';

let passed = 0;

function check(label: string): void {
  passed += 1;
  console.log(`PASS ${label}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function expectReject(fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  let error: any;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, '预期请求失败');
  assert.match(String(error?.message ?? error), pattern);
}

interface CreatedWorkflow {
  workflowId: number;
  versionId: number;
  workflowKey: string;
}

async function createWorkflow(tag: string, definition: WorkflowDefinition): Promise<CreatedWorkflow> {
  const db = getDb();
  const workflowKey = `__smoke__/chat_${tag}_${Date.now()}`.slice(0, 64);
  const definitionHash = createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  const [workflowInsert]: any = await db.insert(aiWorkflows).values({
    uuid: generateUuid(),
    workflowKey,
    workflowName: `SMOKE chat ${tag}`,
    description: 'chat-stream-smoke',
    bizScene: 'SMOKE',
    status: 'PUBLISHED',
    enabled: true,
    createdBy: 1,
  } as any).$returningId();
  const workflowId = Number(workflowInsert.id);
  const [versionInsert]: any = await db.insert(aiWorkflowVersions).values({
    uuid: generateUuid(),
    workflowId,
    versionNo: 1,
    definition: definition as any,
    definitionHash,
    status: 'PUBLISHED',
    publishedAt: new Date(),
    publishedBy: 1,
    remark: 'chat-stream-smoke',
  } as any).$returningId();
  const versionId = Number(versionInsert.id);
  await db.update(aiWorkflows)
    .set({ currentVersionId: versionId, status: 'PUBLISHED', enabled: true } as any)
    .where(eq(aiWorkflows.id, workflowId));
  return { workflowId, versionId, workflowKey };
}

async function main(): Promise<void> {
  await initDatabase();
  const db = getDb();
  const username = `qa_chat_stream_${Date.now()}`;
  const [insertedUser]: any = await db.insert(users).values({
    uuid: generateUuid(),
    username,
    passwordHash: 'qa-only-placeholder',
    displayName: 'QA聊天流式回归',
    role: 'ADMIN',
  }).$returningId();
  const userId = Number(insertedUser.id);
  assert.ok(userId > 0);

  const agent = { id: 1, modeName: 'QA聊天', temperature: 0.3, maxTokens: 128 };
  const model = {
    id: 1,
    modelName: 'QA模型',
    model: 'qa-model',
    apiUrl: 'http://127.0.0.1:9/v1/chat/completions',
    apiKey: 'qa-only',
    priceInput: null,
    priceOutput: null,
  };
  const createdWorkflows: CreatedWorkflow[] = [];
  const ruleKey = '__smoke_chat_stream_cancel';
  let insertedConfigId: number | null = null;
  let originalConfig: any = null;

  try {
    // ---------- 1. 幂等重放与 finalize 幂等 ----------
    const conv = await chatService.createConversation(userId, { title: 'QA幂等' });
    const requestId = generateUuid();
    const turn = await chatService.beginTurn({
      userId,
      conversationUuid: conv.uuid,
      question: '幂等测试问题',
      agent,
      model,
      clientRequestId: requestId,
    });
    assert.equal(turn.assistant.uuid.length > 0, true);
    await expectReject(() => chatService.beginTurn({
      userId,
      conversationUuid: conv.uuid,
      question: '幂等测试问题',
      agent,
      model,
      clientRequestId: requestId,
    }), /正在处理中/);

    await chatService.finalize(turn.assistant.uuid, Number(conv.id), {
      content: '完整回答',
      status: 'success',
      durationMs: 12,
      usage: { promptTokens: 3, completionTokens: 4 },
      model,
    });
    await chatService.finalize(turn.assistant.uuid, Number(conv.id), {
      content: '不应覆盖',
      status: 'error',
      durationMs: 99,
      model,
    });

    const [afterFinalize] = await db.select().from(chatMessages).where(eq(chatMessages.uuid, turn.assistant.uuid));
    const [afterCount] = await db.select().from(chatConversations).where(eq(chatConversations.id, conv.id));
    assert.equal(afterFinalize.content, '完整回答');
    assert.equal(afterFinalize.status, 'success');
    assert.equal(Number(afterCount.messageCount), 2);

    const replay = await chatService.beginTurn({
      userId,
      conversationUuid: conv.uuid,
      question: '幂等测试问题',
      agent,
      model,
      clientRequestId: requestId,
    });
    const userRows = await db.select().from(chatMessages).where(and(
      eq(chatMessages.userId, userId),
      eq(chatMessages.clientRequestId, requestId),
      eq(chatMessages.role, 'user'),
    ));
    assert.equal(userRows.length, 1);
    assert.equal(replay.replay?.result.messageUuid, turn.assistant.uuid);
    assert.equal(replay.replay?.result.content, '完整回答');
    check('相同 clientRequestId 复用用户消息并回放结果，streaming 重复请求被拒绝');

    // ---------- 2. 部分正文保留 + error/aborted 复位重试 ----------
    const retryRequestId = generateUuid();
    const retryTurn = await chatService.beginTurn({
      userId,
      conversationUuid: conv.uuid,
      question: '部分内容测试',
      agent,
      model,
      clientRequestId: retryRequestId,
    });
    await chatService.finalize(retryTurn.assistant.uuid, Number(conv.id), {
      content: '已经生成的部分回答',
      status: 'aborted',
      durationMs: 20,
      errorMessage: '已停止生成',
      model,
    });
    const [partial] = await db.select().from(chatMessages).where(eq(chatMessages.uuid, retryTurn.assistant.uuid));
    assert.equal(partial.content, '已经生成的部分回答');
    assert.equal(partial.status, 'aborted');

    const retried = await chatService.beginTurn({
      userId,
      conversationUuid: conv.uuid,
      question: '部分内容测试',
      agent,
      model,
      clientRequestId: retryRequestId,
    });
    const [reset] = await db.select().from(chatMessages).where(eq(chatMessages.uuid, retryTurn.assistant.uuid));
    assert.equal(retried.assistant.uuid, retryTurn.assistant.uuid);
    assert.equal(reset.status, 'streaming');
    assert.equal(reset.content, '');
    await chatService.finalize(retried.assistant.uuid, Number(conv.id), {
      content: '重试完成',
      status: 'success',
      durationMs: 10,
      model,
    });
    const [retryCount] = await db.select().from(chatConversations).where(eq(chatConversations.id, conv.id));
    const retryUsers = await db.select().from(chatMessages).where(and(
      eq(chatMessages.userId, userId),
      eq(chatMessages.clientRequestId, retryRequestId),
      eq(chatMessages.role, 'user'),
    ));
    assert.equal(retryUsers.length, 1);
    assert.equal(Number(retryCount.messageCount), 4);
    check('取消保留部分正文，aborted 请求复位重试不重复新增用户消息或计数');

    // ---------- 3. 历史在 SQL 层过滤后再限制条数 ----------
    const historyConv = await chatService.createConversation(userId, { title: 'QA历史' });
    const historyRows = [
      { role: 'user', content: '有效用户', status: 'success' },
      { role: 'assistant', content: '有效助手', status: 'success' },
      { role: 'assistant', content: '部分有效', status: 'aborted' },
      { role: 'user', content: '中止用户', status: 'aborted' },
      { role: 'assistant', content: '错误消息', status: 'error' },
      { role: 'assistant', content: '等待确认', status: 'waiting_approval' },
      { role: 'assistant', content: '已取消', status: 'cancelled' },
      { role: 'assistant', content: '流式中', status: 'streaming' },
      { role: 'assistant', content: '', status: 'aborted' },
    ].map((row) => ({
      uuid: generateUuid(),
      conversationId: Number(historyConv.id),
      userId,
      ...row,
    }));
    for (let index = 0; index < 25; index += 1) {
      historyRows.push({
        uuid: generateUuid(),
        conversationId: Number(historyConv.id),
        userId,
        role: 'assistant',
        content: `无效历史${index}`,
        status: index % 2 ? 'error' : 'waiting_approval',
      });
    }
    await db.insert(chatMessages).values(historyRows as any);
    const history = await chatService.loadHistory(Number(historyConv.id));
    assert.deepEqual(history, [
      { role: 'user', content: '有效用户' },
      { role: 'assistant', content: '有效助手' },
      { role: 'assistant', content: '部分有效' },
    ]);
    check('历史仅纳入 success 用户/助手和非空 aborted 助手，且 SQL 过滤先于 limit');

    // ---------- 4. 遗留 streaming 清理 ----------
    const oldStreamingUuid = generateUuid();
    const recentStreamingUuid = generateUuid();
    await db.insert(chatMessages).values([
      {
        uuid: oldStreamingUuid,
        conversationId: Number(historyConv.id),
        userId,
        role: 'assistant',
        content: '遗留半截回答',
        status: 'streaming',
        createdAt: new Date(Date.now() - 31 * 60 * 1000),
      },
      {
        uuid: recentStreamingUuid,
        conversationId: Number(historyConv.id),
        userId,
        role: 'assistant',
        content: '正常长任务',
        status: 'streaming',
        createdAt: new Date(),
      },
    ]);
    const cleaned = await chatService.cleanupStaleStreamingMessages(userId, historyConv.uuid);
    const [oldRow] = await db.select().from(chatMessages).where(eq(chatMessages.uuid, oldStreamingUuid));
    const [recentRow] = await db.select().from(chatMessages).where(eq(chatMessages.uuid, recentStreamingUuid));
    assert.ok(cleaned >= 1);
    assert.equal(oldRow.status, 'aborted');
    assert.equal(oldRow.errorMessage, '服务中断，生成已停止');
    assert.equal(recentRow.status, 'streaming');
    check('超过 30 分钟的遗留 streaming 被收尾，近期流式消息不受影响');

    // ---------- 5. 经典链路异常保留已生成正文 ----------
    const [masterConfig] = await db.select().from(sysConfigs).where(eq(sysConfigs.configKey, 'chat_master_workflow_key'));
    originalConfig = masterConfig ?? null;
    if (masterConfig) {
      await db.update(sysConfigs).set({ configValue: '', enabled: true, deletedAt: null }).where(eq(sysConfigs.id, masterConfig.id));
    } else {
      const [createdConfig]: any = await db.insert(sysConfigs).values({
        uuid: generateUuid(),
        configKey: 'chat_master_workflow_key',
        configValue: '',
        configName: 'QA聊天总工作流开关',
        configGroup: 'ai',
        enabled: true,
      }).$returningId();
      insertedConfigId = Number(createdConfig.id);
    }

    const originalRoute = (chatOrchestratorService as any).route;
    const originalStreamAnswer = (chatOrchestratorService as any).streamAnswer;
    try {
      (chatOrchestratorService as any).route = async () => ({ type: 'chat', targetKey: null, args: {}, calls: [], reason: 'QA', confidence: 1 });
      (chatOrchestratorService as any).streamAnswer = async (params: any) => {
        params.onDelta('流式中途失败前的内容');
        params.onContent?.('流式中途失败前的内容');
        throw new Error('QA模拟流式异常');
      };
      const partialConv = await chatService.createConversation(userId, { title: 'QA部分正文' });
      await expectReject(() => chatOrchestratorService.askStream({
        chat: chatService,
        userId,
        conversationUuid: partialConv.uuid,
        question: '经典链路部分内容测试',
        handlers: { clientRequestId: generateUuid() },
      }), /QA模拟流式异常/);
      const [partialRow] = await db.select().from(chatMessages).where(and(
        eq(chatMessages.conversationId, partialConv.id),
        eq(chatMessages.role, 'assistant'),
      ));
      assert.equal(partialRow.status, 'error');
      assert.equal(partialRow.content, '流式中途失败前的内容');
    } finally {
      (chatOrchestratorService as any).route = originalRoute;
      (chatOrchestratorService as any).streamAnswer = originalStreamAnswer;
    }
    check('经典编排链路中途异常时保留已生成正文并落 error');

    // ---------- 6. 取消：消息 aborted + 工作流 run CANCELLED ----------
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    RULE_HANDLERS[ruleKey] = async (_node, ctx) => {
      markStarted();
      await new Promise<never>((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('QA取消'), { name: 'AbortError' }));
        if (ctx.signal.aborted) abort();
        else ctx.signal.addEventListener('abort', abort, { once: true });
      });
      return { output: {} };
    };
    const workflow = await createWorkflow('cancel', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'slow', nodeType: 'rule', handlerKey: ruleKey, seq: 2 },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'slow' }, { from: 'slow', to: 'end' }],
    });
    createdWorkflows.push(workflow);
    const cancelConv = await chatService.createConversation(userId, { title: 'QA取消' });
    const cancelTurn = await chatService.beginTurn({
      userId,
      conversationUuid: cancelConv.uuid,
      question: '取消测试',
      agent,
      model,
      clientRequestId: generateUuid(),
    });
    const ac = new AbortController();
    const cancelResultPromise = (chatOrchestratorService as any).askViaMasterWorkflow({
      chat: chatService,
      userId,
      conv: cancelTurn.conv,
      assistant: cancelTurn.assistant,
      agent,
      model,
      skills: [],
      history: [],
      question: '取消测试',
      handlers: { signal: ac.signal, requestId: 'qa-chat-cancel', clientRequestId: 'qa-chat-cancel' },
      started: Date.now(),
      masterWorkflowKey: workflow.workflowKey,
    });
    await Promise.race([
      started,
      sleep(5000).then(() => { throw new Error('等待工作流启动超时'); }),
    ]);
    ac.abort();
    const cancelResult = await cancelResultPromise;
    const [cancelMessage] = await db.select().from(chatMessages).where(eq(chatMessages.uuid, cancelTurn.assistant.uuid));
    const runs = await db.select().from(aiWorkflowRuns)
      .where(eq(aiWorkflowRuns.workflowId, workflow.workflowId))
      .orderBy(asc(aiWorkflowRuns.id));
    const runId = Number(runs[runs.length - 1]?.id);
    assert.equal(cancelResult.status, 'aborted');
    assert.equal(cancelMessage.status, 'aborted');
    assert.equal(runs[runs.length - 1]?.status, 'CANCELLED');
    assert.equal(getRunController(runId), undefined);
    check('取消后消息为 aborted、工作流 run 为 CANCELLED，并清理运行注册表');

    console.log(`\n全部通过：${passed} 项`);
  } finally {
    delete RULE_HANDLERS[ruleKey];
    if (originalConfig) {
      await db.update(sysConfigs).set({
        configValue: originalConfig.configValue,
        enabled: originalConfig.enabled,
        deletedAt: originalConfig.deletedAt,
      }).where(eq(sysConfigs.id, originalConfig.id));
    } else if (insertedConfigId) {
      await db.delete(sysConfigs).where(eq(sysConfigs.id, insertedConfigId));
    }
    for (const workflow of createdWorkflows) {
      const runs = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, workflow.workflowId));
      const runIds = runs.map((row) => Number(row.id));
      if (runIds.length) {
        await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, runIds));
        await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, runIds));
      }
      await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.id, workflow.versionId));
      await db.delete(aiWorkflows).where(eq(aiWorkflows.id, workflow.workflowId));
    }
    await db.delete(chatMessages).where(eq(chatMessages.userId, userId));
    await db.delete(chatConversations).where(eq(chatConversations.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await db.$client.end();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n测试失败：', error?.message || error);
    process.exit(1);
  });
