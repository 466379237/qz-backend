import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../../../utils/logger.js';
// 东财主机降级链统一来源（sources 注册表）
import { eastmoneyBareHosts } from '../sources.js';

/**
 * 大盘广度关键公共接口（东财 push2 盘中实时数据，无需 MX_APIKEY）
 * 核心功能用途①：为「今日盯盘 AI 分析（定时大盘动向）」提供实时大盘广度数据。
 * - ulist：上证/深证/创业板 点位、涨跌幅、成交额 + 两市涨跌家数
 * - 涨停池/跌停池：当日涨停/跌停数量（以接口返回的 tc 总数为权威校验）
 * 数据优先级：妙想（mx-*，权威；广度仅收盘口径）优先 → 免费开放接口兜底；
 * 降级原则：不用旧快照充当兜底，一律改请求其他接口取新鲜数据（详见 refresh 内新鲜多源链）。
 * 供盯盘 AI、热点快照、前端展示及未来任何模块统一复用；
 * 其他模块使用方式：
 *   import { marketBreadthService } from '../modules/data-fetch/providers/marketBreadth.provider.js'
 *   - 需要最新数据：await marketBreadthService.refresh() 或 getOrRefresh()
 *   - 仅读已落盘快照：marketBreadthService.read()
 * HTTP 公共端点：GET/POST /api/v1/investment/market/breadth[/refresh]
 */

/** 大盘广度拉取校验失败时的最大尝试次数（含首次共 10 次机会） */
const BREADTH_MAX_ATTEMPTS = 10;
/** 重试间隔（毫秒），避免高频请求被东财限流 */
const BREADTH_RETRY_DELAY_MS = 800;
/** 两市涨跌家数合计合理下限（沪+深约 5100+ 家，留停牌/退市缓冲），低于此值视为数据不全 */
const BREADTH_MIN_UP_DOWN_TOTAL = 4500;
/** 指数+涨跌家数候选主机（主源优先）。push2 常被 WAF 拦截，push2delay 为延迟镜像、本机实测可达，
 *  二者同为 ulist 接口，但属于「其他主机请求」，避免单点 WAF 即断供涨跌家数。
 *  主机清单由 data-fetch sources 注册表统一提供（东财 push2 → push2delay 降级链） */
const BREADTH_QUOTE_HOSTS = eastmoneyBareHosts();
/** clist 全市场 A 股筛选条件（沪深主板+创业板+科创板），用于「不同接口」聚合涨跌家数 */
const BREADTH_CLIST_FS = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23';
/** clist 每页条数 */
const BREADTH_CLIST_PZ = 500;

/** 大盘指数实时行情（东财 push2 盘中数据） */
export interface MarketIndexQuote {
  name: string;
  /** 最新点位 */
  point: number | null;
  /** 涨跌幅 % */
  changePct: number | null;
  /** 成交额（元），取不到为 null */
  amount: number | null;
}

/** 大盘广度快照（东财盘中实时：指数 + 涨跌家数 + 涨停跌停） */
export interface MarketBreadthSnapshot {
  fetchedAt?: string;
  source?: string;
  /** 行情日期 YYYY-MM-DD */
  dataDate?: string;
  /** 行情时间 HH:mm:ss */
  dataTime?: string;
  indices: MarketIndexQuote[];
  breadth: {
    up: number | null;
    down: number | null;
    flat: number | null;
    limitUp: number | null;
    limitDown: number | null;
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowFetchedAt(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  // 使用本地时区字符串（与现有快照格式一致）
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export class MarketBreadthService {
  resolveDataDir(): string {
    const envDir = process.env.HOTSPOT_DATA_DIR?.trim();
    if (envDir) return envDir;
    const here = dirname(fileURLToPath(import.meta.url));
    return join(here, '..', '..', 'data', 'hotspots');
  }

  private readJson<T>(fileName: string): T | null {
    const path = join(this.resolveDataDir(), fileName);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as T;
    } catch (e: any) {
      logger.warn(`大盘广度快照读取失败: ${path} ${e?.message || e}`);
      return null;
    }
  }

  private writeJson(fileName: string, data: unknown) {
    const dir = this.resolveDataDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fileName), JSON.stringify(data, null, 2), 'utf-8');
  }

  /** 读取大盘广度快照（market.json），无文件返回 null */
  read(): MarketBreadthSnapshot | null {
    return this.readJson<MarketBreadthSnapshot>('market.json');
  }

