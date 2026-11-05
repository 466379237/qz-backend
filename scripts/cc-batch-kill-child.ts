import 'dotenv/config';
import { initDatabase } from '../src/config/database.js';
import { RULE_HANDLERS } from '../src/modules/ai-workflow/handlers/rule.handlers.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';

/**
 * C-C5 按项续跑子进程：
 * 由 cc-batch-smoke 拉起，跑 10 项批量容器，其中 index >= 2 的出口节点 sleep 30s（低于 60s 节点超时）；
 * 父进程在 index 0/1 出口 SUCCESS 后 SIGKILL 本进程，制造「容器父步骤 RUNNING + 部分迭代已完成」的现场，
 * 再由父进程 interruptStaleRuns + resume，验证只重跑未完成项。
 */
const workflowKey = String(process.env.CC_WF_KEY ?? '').trim();
if (!workflowKey) {
  console.error('缺少 CC_WF_KEY');
  process.exit(2);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

RULE_HANDLERS.cc_read = async (_node: any, ctx: any) => ({
  output: { item: ctx.iteration?.item, index: Number(ctx.iteration?.index) },
});

RULE_HANDLERS.cc_exit = async (_node: any, ctx: any) => {
  const index = Number(ctx.iteration?.index);
  // 让 0/1 先完成、2..9 卡住，父进程据此判定「已完成项」
  if (index >= 2) await sleep(30000);
  return { output: { index, key: ctx.iteration?.item?.key ?? null, n: ctx.iteration?.item?.n ?? null } };
};

RULE_HANDLERS.cc_after = async () => ({ output: { afterDone: true } });

await initDatabase();
// 必须与父进程建 run 时的入参完全一致：resume 从库里恢复 input，已完成项与重跑项要对得上
const total = Math.max(1, Number(process.env.CC_ITEMS ?? 10) || 10);
const stocks = Array.from({ length: total }, (_, index) => ({ key: `S${index}`, n: index }));
const outcome = await runWorkflow({ workflowKey, userId: 1, input: { stocks } });
console.log(`child finished runId=${outcome.runId} status=${outcome.status}`);
process.exit(0);
