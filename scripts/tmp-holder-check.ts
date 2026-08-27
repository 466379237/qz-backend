import { stockHolderService } from '../src/services/stockHolder.service.js';

// 临时验证脚本：验证股东户数 service 拉取与归一化（验证后删除）
(async () => {
  for (const code of ['600012', '300059']) {
    const r = await stockHolderService.getHolderInfo(code);
    console.log(code, '=>', JSON.stringify(r));
  }
})();