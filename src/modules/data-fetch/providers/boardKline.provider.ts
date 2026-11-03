/**
 * 数据获取模块 — 板块K线/成分股获取适配器
 *
 * 承载 boardMa38Score 的「外部拉取」部分，与「评分计算 computeIndicators」分离：
 *   getMxBoardDailyCloses — 妙想板块近N日每日收盘价（L1 唯一K线数据源，需 MX_APIKEY，分批+进程缓存）
 *   getMemberCount        — 东财板块真实成分数（push2 → push2delay 降级，L3 镜像兜底；仅用于 stock_count 展示）
 *   getMemberStocks       — 东财板块真实成分股代码（同样 push2 → push2delay 降级）
 *
 * 注意：本 provider 只负责「对外的纯拉取」，不含 DB 持久化、不含评分与落库。
 * 板块38评分已收敛为仅妙想每日收盘价单一数据源，不再保留东财K线/涨跌幅反推/成分股合成兜底。
 * 缓存均为全市场公共数据，不按 userId 隔离，与 boardMa38Score 原语义一致。
 */

import axios from 'axios';
import { logger } from '../../../utils/logger.js';
import { eastmoneyHosts, sourceTimeoutMs } from '../sources.js';

const EASTMONEY_UT = 'bd1d9ddb04089700cf9c27f6f7426281';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** K线单根（与 stockKline.service 返回对齐） */
export type BoardKlineBar = { date: string; open: number; close: number; high: number; low: number; volume: number; amount: number };

/** 妙想按板块名称返回的板块近N日每日收盘价（旧→新） */
export interface MxBoardClose {
  dates: string[];
  closes: number[];
}

const MX_QUERY_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/query';
const MX_XUANGU_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/stock-screen';

/** 板块成分股（代码 + 名称） */
export interface BoardMemberStock {
  stockCode: string;
  stockName: string;
}

/** 板块成分名单结果（total 可能大于 members.length：选股接口单次最多返回 200） */
export interface BoardMemberList {
  members: BoardMemberStock[];
  total: number;
  source: 'mx-index' | 'mx-screen';
}
const MX_BOARD_SERIES_DAYS = 60;
/** 妙想单次查询稳定解析上限（实测 3 个及以上实体经常整批返回空表） */
const MX_BATCH_SIZE = 2;
/** 批间隔：加大以降低触发妙想软限频的概率（原 350ms 会短时高频） */
const MX_SLEEP_MS = 1200;
/** 连续空表批次数达到该值 → 判定疑似软限频，进入退避 */
const MX_EMPTY_STREAK_LIMIT = 3;
/** 疑似限频时的退避时长；退避后再试 1 批，仍空则本轮提前结束 */
const MX_BACKOFF_MS = 30000;
/** 每轮单名变体重试（{名}指数 / {名}概念）的总请求数上限，防请求量爆炸 */
const MX_SINGLE_RETRY_LIMIT = 30;
/** 成分名单多问法重试间隔（用户主动点击触发的短链路，避免过慢） */
const MX_MEMBER_QUERY_GAP_MS = 300;

/** 东财板块真实成分数缓存（boardCode -> total，全市场公共数据） */
const memberCountCache = new Map<string, number>();
/** 东财板块真实成分股代码缓存（boardCode -> string[]，全市场公共数据） */
const memberStocksCache = new Map<string, string[]>();
/** 妙想板块成分名单缓存（键=cleanSectorName，公共数据；避免点击重复消耗妙想配额） */
const mxBoardMembersCache = new Map<string, BoardMemberList>();
/** 妙想板块每日收盘价缓存（键=cleanSectorName 板块名）：按名称累积，只缓存命中项，
 *  未命中名称下轮重新查询（原「整体快照式」缓存会把部分失败场景永久锁死） */
