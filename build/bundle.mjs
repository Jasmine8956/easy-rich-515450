// 构建脚本：把 5 个 ES 模块打包进 index.html，输出单文件 HTML 到 dist/
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const work = process.argv[2] || process.cwd();
const htmlPath = join(work, 'index.html');
const outPath = join(work, 'dist', '红利低波50ETF-65-75策略.html');

const html = readFileSync(htmlPath, 'utf8');
const indicators = readFileSync(join(work, 'js', 'indicators.mjs'), 'utf8');
const data = readFileSync(join(work, 'js', 'data.mjs'), 'utf8');
const storage = readFileSync(join(work, 'js', 'storage.mjs'), 'utf8');
const chart = readFileSync(join(work, 'js', 'chart.mjs'), 'utf8');
const app = readFileSync(join(work, 'js', 'app.mjs'), 'utf8');

function stripModuleSyntax(src) {
  let out = src;
  out = out.replace(/^export\s+(?=(?:async\s+)?function\b)/gm, '');
  out = out.replace(/^export\s+const\s+/gm, 'const ');
  out = out.replace(/^import\b.*$/gm, '');
  return out;
}

const i0 = '// ===== 模块 indicators.mjs =====\n'
  + 'function __m0() {\n'
  + stripModuleSyntax(indicators)
  + '\nreturn { sma, rsi, bollinger, maSeries, rsiSeries, percentileRank, LOOKBACK, SCORE_MIN_LEN, computeScore, gate, tradeSignal, positionAdvice, makeTTrend, makeTSignal, makeTSuggest };\n'
  + '}\n'
  + 'const { sma, rsi, bollinger, maSeries, rsiSeries, percentileRank, LOOKBACK, SCORE_MIN_LEN, computeScore, gate, tradeSignal, positionAdvice, makeTTrend, makeTSignal, makeTSuggest } = __m0();\n';

const i1 = '// ===== 模块 data.mjs =====\n'
  + 'function __m1() {\n'
  + stripModuleSyntax(data)
  + '\nreturn { fetchDailyKline, fetchLatest, fetchDividendYieldSeries, computeTtmDivYieldSeries, DIVIDEND_EVENTS };\n'
  + '}\n'
  + 'const { fetchDailyKline, fetchLatest, fetchDividendYieldSeries, computeTtmDivYieldSeries, DIVIDEND_EVENTS } = __m1();\n';

const i2 = '// ===== 模块 storage.mjs =====\n'
  + 'function __m2() {\n'
  + stripModuleSyntax(storage)
  + '\nreturn { loadRecords, saveRecord, clearRecords, exportJson, importJson };\n'
  + '}\n'
  + 'const { loadRecords, saveRecord, clearRecords, exportJson, importJson } = __m2();\n';

const i3 = '// ===== 模块 chart.mjs =====\n'
  + 'function __m3() {\n'
  + stripModuleSyntax(chart)
  + '\nreturn { makeMultiChart };\n'
  + '}\n'
  + 'const { makeMultiChart } = __m3();\n';

const i4 = '// ===== 模块 app.mjs（入口，import 行已删除，直接运行）=====\n'
  + 'function __m4() {\n'
  + stripModuleSyntax(app)
  + '\nreturn { wire };\n'
  + '}\n'
  + '__m4();\n';

const combined = i0 + i1 + i2 + i3 + i4;

// 注入到 HTML：把 module script 行替换为内联普通 script
const marker = '<script type="module" src="js/app.mjs"></script>';
if (!html.includes(marker)) throw new Error('未找到 module script 标记');
const out = html.replace(marker, '<script>\n' + combined + '</script>');

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, out, 'utf8');
writeFileSync(join(work, 'dist', 'bundle-check.js'), combined, 'utf8');
console.log('OK ->', outPath);
