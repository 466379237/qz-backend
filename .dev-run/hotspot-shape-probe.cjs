// 只读探针：量化热点风向的 1+N 结构（不写库、不改快照）
const fs = require('fs');
const { execSync } = require('child_process');

const rel = 'src/modules/data/hotspots/recommend.json';

function shapeOf(bundle) {
  const out = {};
  for (const period of ['today', 'week', 'month']) {
    const sectors = Array.isArray(bundle[period]) ? bundle[period] : [];
    let stockItems = 0;
    let etfItems = 0;
    const stockCodes = new Set();
    const etfCodes = new Set();
    for (const sector of sectors) {
      for (const stock of sector.stocks || []) {
        stockItems += 1;
        stockCodes.add(String(stock.code));
      }
      for (const etf of sector.etfs || []) {
        etfItems += 1;
        etfCodes.add(String(etf.code));
      }
    }
    out[period] = {
      sectors: sectors.length,
      stockItems,
      stockUniq: stockCodes.size,
      etfItems,
      etfUniq: etfCodes.size,
      llmItems: stockItems, // ETF 不做逐只 LLM，只入池
      dupStockItems: stockItems - stockCodes.size,
    };
  }
  out.fetchedAt = bundle.fetchedAt || '';
  return out;
}

const current = shapeOf(JSON.parse(fs.readFileSync(rel, 'utf8')));

let revs = [];
try {
  revs = execSync(`git log --format=%h -n 120 -- ${rel}`, { encoding: 'utf8' })
    .trim().split(/\r?\n/).filter(Boolean);
} catch (e) {
  revs = [];
}

const history = [];
for (const rev of revs) {
  try {
    const bundle = JSON.parse(execSync(`git show ${rev}:${rel}`, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
    const shape = shapeOf(bundle);
    history.push({ rev, fetchedAt: shape.fetchedAt, today: shape.today, week: shape.week, month: shape.month });
  } catch (e) { /* 跳过历史解析失败版本 */ }
}

function range(key) {
  const values = history.map((h) => h[key].stockItems).filter((n) => n > 0);
  if (!values.length) return { samples: 0, min: 0, max: 0 };
  return { samples: values.length, min: Math.min(...values), max: Math.max(...values) };
}

const report = {
  current,
  historyCommits: history.length,
  range: {
    todayStockItems: range('today'),
    weekStockItems: range('week'),
    monthStockItems: range('month'),
  },
  recent: history.slice(0, 12).map((h) => ({
    rev: h.rev,
    fetchedAt: h.fetchedAt,
    today: h.today.stockItems,
    week: h.week.stockItems,
    month: h.month.stockItems,
  })),
};

fs.writeFileSync('.dev-run/hotspot-shape.json', JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report.range));
console.log(JSON.stringify(report.current));
