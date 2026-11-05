import 'dotenv/config';
import { initDatabase } from '../src/config/database.js';
import { RULE_HANDLERS } from '../src/modules/ai-workflow/handlers/rule.handlers.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';

/**
 * C-D resume 真中断子进程：
 * 由 cd-runtime-smoke 拉起，跑「setvar → slow(30s)」流程，父进程在 slow 节点执行期间 kill 本进程，
 * 用真实进程中断制造 RUNNING 遗留，再由父进程走 interruptStaleRuns + resume。
 */
const workflowKey = String(process.env.CD_WF_KEY ?? '').trim();
if (!workflowKey) {
  console.error('缺少 CD_WF_KEY');
  process.exit(2);
}

RULE_HANDLERS.cd_setvar = async () => ({ output: { token: 'v-abc123' } });
RULE_HANDLERS.cd_slow = async () => {
  await new Promise((resolve) => setTimeout(resolve, 30000));
  return { output: { slowDone: true } };
};

await initDatabase();
const outcome = await runWorkflow({ workflowKey, userId: 1, input: { seed: 'kill-child' } });
console.log(`child finished runId=${outcome.runId} status=${outcome.status}`);
process.exit(0);
