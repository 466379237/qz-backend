import { logger } from '../../../utils/logger.js';

/** 待添加自选的股票项 */
export interface SelfSelectStock {
  code: string;
  name?: string;
}

/** 单只股票添加结果 */
export interface SelfSelectResultItem {
  code: string;
  name: string;
  success: boolean;
  message: string;
}

/** 批量添加聚合结果 */
export interface SelfSelectAddResult {
  total: number;
  successCount: number;
  failCount: number;
  results: SelfSelectResultItem[];
}

/**
 * 东方财富自选管理服务
 * 复用 mx-zixuan skill 底层的妙想自选管理接口，将「添加自选股」能力封装为后端公共接口，
 * 直接 fetch 妙想 API（与 stockLookup.service.ts 的 mxQuery 模式一致），不依赖 python 进程。
 * 接口约定见 .trae/skills/mx-zixuan/mx_zixuan.py：
 * - 管理接口：POST https://mkapi2.dfcfs.com/finskillshub/api/claw/self-select/manage
 * - Header：apikey: {MX_APIKEY}，Body：{ "query": "自然语言指令" }
 * - 成功判定：status === 0 || code === 0
 */
export class MxSelfSelectService {
  /** 妙想自选管理接口地址（添加/删除） */
  private readonly MANAGE_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/self-select/manage';

  /** 读取妙想 API Key（.env 已配置，与 stockLookup 一致） */
  private getApiKey(): string {
    const apiKey = String(process.env.MX_APIKEY || '').trim();
    if (!apiKey) throw new Error('MX_APIKEY 未配置');
    return apiKey;
  }

  /**
   * 批量添加股票到东方财富自选
   * 逐只调用妙想管理接口（单只失败不中断批量），聚合返回每只结果。
   * 添加指令按 skill 文档建议优先使用 6 位代码（成功率更高），股票名称仅作辅助拼接。
   * @param stocks 待添加股票列表（code 必填）
   */
  async addStocks(stocks: SelfSelectStock[]): Promise<SelfSelectAddResult> {
    const apiKey = this.getApiKey();
    const results: SelfSelectResultItem[] = [];
    let successCount = 0;

    for (const stock of stocks) {
      const code = String(stock.code || '').trim();
      const name = String(stock.name || '').trim();
      const query = `把${code}${name ? ' ' + name : ''}添加到我的自选股列表`;

      try {
        const startedAt = Date.now();
        const resp = await fetch(this.MANAGE_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', apikey: apiKey },
          body: JSON.stringify({ query }),
          signal: AbortSignal.timeout(30000),
        });
        // 日志规范：仅记录方法/路径/状态码/耗时，不记录请求参数/请求体/响应体
        logger.info(`妙想自选添加调用: method=POST path=${this.MANAGE_URL} httpStatus=${resp.status} cost=${Date.now() - startedAt}ms`);

        if (!resp.ok) {
          throw new Error(`妙想接口 HTTP ${resp.status}`);
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result: any = await resp.json();
        const success = result?.status === 0 || result?.code === 0;
        if (success) {
          successCount += 1;
          results.push({ code, name, success: true, message: '添加成功' });
        } else {
          results.push({ code, name, success: false, message: result?.message || '接口返回失败' });
        }
      } catch (error: any) {
        logger.error(`妙想自选添加失败 code=${code}:`, error?.message || error);
        results.push({ code, name, success: false, message: error?.message || '网络异常' });
      }
    }

    return {
      total: results.length,
      successCount,
      failCount: results.length - successCount,
      results,
    };
  }
}

export const mxSelfSelectService = new MxSelfSelectService();