  /**
   * 公共读取入口：有新鲜快照直接返回，否则实时刷新。
   * 刷新失败时不返回旧快照（降级原则：不用旧快照充当兜底，改请求其他接口），
   * 而是返回最新一次落盘结果（新鲜源全部失败时为可能带 null 字段的新快照）。
   */
  async getOrRefresh(opts?: {
    force?: boolean;
    /** 快照最大可接受年龄（分钟），默认 5 分钟 */
    maxAgeMinutes?: number;
  }): Promise<{ snapshot: MarketBreadthSnapshot | null; refreshed: boolean; error?: string }> {
    const maxAgeMs = (opts?.maxAgeMinutes ?? 5) * 60 * 1000;
    const existing = this.read();
    if (!opts?.force && existing?.fetchedAt) {
      // fetchedAt 为本地时区 "YYYY-MM-DD HH:mm:ss"，需转成本地 Date 比较
      const fetchedTime = new Date(existing.fetchedAt.replace(' ', 'T')).getTime();
      if (Number.isFinite(fetchedTime) && Date.now() - fetchedTime < maxAgeMs) {
        return { snapshot: existing, refreshed: false };
      }
    }
    try {
      await this.refresh();
      return { snapshot: this.read(), refreshed: true };
    } catch (e: any) {
      const msg = e?.message || String(e);
      logger.warn(`大盘广度刷新失败: ${msg}`);
      // 不返回旧快照：返回最新一次落盘结果（可能是字段为 null 的新快照），避免「过期数据冒充当前」
      return { snapshot: this.read(), refreshed: false, error: msg };
    }
  }

  /**
   * 大盘广度实时拉取（含完整性校验 + 最多 10 次重试）并落盘 market.json。
   * 降级原则：不用旧快照充当兜底，一律改请求其他接口取新鲜数据；全部新鲜源失败时对应字段为 null，
   * 每次均刷新并落盘（宁可显示「-」也不展示过期数据）。本次全部字段均为 null 时不抛错，normal 落盘。
   */
  async refresh(): Promise<{ fetchedAt: string }> {
    const fetchedAt = nowFetchedAt();
    const sourceParts: string[] = ['eastmoney'];
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

    // ① 指数 + 两市涨跌家数（多主机轮换 + 完整性校验，最多 BREADTH_MAX_ATTEMPTS 轮）
    let indices: MarketIndexQuote[] = [];
    let up: number | null = null;
    let down: number | null = null;
    let flat: number | null = null;
    let usedHost = 'eastmoney';
    let lastPartial: { indices: MarketIndexQuote[]; up: number | null; down: number | null; flat: number | null } | null = null;

    for (let attempt = 1; attempt <= BREADTH_MAX_ATTEMPTS; attempt++) {
      const result = await this.fetchIndexAndUpDown();
      if (result) {
        // 保留信息最多的一次（indices 有效时即便涨跌家数缺失也值得保留）
        if (
          !lastPartial ||
          (result.up != null && result.down != null && (lastPartial.up == null || lastPartial.down == null))
        ) {
          lastPartial = result;
        }
        usedHost = result.host || usedHost;
        const total = (result.up || 0) + (result.down || 0) + (result.flat || 0);
        if (result.up != null && result.down != null && total >= BREADTH_MIN_UP_DOWN_TOTAL) {
          indices = result.indices;
          up = result.up;
          down = result.down;
          flat = result.flat;
          break;
        }
        logger.warn(
          `[marketBreadth] 涨跌家数不完整（第${attempt}/${BREADTH_MAX_ATTEMPTS}次）：up=${result.up} down=${result.down} flat=${result.flat} 合计=${total} < ${BREADTH_MIN_UP_DOWN_TOTAL}`,
        );
      } else {
        logger.warn(`[marketBreadth] 指数/涨跌家数拉取失败（第${attempt}/${BREADTH_MAX_ATTEMPTS}次）`);
      }
      if (attempt < BREADTH_MAX_ATTEMPTS) await sleep(BREADTH_RETRY_DELAY_MS);
    }

    // 重试用尽仍不完整：采用信息最多的最后一次结果（可能仅有指数或涨跌家数偏小）
    if (up == null && down == null && lastPartial) {
      indices = lastPartial.indices;
      up = lastPartial.up;
      down = lastPartial.down;
      flat = lastPartial.flat;
      usedHost = (lastPartial as any).host || usedHost;
      logger.warn('[marketBreadth] 涨跌家数重试后仍不完整，采用最后一次结果');
    }

    // ② 涨停/跌停池（内部含 tc 校验 + 重试；最终失败置 null 由调用方降级）
    let limitUp: number | null = null;
    let limitDown: number | null = null;
    try {
      limitUp = await this.fetchLimitPoolCount('zt', dateStr);
    } catch (e: any) {
      logger.warn(`[marketBreadth] 涨停池拉取失败: ${e?.message || e}`);
    }
    try {
      limitDown = await this.fetchLimitPoolCount('dt', dateStr);
    } catch (e: any) {
      logger.warn(`[marketBreadth] 跌停池拉取失败: ${e?.message || e}`);
    }

    // ③ 指数腾讯兜底：东财 ulist 全部失败时，用腾讯接口补指数（点位/涨跌幅/成交额）
    if (!indices.length) {
      const tencent = await this.fetchIndexFallbackTencent();
      if (tencent.length) {
        indices = tencent;
        sourceParts.push('tencent');
        logger.warn('[marketBreadth] 东财指数拉取失败，已使用腾讯实时指数兜底');
      }
    }

    // ④ 涨跌家数新鲜补充：ulist 缺失时改用「不同接口」clist 全市场按涨跌幅聚合（不采用旧快照）
    if (up == null || down == null || flat == null) {
      const cl = await this.fetchBreadthViaClist();
      if (cl) {
        up = cl.up;
        down = cl.down;
        flat = cl.flat;
        sourceParts.push('clist');
        logger.warn(`[marketBreadth] ulist 涨跌家数缺失，改用 clist 聚合（up=${up} down=${down} flat=${flat}）`);
      } else {
        logger.warn('[marketBreadth] clist 聚合亦失败，涨跌家数置空（不展示过期数据）');
      }
    }

    if (usedHost && !sourceParts.includes(usedHost)) {
      sourceParts.unshift(usedHost);
    }

    const snapshot: MarketBreadthSnapshot = {
      fetchedAt,
      source: sourceParts.join('+'),
      dataDate: dateStr,
      dataTime: timeStr,
      indices,
      breadth: { up, down, flat, limitUp, limitDown },
    };
    this.writeJson('market.json', snapshot);
    return { fetchedAt };
  }

