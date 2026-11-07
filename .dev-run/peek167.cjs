const fs = require('fs');
const t = fs.readFileSync('migrations/167SeedStockEvalWorkflow.sql', 'utf8');
const i = t.indexOf('"limits"');
console.log('idx', i);
console.log(t.slice(Math.max(0, i - 80), i + 200));