const mxBoardCloseCache = new Map<string, MxBoardClose>();
/** 东财板块指数日K缓存（boardCode -> K线，全市场公共数据，仅供妙想未命中时兜底） */
const eastmoneyBoardKlineCache = new Map<string, BoardKlineBar[]>();

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 板块名去后缀（板块/概念），与妙想返回的键名对齐 */
function cleanSectorName(name: unknown): string {
  return String(name ?? '')
    .replace(/\(板块\)/g, '')
    .replace(/\(概念\)/g, '')
    .replace(/板块$/g, '')
    .replace(/概念$/g, '')
    .trim();
}

/** 归一化日期为 YYYY-MM-DD；无法解析返回空串 */
function normalizeDate(raw: unknown): string {
  const s = String(raw ?? '').trim();
  let m = s.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{8})$/);
  if (m) return `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`;
  return '';
}

function parsePct(raw: unknown): number | null {
  try {
    const n = parseFloat(String(raw ?? '').replace(/%/g, '').replace(/,/g, '').trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** 解析妙想单指标表格为「板块每日收盘价」（旧→新）。
 *  table 键=指标码、值=最新在前的数组；headName=日期（形如 `2026-09-17(日)`）；nameMap 指标码→中文名。
 *  识别中文名含「收盘价/最新价」的列作为 closes；板块名称取 entityTagDTO.fullName 或表格键去「(板块)/(指数)」后缀。
 *  无有效列/日期不足返回 null。 */
function parseMxCloseTable(tableDto: any): { name: string; dates: string[]; closes: number[] } | null {
  const table = tableDto?.table || {};
  const nameMap = tableDto?.nameMap || {};
  const heads: string[] = (Array.isArray(table.headName) ? table.headName : []).map((h: any) => String(h ?? ''));
  // 板块名称：entityTagDTO.fullName（如 半导体/算力概念），回退表格非 headName 键去后缀
  let secuName = cleanSectorName(tableDto?.entityTagDTO?.fullName);
  if (!secuName) {
    for (const key of Object.keys(table)) {
      const cleaned = cleanSectorName(key);
      if (cleaned) { secuName = cleaned; break; }
    }
  }
  // 指标中文名映射（nameMap 可能是 {code:中文名} 或 {code:{...}}）
  const nameOf = (code: string): string => {
    const v = nameMap?.[code];
    return String(typeof v === 'object' && v != null ? (v?.name ?? v?.returnName ?? v) : (v ?? '')).trim();
  };
  // 找收盘价/最新价列
  let closeKey: string | null = null;
  for (const key of Object.keys(table)) {
    if (key === 'headName') continue;
    const name = nameOf(key);
    if (/收盘价|最新价/.test(name)) { closeKey = key; break; }
  }
  if (!closeKey) return null;
  const rawVals = Array.isArray(table[closeKey]) ? table[closeKey] : [];
  if (!heads.length || !rawVals.length) return null;
  // 值最新在前（与日期最新在前对齐），反转为旧→新
  const reversedVals = [...rawVals].reverse();
  const reversedHeads = [...heads].reverse();
  const dates: string[] = [];
  const closes: number[] = [];
  for (let i = 0; i < reversedVals.length; i++) {
    const date = normalizeDate(reversedHeads[i]);
    const close = parsePct(reversedVals[i]);
    if (!date || close == null) continue;
    dates.push(date);
    closes.push(close);
  }
  if (secuName && closes.length >= 8) return { name: secuName, dates, closes };
  return null;
}

/** 证券代码归一：去掉 .SH/.SZ/.BJ 后缀，仅保留 6 位数字（无效返回空串） */
function normalizeMemberCode(raw: unknown): string {
  const s = String(raw ?? '').trim().toUpperCase();
  const code = s.includes('.') ? s.split('.')[0] : s;
  return /^\d{6}$/.test(code) ? code : '';
}

/**
 * 解析妙想 query 返回的「成分股名单表」。
 * 名单表特征：headName 首列为「证券简称/名称」，且 table 中每个序号键对应一只股票。
 * 行业板块的「成分数量」表 headName 是日期、只有 1 列统计值，会被跳过。
 */
function parseMxMemberTables(result: any): BoardMemberStock[] {
  const tables = result?.data?.data?.searchDataResultDTO?.dataTableDTOList;
  if (!Array.isArray(tables)) return [];
  for (const tableDto of tables) {
    const table = tableDto?.table || {};
    const heads: string[] = Array.isArray(table.headName)
      ? table.headName.map((h: any) => String(h ?? ''))
      : [];
    if (!heads.length || !/证券简称|名称/.test(heads[0])) continue;
    const keys = Object.keys(table).filter((k) => k !== 'headName');
    if (!keys.length) continue;

    const nameMap = tableDto?.nameMap || {};
    const seen = new Set<string>();
    const members: BoardMemberStock[] = [];
    for (const key of keys) {
      const code = normalizeMemberCode(nameMap[key]);
      const vals = table[key];
      const name = Array.isArray(vals) ? String(vals[0] ?? '').trim() : '';
      if (!code || !name || seen.has(code)) continue;
      seen.add(code);
      members.push({ stockCode: code, stockName: name });
    }
    if (members.length) return members;
  }
  return [];
}

/** 解析妙想选股（stock-screen）返回的股票列表；total 为接口声明总数（可能大于本次返回行数） */
function parseMxScreenRows(result: any): { members: BoardMemberStock[]; total: number } {
  const resultObj = result?.data?.data?.allResults?.result || {};
  const rows = Array.isArray(resultObj?.dataList) ? resultObj.dataList : [];
  const seen = new Set<string>();
  const members: BoardMemberStock[] = [];
  for (const row of rows) {
    const code = normalizeMemberCode(row?.SECURITY_CODE);
    const name = String(row?.SECURITY_SHORT_NAME ?? '').trim();
    if (!code || !name || seen.has(code)) continue;
    seen.add(code);
    members.push({ stockCode: code, stockName: name });
  }
  const total = Number(resultObj?.total);
  return { members, total: Number.isFinite(total) && total > 0 ? total : members.length };
}

/** 读取妙想 API Key（未配置时该级兜底直接跳过） */
function getApiKey(): string {
  return String(process.env.MX_APIKEY || '').trim();
}

export const boardKlineProvider = {
  /** 东财板块真实成分股数（clist fs=b:BKxxxx pz=1 取 total），失败返回 null
   *  多源兜底：push2 主域常被 WAF 拦截，依次降级 push2delay 镜像；成功即缓存，失败不缓存 */
  async getMemberCount(boardCode: string): Promise<number | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    if (memberCountCache.has(code)) return memberCountCache.get(code)!;
    const clistPath =
      `api/qt/clist/get?fid=f12&po=1&pz=1&pn=1&np=1&fltt=2&invt=2&ut=${EASTMONEY_UT}` +
      `&fs=b:${code}&fields=f12`;
    for (const host of eastmoneyHosts({ includeDelay: true })) {
      try {
        const res = await fetch(`${host}/${clistPath}`, {
          headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
          signal: AbortSignal.timeout(sourceTimeoutMs('eastmoney-push2')),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as any;
        const total = Number(json?.data?.total);
        if (Number.isFinite(total) && total > 0) {
          memberCountCache.set(code, total);
          return total;
        }
      } catch (error: any) {
        logger.warn(`[ma38] 东财拉取板块 ${code} 成分数失败(${host}): ${error?.message || error}`);
      }
    }
    return null;
  },

  /** 东财板块真实成分股代码列表（clist fs=b:BKxxxx pz=200），失败返回 null；成功缓存 */
  async getMemberStocks(boardCode: string): Promise<string[] | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    if (memberStocksCache.has(code)) return memberStocksCache.get(code)!;
    const clistPath =
      `api/qt/clist/get?fid=f12&po=1&pz=200&pn=1&np=1&fltt=2&invt=2&ut=${EASTMONEY_UT}` +
      `&fs=b:${code}&fields=f12`;
    for (const host of eastmoneyHosts({ includeDelay: true })) {
      try {
        const res = await fetch(`${host}/${clistPath}`, {
          headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
          signal: AbortSignal.timeout(sourceTimeoutMs('eastmoney-push2')),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as any;
        const diff = Array.isArray(json?.data?.diff) ? json.data.diff : [];
        const codes = diff
          .map((it: any) => String(it?.f12 ?? '').trim())
          .filter((c: string) => /^\d{6}$/.test(c));
        if (codes.length) {
          memberStocksCache.set(code, codes);
          return codes;
        }
      } catch (error: any) {
        logger.warn(`[ma38] 东财拉取板块 ${code} 成分股列表失败(${host}): ${error?.message || error}`);
      }
    }
    return null;
  },

  /** 妙想按板块名称查询板块近N日每日收盘价（小批查询 + 按名称累积缓存）
 *  妙想以「东财概念指数」口径返回收盘价序列，键为概念指数名称（fullName），故本方法按板块名称匹配，
 *  返回 Map 键=清理后的板块名称（cleanSectorName）；boardCode 仅作查询消歧锚点，不用于返回键。
 *  稳健性加固（2026-09-20，实测证据见 docs/.trae/documents/ma38-mx-batch-ratelimit-fix.md）：
 *   - 单批最多 2 个实体、批间隔 1.2s（原 5 个/350ms 必然触发妙想软限频，整批静默空表）
 *   - 缓存只累积命中项，未命中名称下轮增量重查（不再一次失败永久锁死）
 *   - 连续空表 → 退避 30s 再试 1 批，仍空则本轮早停并 warn（避免无谓请求与长时间占用）
 *   - 未命中名称做单名变体重试（{名}指数 / {名}概念），命中后同时以原名落键
 *  @param boards 板块名称 + 板块码列表
 *  @returns Map<string, MxBoardClose>，键=cleanSectorName(名称)；未配置 APIKEY/portal 失败返回空 Map */
  async getMxBoardDailyCloses(
    boards: Array<{ name: string; boardCode: string | null }>,
  ): Promise<Map<string, MxBoardClose>> {
    const apiKey = getApiKey();
    // 按清理后的名称去重（妙想结果按名称匹配，名称即键；无名称跳过）
    const targets = boards
      .map((b) => ({ name: cleanSectorName(b.name), boardCode: String(b.boardCode || '').trim().toUpperCase() }))
      .filter((b) => !!b.name)
      .filter((b, i, arr) => arr.findIndex((x) => x.name === b.name) === i);
    if (!apiKey || !targets.length) return new Map(mxBoardCloseCache);

    // 增量：剔除已命中缓存的名称（重试/再次登录时逐步补全，不发重复请求）
    const pending = targets.filter((t) => !mxBoardCloseCache.has(t.name));
    if (!pending.length) return new Map(mxBoardCloseCache);

    /** 单次查询：命中则写缓存，返回本次命中数 */
    const queryOnce = async (query: string, fallbackNames: string[]): Promise<number> => {
      let hit = 0;
      let lastSeries: MxBoardClose | null = null;
      try {
        const resp = await axios.post(
          MX_QUERY_URL,
          { toolQuery: `${query}近${MX_BOARD_SERIES_DAYS}个交易日每日收盘价` },
          { headers: { 'Content-Type': 'application/json', apikey: apiKey }, timeout: 90000 },
        );
        const inner = resp.data?.data?.data?.searchDataResultDTO || {};
        const tables = Array.isArray(inner.dataTableDTOList) ? inner.dataTableDTOList : [];
        for (const tableDto of tables) {
          const parsed = parseMxCloseTable(tableDto);
          if (!parsed) continue;
          const series = { dates: parsed.dates, closes: parsed.closes };
          mxBoardCloseCache.set(cleanSectorName(parsed.name), series);
          lastSeries = series;
          hit++;
        }
        // 变体重试场景：实体名可能带「指数/概念」后缀，按请求原名再落一次键，保证按库内板块名可匹配
        if (hit > 0 && fallbackNames.length && lastSeries) {
          for (const n of fallbackNames) {
            if (!mxBoardCloseCache.has(n)) mxBoardCloseCache.set(n, lastSeries);
          }
        }
      } catch (error: any) {
        logger.warn(`[ma38] 妙想拉取板块每日收盘价失败: ${error?.message || error}`);
      }
      return hit;
    };

    let hitTotal = 0;
    let emptyStreak = 0;
    const emptyBatches: string[][] = [];
    for (const batch of chunks(pending, MX_BATCH_SIZE)) {
      // 查询词以板块名称为主锚点（代码附于其后辅助消歧），取真实每日收盘价
      const query = batch
        .map((b) => (b.boardCode && b.boardCode !== b.name ? `${b.name}(${b.boardCode})` : b.name))
        .join('、');
      const hit = await queryOnce(query, []);
      hitTotal += hit;
      if (hit === 0) {
        emptyStreak++;
        emptyBatches.push(batch.map((b) => b.name));
        if (emptyStreak >= MX_EMPTY_STREAK_LIMIT) {
          // 疑似软限频：退避后再试 1 批，仍空则本轮结束（已命中结果已入缓存，不丢）
          logger.warn(`[ma38] 妙想批次空表: ${batch.map((b) => b.name).join('、')}`);
          logger.warn(`[ma38] 连续 ${emptyStreak} 批空表，疑似妙想软限频，退避 ${MX_BACKOFF_MS}ms 后重试`);
          await sleep(MX_BACKOFF_MS);
          const retryHit = await queryOnce(query, []);
          hitTotal += retryHit;
          if (retryHit === 0) {
            logger.warn(`[ma38] 疑似妙想软限频，本轮提前结束（已命中 ${hitTotal}/${pending.length}）`);
            return new Map(mxBoardCloseCache);
          }
          emptyStreak = 0;
          await sleep(MX_SLEEP_MS);
          continue;
        }
      } else {
        emptyStreak = 0;
      }
      await sleep(MX_SLEEP_MS);
    }

    // 未命中名称的单名变体重试（单名解析成功率最高；名称歧义板块需换措辞）
    let retryBudget = MX_SINGLE_RETRY_LIMIT;
    const missed = pending.filter((t) => !mxBoardCloseCache.has(t.name));
    for (const t of missed) {
      if (retryBudget <= 0) break;
      for (const variant of [`${t.name}指数`, `${t.name}概念`]) {
        if (retryBudget <= 0 || mxBoardCloseCache.has(t.name)) break;
        retryBudget--;
        const hit = await queryOnce(variant, [t.name]);
        hitTotal += hit;
        if (!hit) continue;
        await sleep(MX_SLEEP_MS);
      }
    }

    if (emptyBatches.length) {
      logger.warn(`[ma38] 妙想板块收盘价 本轮空表批次: ${emptyBatches.map((n) => n.join('/')).join(' | ')}`);
    }
    logger.info(
      `[ma38] 妙想板块收盘价 本轮命中 ${hitTotal}/${pending.length}（缓存累计 ${mxBoardCloseCache.size}）`,
    );
    return new Map(mxBoardCloseCache);
  },

  /** 妙想单板块按名懒查询板块近N日每日收盘价（供后台增量 worker 逐板按需拉取，
   *  避免 getMxBoardDailyCloses 一次性扫全量触发妙想限频）。命中写进程缓存；未命中尝试 指数/概念 变体。
   *  @returns MxBoardClose | null（无 APIKEY / 未命中 / 异常） */
  async getMxBoardCloseByName(
    name: unknown,
    boardCode?: string | null,
  ): Promise<MxBoardClose | null> {
    const clean = cleanSectorName(name);
    if (!clean) return null;
    if (mxBoardCloseCache.has(clean)) return mxBoardCloseCache.get(clean)!;
    const apiKey = getApiKey();
    if (!apiKey) return null;
    const queryOnce = async (query: string, fallbackNames: string[]): Promise<MxBoardClose | null> => {
      let series: MxBoardClose | null = null;
      try {
        const resp = await axios.post(
          MX_QUERY_URL,
          { toolQuery: `${query}近${MX_BOARD_SERIES_DAYS}个交易日每日收盘价` },
          { headers: { 'Content-Type': 'application/json', apikey: apiKey }, timeout: 90000 },
        );
        const inner = resp.data?.data?.data?.searchDataResultDTO || {};
        const tables = Array.isArray(inner.dataTableDTOList) ? inner.dataTableDTOList : [];
        for (const tableDto of tables) {
          const parsed = parseMxCloseTable(tableDto);
          if (!parsed) continue;
          const s = { dates: parsed.dates, closes: parsed.closes };
          mxBoardCloseCache.set(cleanSectorName(parsed.name), s);
          series = s;
        }
        if (series && fallbackNames.length) {
          for (const n of fallbackNames) if (!mxBoardCloseCache.has(n)) mxBoardCloseCache.set(n, series);
        }
      } catch (error: any) {
        logger.warn(`[ma38] 妙想懒查板块收盘价失败(${query}): ${error?.message || error}`);
      }
      return series;
    };
    // 带板块码作消歧锚点（如 半导体(BK0882)），未命中再换 指数/概念 变体
    const anchor = boardCode && boardCode !== clean ? `${clean}(${boardCode})` : clean;
    let hit = await queryOnce(anchor, [clean]);
    if (hit) return hit;
    for (const variant of [`${clean}指数`, `${clean}概念`]) {
      if (mxBoardCloseCache.has(clean)) break;
      hit = await queryOnce(variant, [clean]);
      if (hit) return hit;
      await sleep(MX_SLEEP_MS);
    }
    return mxBoardCloseCache.get(clean) ?? null;
  },

  /**
   * 板块成分股名单（K线弹窗点击「成分 N 只」时按需拉取）。
   * 取数优先级：
   *   1) 妙想 query「{板块名}板块成分股列表」→ 概念指数精确成分（nameMap 提供代码）
   *   2) 妙想 stock-screen「{板块名}行业全部股票」→ 行业板块全量股票
   * 原因：妙想 query 对行业板块常解析为「成分数量」表而非名单（实测 半导体/机器人），必须选股兜底。
   * 成功按板块名进程缓存；失败仅告警返回 null。
   * @param name 板块名称（query 以名称为锚点）
   * @param boardCode 板块码（可选，query 兜底用）
   */
  async getMxBoardMembers(
    name: unknown,
    boardCode?: string | null,
  ): Promise<BoardMemberList | null> {
    const clean = cleanSectorName(name);
    const code = String(boardCode || '').trim().toUpperCase();
    const isBoardCode = /^BK\d+$/.test(code);
    if (!clean && !isBoardCode) return null;
    const cacheKey = clean || code;
    if (mxBoardMembersCache.has(cacheKey)) return mxBoardMembersCache.get(cacheKey)!;

    const apiKey = getApiKey();
    if (!apiKey) return null;

    // 1) 妙想 query：概念指数精确成分名单
    const listQueries = [
      clean ? `${clean}板块成分股列表` : '',
      clean ? `${clean}板块成分股` : '',
      isBoardCode ? `${code}成分股` : '',
    ].filter(Boolean);
    for (const query of listQueries) {
      try {
        const resp = await axios.post(
          MX_QUERY_URL,
          { toolQuery: query },
          { headers: { 'Content-Type': 'application/json', apikey: apiKey }, timeout: 90000 },
        );
        const members = parseMxMemberTables(resp.data);
        if (members.length) {
          const result: BoardMemberList = { members, total: members.length, source: 'mx-index' };
          mxBoardMembersCache.set(cacheKey, result);
          logger.info(`[ma38] 妙想成分名单命中(${query}): ${members.length} 只`);
          return result;
        }
      } catch (error: any) {
        logger.warn(`[ma38] 妙想查询成分名单失败(${query}): ${error?.message || error}`);
      }
      await sleep(MX_MEMBER_QUERY_GAP_MS);
    }

    // 2) 妙想选股：行业板块全量股票（query 失败/非名单时兜底）
    const screenQueries = [
      clean ? `${clean}行业全部股票` : '',
      clean ? `${clean}板块成分股` : '',
    ].filter(Boolean);
    for (const query of screenQueries) {
      try {
        const resp = await axios.post(
          MX_XUANGU_URL,
          { keyword: query },
          { headers: { 'Content-Type': 'application/json', apikey: apiKey }, timeout: 90000 },
        );
        const parsed = parseMxScreenRows(resp.data);
        if (parsed.members.length) {
          const result: BoardMemberList = {
            members: parsed.members,
            total: parsed.total,
            source: 'mx-screen',
          };
          mxBoardMembersCache.set(cacheKey, result);
          logger.info(
            `[ma38] 妙想选股成分名单命中(${query}): 返回 ${parsed.members.length}/${parsed.total} 只`,
          );
          return result;
        }
      } catch (error: any) {
        logger.warn(`[ma38] 妙想选股拉取成分名单失败(${query}): ${error?.message || error}`);
      }
      await sleep(MX_MEMBER_QUERY_GAP_MS);
    }

    logger.warn(`[ma38] 板块成分名单未命中: name=${clean || '-'}, boardCode=${code || '-'}`);
    return null;
  },

  /** 东财板块指数日K（真实 OHLC；仅作为妙想未命中时的兜底数据源）
   *  多源降级 push2 → push2delay；成功写进程缓存，失败返回 null。 */
  async getEastmoneyBoardKline(boardCode: string): Promise<BoardKlineBar[] | null> {
    const code = String(boardCode || '').trim().toUpperCase();
    if (!/^BK\d+$/.test(code)) return null;
    if (eastmoneyBoardKlineCache.has(code)) return eastmoneyBoardKlineCache.get(code)!;
    const urlPath =
      `api/qt/stock/kline/get?secid=90.${code}&fields1=f1,f2,f3,f4,f5,f6` +
      `&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=1&beg=0&end=20500101&lmt=60` +
      `&ut=${EASTMONEY_UT}`;
    for (const host of eastmoneyHosts({ includeDelay: true })) {
      try {
        const res = await fetch(`${host}/${urlPath}`, {
          headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
          signal: AbortSignal.timeout(sourceTimeoutMs('eastmoney-push2')),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as any;
        const rows: string[] = Array.isArray(json?.data?.klines) ? json.data.klines : [];
        const bars: BoardKlineBar[] = [];
        for (const line of rows) {
          const p = String(line).split(',');
          const date = String(p[0] || '').trim();
          const open = Number.parseFloat(p[1]);
          const close = Number.parseFloat(p[2]);
          const high = Number.parseFloat(p[3]);
          const low = Number.parseFloat(p[4]);
          const volume = Number.parseFloat(p[5]);
          const amount = Number.parseFloat(p[6]);
          if (!date || !Number.isFinite(open) || !Number.isFinite(close)) continue;
          bars.push({ date, open, close, high, low, volume, amount });
        }
        if (bars.length) {
          eastmoneyBoardKlineCache.set(code, bars);
          return bars;
        }
      } catch (error: any) {
        logger.warn(`[ma38] 东财拉取板块日K失败(${code}, ${host}): ${error?.message || error}`);
      }
    }
    return null;
  },

  /** 仅收盘价构建 K 线条（open/high/low = close），供板块38评分使用（真实收盘价） */
  closesToKlines(series: MxBoardClose): BoardKlineBar[] {
    const { dates, closes } = series;
    const bars: BoardKlineBar[] = [];
    for (let i = 0; i < closes.length; i++) {
      const c = Number(closes[i]);
      if (!Number.isFinite(c) || !dates[i]) continue;
      bars.push({
        date: dates[i],
        open: c,
        close: c,
        high: c,
        low: c,
        volume: 0,
        amount: 0,
      });
    }
    return bars;
  },

  /** 清空进程级缓存（内存回收用） */
  invalidateCache(): void {
    memberCountCache.clear();
    memberStocksCache.clear();
    mxBoardMembersCache.clear();
    mxBoardCloseCache.clear();
    eastmoneyBoardKlineCache.clear();
  },
};