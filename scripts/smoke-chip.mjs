/** 临时冒烟：验证筹码快照自动保存 + 历史读取（含股东户数），跑完即删 */
import { initDatabase } from '../src/config/database.js';
await initDatabase();
const { chipDistributionService } = await import('../src/services/chipDistribution.service.js');

const code = '000063';
const overview = await chipDistributionService.getChipOverview(code);
if (!overview) {
  console.log('概览为空（数据源缺失）');
  process.exit(0);
}
console.log(`概览: code=${overview.code} stage=${overview.stage?.label || '-'} avgCost=${overview.distribution.avgCost} peak=${overview.distribution.peakPrice}`);
// 自动保存为异步，稍作等待
await new Promise((r) => setTimeout(r, 1500));
const hist = await chipDistributionService.getChipHistory(code, 5);
console.log(`历史条数: ${hist.length}`);
for (const s of hist) {
  console.log(`  ${s.snapshotDate} avg=${s.avgCost} peak=${s.peakPrice} stage=${s.stage?.label || '-'} holder=${s.holderNum} holderDate=${s.holderDataDate} holderRatio=${s.holderNumRatio}`);
}
process.exit(0);