  /**
   * 腾讯指数兜底（东财 ulist 失败时调用）：qt.gtimg.cn 拉取三大指数。
   * 返回与东财同结构 MarketIndexQuote[]；任一不可解析项跳过，全部失败返回空数组（调用方降级旧值）。
   * 注意返回体为 GBK 编码，需用 TextDecoder('gbk') 解码以免中文乱码。
   */
  private async fetchIndexFallbackTencent(): Promise<MarketIndexQuote[]> {
    try {
      const resp = await fetch('https://qt.gtimg.cn/q=sh000001,sz399001,sz399006', {
        headers: { Referer: 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0' },
      });
      const buf = await resp.arrayBuffer();
      const text = new TextDecoder('gbk').decode(buf);
      const out: MarketIndexQuote[] = [];
      for (const line of text.split(';')) {
        const m = line.match(/v_\w+="(.*)"/);
        if (!m) continue;
        const cols = m[1].split('~');
        if (cols.length < 38) continue;
        const name = (cols[1] || '').trim();
        const point = Number(cols[3]);
        const pct = Number(cols[32]);
        // 成交额列[37]为万元，需 ×10000 转元（对齐东财 f6 单位）
        const amount = Number(cols[37]) * 1e4;
        if (!name || !Number.isFinite(point) || point <= 0) continue;
        out.push({
          name,
          point,
          changePct: Number.isFinite(pct) ? pct : null,
          amount: Number.isFinite(amount) && amount > 0 ? amount : null,
        });
      }
      return out;
    } catch (e: any) {
      logger.warn(`[marketBreadth] 腾讯指数兜底拉取失败: ${e?.message || e}`);
      return [];
    }
  }

  /**
   * 拉取指数行情与两市涨跌家数（单次请求，不含重试）。
   * 两市涨跌家数 = 上证指数(沪) + 深证成指(深)；创业板指仅作深市兜底，不叠加。
   * 任一市场缺失则对应指标置 null（避免单市数据造成误导），交由上层完整性校验重试。
   * 完全无响应返回 null。
   */
  private async fetchIndexAndUpDown(): Promise<{
    indices: MarketIndexQuote[];
    up: number | null;
    down: number | null;
    flat: number | null;
    /** 成功解析数据的 host；仅关系信息用于 source 标记 */
    host: string;
  } | null> {
    // 多主机轮换：push2 常被 WAF 拦截，逐台尝试；任一成功拿到 完整 数据即返回
    let lastParsed: {
      indices: MarketIndexQuote[];
      up: number | null;
      down: number | null;
      flat: number | null;
      host: string;
    } | null = null;
    for (const host of BREADTH_QUOTE_HOSTS) {
      try {
        const url =
          `https://${host}/api/qt/ulist.np/get` +
          '?ut=fa5fd1943c7b386f172d6893dbfba10b&fltt=2&invt=2' +
          '&fields=f2,f3,f6,f12,f14,f104,f105,f106&secids=1.000001,0.399001,0.399006';
        const resp = await fetch(url, {
          // 尽量带全浏览器头，减少被东财限流/阻断的概率
          headers: {
            Referer: 'https://quote.eastmoney.com/',
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          },
        });
        const json = (await resp.json()) as any;
        const diff = Array.isArray(json?.data?.diff) ? json.data.diff : [];
        const indices = diff
          .map((item: any) => ({
            name: String(item?.f14 || '').trim(),
            point: this.toNum(item?.f2),
            changePct: this.toNum(item?.f3),
            amount: this.toNum(item?.f6),
          }))
          .filter((x: MarketIndexQuote) => x.name && x.point != null && x.point > 0);

        const byName = (n: string) => diff.find((it: any) => String(it?.f14 || '').trim() === n);
        // 沪市：优先上证指数，上证A股兜底；深市：深证成指优先，创业板指兜底（同属深市）
        const sh = byName('上证指数') || byName('上证A股');
        const sz = byName('深证成指') || byName('创业板指');

        const shUp = this.toNum(sh?.f104);
        const shDown = this.toNum(sh?.f105);
        const shFlat = this.toNum(sh?.f106);
        const szUp = this.toNum(sz?.f104);
        const szDown = this.toNum(sz?.f105);
        const szFlat = this.toNum(sz?.f106);

        // 两市场价格都拿到才给值，避免单市场数据被当作全两市（误导）
        const sum = (a: number | null, b: number | null): number | null =>
          a != null && b != null ? a + b : null;
        const parsed = {
          indices,
          up: sum(shUp, szUp),
          down: sum(shDown, szDown),
          flat: sum(shFlat, szFlat),
          host,
        };
        // 保留信息最多的一次（供上层 lastPartial 用）
        if (
          !lastParsed ||
          (parsed.up != null && parsed.down != null && (lastParsed.up == null || lastParsed.down == null))
        ) {
          lastParsed = parsed;
        }
        // 完整数据直接返回，减少无谓请求
        const total = (parsed.up || 0) + (parsed.down || 0) + (parsed.flat || 0);
        if (parsed.up != null && parsed.down != null && total >= BREADTH_MIN_UP_DOWN_TOTAL) {
          return parsed;
        }
      } catch (e: any) {
        logger.warn(`[marketBreadth] ulist 主机 ${host} 拉取失败: ${e?.message || e}`);
      }
    }
    return lastParsed;
  }

  /**
   * 涨跌家数新鲜补充（不同接口）：东财 clist 全市场 A 股，按涨跌幅符号统计 up/down/flat。
   * 用于 ulist 的 f104/f105/f106 缺失时替代「旧快照继承」，保证始终为新鲜数据。
   * 返回 null 表示全部主机聚合失败/家数不足。
   */
  private async fetchBreadthViaClist(): Promise<{ up: number; down: number; flat: number } | null> {
    for (const host of BREADTH_QUOTE_HOSTS) {
      let up = 0;
      let down = 0;
      let flat = 0;
      let total = Infinity;
      try {
        for (let pn = 1; pn <= Math.ceil(total / BREADTH_CLIST_PZ); pn++) {
          const url =
            `https://${host}/api/qt/clist/get` +
            `?pn=${pn}&pz=${BREADTH_CLIST_PZ}&po=1&np=1&fltt=2&invt=2&fid=f3` +
            `&fs=${BREADTH_CLIST_FS}&fields=f3&_=${Date.now()}`;
          const resp = await fetch(url, {
            headers: {
              Referer: 'https://quote.eastmoney.com/',
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
            },
          });
          const json = (await resp.json()) as any;
          const diff = Array.isArray(json?.data?.diff) ? json.data.diff : [];
          const totalNum = Number(json?.data?.total);
          if (Number.isFinite(totalNum) && totalNum > 0) total = totalNum;
          for (const d of diff) {
            const pct = this.toNum(d?.f3);
            if (pct == null) continue;
            if (pct > 0.001) up++;
            else if (pct < -0.001) down++;
            else flat++;
          }
          if (diff.length < BREADTH_CLIST_PZ) break;
        }
        const counted = up + down + flat;
        if (counted >= BREADTH_MIN_UP_DOWN_TOTAL) {
          logger.warn(`[marketBreadth] clist 聚合主机 ${host} 成功：up=${up} down=${down} flat=${flat}`);
          return { up, down, flat };
        }
        logger.warn(`[marketBreadth] clist 聚合主机 ${host} 家数不足：${counted} < ${BREADTH_MIN_UP_DOWN_TOTAL}`);
      } catch (e: any) {
        logger.warn(`[marketBreadth] clist 聚合主机 ${host} 拉取失败: ${e?.message || e}`);
      }
    }
    return null;
  }

  /**
   * 东财涨停(zt)/跌停(dt)池当日数量（tc 一致性校验 + 最多 10 次重试）。
   * 接口 data.tc 为池内总数权威值；实测存在 tc>0 但 pool 数组为空的场景
   * （如 2026-09-04 跌停池 tc=9 / pool.length=0，导致页面误显示 0 跌停），
   * 因此校验 pool.length === tc，不一致则重试；重试用尽仍不一致时返回 tc（权威值）。
   */
  private async fetchLimitPoolCount(type: 'zt' | 'dt', dateStr: string): Promise<number> {
    const label = type === 'zt' ? '涨停' : '跌停';
    const poolType = type === 'zt' ? 'ZT' : 'DT';
    const url =
      `https://push2ex.eastmoney.com/getTopic${poolType}Pool` +
      `?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=500` +
      `&sort=fbt%3Aasc&date=${dateStr.replace(/-/g, '')}`;

    let lastError = '';
    for (let attempt = 1; attempt <= BREADTH_MAX_ATTEMPTS; attempt++) {
      try {
        const resp = await fetch(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
        const json = (await resp.json()) as any;
        const tc = Number(json?.data?.tc);
        const pool = json?.data?.pool;
        const poolLen = Array.isArray(pool) ? pool.length : NaN;

        if (Number.isFinite(tc) && tc >= 0) {
          if (poolLen === tc) return tc; // 完整
          // tc 有效但与条数不一致（含 pool 空）：重试；最后一次返回权威总数 tc
          if (tc > 0) {
            logger.warn(
              `[marketBreadth] ${label}池数据不完整（第${attempt}/${BREADTH_MAX_ATTEMPTS}次）：tc=${tc} poolLen=${poolLen}`,
            );
            if (attempt === BREADTH_MAX_ATTEMPTS) {
              logger.warn(`[marketBreadth] ${label}池重试后仍不一致，采用接口总数 tc=${tc}`);
              return tc;
            }
          } else {
            return tc; // tc=0 且 pool 空属正常（当日无涨跌停）
          }
        } else if (Number.isFinite(poolLen) && poolLen > 0) {
          return poolLen; // tc 缺失时降级用条数
        } else {
          lastError = `${label}池无数据`;
          logger.warn(`[marketBreadth] ${label}池无数据（第${attempt}/${BREADTH_MAX_ATTEMPTS}次）`);
        }
      } catch (e: any) {
        lastError = e?.message || String(e);
        logger.warn(`[marketBreadth] ${label}池拉取异常（第${attempt}/${BREADTH_MAX_ATTEMPTS}次）: ${lastError}`);
      }
      if (attempt < BREADTH_MAX_ATTEMPTS) await sleep(BREADTH_RETRY_DELAY_MS);
    }
    throw new Error(lastError || `${label}池拉取失败`);
  }

  /** 数字归一化：非有限值返回 null；0 视有效（涨跌幅为 0 有意义） */
  private toNum(raw: unknown): number | null {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
}

export const marketBreadthService = new MarketBreadthService();
