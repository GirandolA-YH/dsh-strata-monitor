// 验证「声明 ↔ 运行」对照：DSH 声明值只读解析 + 三条漂移轴（上下文 / 读图 / 模型 id）
// 不连 DSH 宿主、不依赖 Strata 在线；全部用夹具文件驱动。
// 用法：node test/test-declared-compare.mjs
import { mkdirSync, writeFileSync } from 'node:fs';

const MOD = 'file:///E:/DshWorkspace/strata-monitor/lib/index.js';
// 夹具写在带时间戳的目录里，测试不做任何删除（本机规矩：删除一律走回收站）
const TMP = 'E:\\DshWorkspace\\_tmp\\smx-declared-' + Date.now();
let seq = 0;

let fail = 0;
function check(name, cond, detail) {
  console.log((cond ? '  ok   ' : '  FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!cond) fail++;
}

/** 载入一份全新的插件实例（缓存击穿），返回 { call, api } */
async function loadPlugin(config) {
  const mod = await import(MOD + '?t=' + Date.now() + Math.random());
  let handler = null;
  const ctx = {
    effect(fn) { fn(); },
    webServer: { register(desc) { handler = desc.handler; return () => {}; } },
  };
  mod.apply(ctx, mod.Config(config));
  const call = (urlPath) => new Promise((resolve) => {
    let body = '';
    const res = { writeHead() {}, end(b) { body = String(b); resolve(body); } };
    const req = { url: urlPath, method: 'GET', on() {} };
    Promise.resolve(handler(req, res)).catch((e) => resolve('ERR ' + e.message));
  });
  return { call, api: mod };
}

function writeFixture(name, text) {
  mkdirSync(TMP, { recursive: true });
  const p = TMP + '\\' + (++seq) + '-' + name;
  writeFileSync(p, text, 'utf8');
  return p;
}

/** 一份最小但结构真实的 cordis.patch.yml 片段 */
function profileYaml(opts) {
  const o = Object.assign({ ctx: 262144, id: 'strata', input: ['text', 'image'], maxTokens: 16384 }, opts);
  const inputLines = o.input.map((m) => '              - ' + m).join('\n');
  return [
    '    providers:',
    '      strata:',
    '        displayName: Strata (local)',
    '        api: openai-completions',
    '        baseURL: http://127.0.0.1:8080/v1',
    '        models:',
    '          - id: ' + o.id,
    '            name: fixture',
    '            contextWindow: ' + o.ctx,
    '            maxTokens: ' + o.maxTokens,
    '            input:',
    inputLines,
    '            compat:',
    '              supportsReasoningEffort: true',
    '      other:',
    '        displayName: other',
    '        models:',
    '          - id: other-model',
    '',
    '- id: subagent-model-selection-settings',
    '  config:',
    '    allowedModels:',
    '      - provider: strata',
    '        model: ' + o.id,
    '      - provider: deepseek-official',
    '        model: deepseek-flash',
    '',
    '- id: agent-default-model',
    '  config:',
    '    provider: strata',
    '    model: ' + o.id,
    '    reasoningEffort: high',
    '',
  ].join('\n');
}

const HEALTH_ON = { data: { loaded: true, model: 'qwen4-35b-a3b-ud-q4_k_xl', max_context: 262144, images: true } };
const TARGET = { script: 'run-x.bat', model: 'qwen4-35b-a3b-ud-q4_k_xl', context: 262144, vision: true };

function pick(checks, axis) {
  return checks.find((c) => c.axis === axis) || null;
}

// ---- 1) 全一致：三列都对得上，全绿 ----
{
  const p = writeFixture('ok.yml', profileYaml({}));
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  const d = api.readDeclared();
  check('[1] 解析到声明值', d.source === 'profile' && !d.error, d.error);
  check('[1] 模型条目干净（没混进 compat）', d.models.length === 1 && d.models[0].contextWindow === 262144 && d.models[0].supportsReasoningEffort === undefined,
    JSON.stringify(d.models[0]));
  check('[1] input 读出 text+image', Array.isArray(d.models[0].input) && d.models[0].input.join(',') === 'text,image',
    JSON.stringify(d.models[0].input));
  check('[1] 抓到 2 处 strata 引用（列表式 + 兄弟式）', d.refs.length === 2 && d.refs.every((r) => r.model === 'strata'),
    JSON.stringify(d.refs));
  const checks = api.buildCompare(d, HEALTH_ON, TARGET);
  const bad = checks.filter((c) => c.level === 'bad');
  check('[1] 无 bad', bad.length === 0, JSON.stringify(bad));
  check('[1] 上下文 ok 且带阈值数字', pick(checks, '上下文').level === 'ok' && /209,715/.test(pick(checks, '上下文').note),
    pick(checks, '上下文').note);
}

// ---- 2) 声明偏大（计划里的原始危害）：上下文 bad，文案含两个定量 ----
{
  const p = writeFixture('too-big.yml', profileYaml({ ctx: 262144 }));
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  const d = api.readDeclared();
  const checks = api.buildCompare(d, { data: { loaded: true, model: 'm', max_context: 131072, images: true } }, TARGET);
  const c = pick(checks, '上下文');
  check('[2] 声明大于运行时判 bad', c.level === 'bad', c.level);
  check('[2] 文案含声明值 262,144', /262,144/.test(c.note), c.note);
  check('[2] 文案含服务端 131,072', /131,072/.test(c.note), c.note);
  check('[2] 文案含压缩触发点', /209,715/.test(c.note), c.note);
}

// ---- 3) 声明偏小：warn 而不是 bad（保守，不影响正确性） ----
{
  const p = writeFixture('too-small.yml', profileYaml({ ctx: 131072 }));
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  const d = api.readDeclared();
  const checks = api.buildCompare(d, HEALTH_ON, TARGET);
  const c = pick(checks, '上下文');
  check('[3] 声明小于运行时判 warn', c.level === 'warn', c.level);
  check('[3] 文案说明保守而非错误', /偏保守/.test(c.note), c.note);
}

// ---- 4) 方向不对称：上调会把外推档变成默认，warn 文案不得说成"没问题" ----
{
  const p = writeFixture('up.yml', profileYaml({ ctx: 262144 }));
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  const d = api.readDeclared();
  const checks = api.buildCompare(d, { data: { loaded: true, model: 'm', max_context: 1048576, images: true } }, TARGET);
  const c = pick(checks, '上下文');
  check('[4] 服务端更大时仍报（warn，不静默）', c.level === 'warn' && /1,048,576/.test(c.note), c.level + ' ' + c.note);
}

// ---- 5) 读图：声明有而服务端没有 = 硬失败（bad） ----
{
  const p = writeFixture('vision-off.yml', profileYaml({ input: ['text', 'image'] }));
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  const d = api.readDeclared();
  const checks = api.buildCompare(d, { data: { loaded: true, model: 'm', max_context: 262144, images: false } }, { ...TARGET, vision: false });
  const c = pick(checks, '读图');
  check('[5] 声明能读图但服务端没开 = bad', c.level === 'bad', c.level);
  check('[5] 文案点出 --vision', /--vision/.test(c.note), c.note);
}

// ---- 6) 读图：服务端能读但声明没写 = 图片被降级（warn） ----
{
  const p = writeFixture('vision-undclared.yml', profileYaml({ input: ['text'] }));
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  const d = api.readDeclared();
  const checks = api.buildCompare(d, HEALTH_ON, TARGET);
  const c = pick(checks, '读图');
  check('[6] 声明缺 image = warn', c.level === 'warn', c.level);
  check('[6] 文案点出占位符', /占位/.test(c.note), c.note);
}

// ---- 7) 改了 id：引用还指着旧 id = bad ----
{
  const p = writeFixture('id-changed.yml', profileYaml({ id: 'strata-v2' }));
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  const d = api.readDeclared();
  // 人为造一处旧引用：把 agent-default-model 指回 strata
  const checks = api.buildCompare(
    { ...d, refs: [{ line: 1, model: 'strata' }, { line: 2, model: 'strata-v2' }] },
    HEALTH_ON, TARGET,
  );
  const c = pick(checks, '模型 id');
  check('[7] id 与引用不符 = bad', c.level === 'bad', c.level);
  check('[7] 文案列出冲突的 id', /strata-v2/.test(c.note), c.note);
}

// ---- 8) 定位不到真源：显示 —，不猜（计划不变量 4） ----
{
  const saved = { a: process.env.DSH_PROFILE_DIR, b: process.env.DSH_HOME, c: process.env.DSH_PROFILE };
  delete process.env.DSH_PROFILE_DIR;
  delete process.env.DSH_HOME;
  delete process.env.DSH_PROFILE;
  const { api } = await loadPlugin({ strataDir: 'D:\\nope' });
  const d = api.readDeclared();
  check('[8] source=none', d.source === 'none', d.source);
  check('[8] 给出定位失败的原因', /DSH_PROFILE_DIR/.test(d.error), d.error);
  const checks = api.buildCompare(d, HEALTH_ON, TARGET);
  check('[8] 只报一条 unknown，不编数字', checks.length === 1 && checks[0].level === 'unknown' && checks[0].declared === '—',
    JSON.stringify(checks));
  Object.assign(process.env, { DSH_PROFILE_DIR: saved.a, DSH_HOME: saved.b, DSH_PROFILE: saved.c });
}

// ---- 9) 文件里有 !!js 标签也不能炸（通用 YAML 解析器会在这里失败） ----
{
  const p = writeFixture('js-tag.yml', profileYaml({}) + '\n- id: x\n  disabled: !!js process.platform === "win32"\n');
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  const d = api.readDeclared();
  check('[9] 含 !!js 仍解析成功', d.source === 'profile' && !d.error && d.models.length === 1, d.error);
}

// ---- 10) 文件改动后重新解析（mtime 缓存失效） ----
{
  const p = writeFixture('cache.yml', profileYaml({ ctx: 262144 }));
  const { api } = await loadPlugin({ strataDir: 'D:\\nope', dshProfilePatch: p });
  check('[10] 首次读到 262144', api.readDeclared().models[0].contextWindow === 262144);
  const before = api.readDeclared();
  writeFileSync(p, profileYaml({ ctx: 524288 }), 'utf8');
  const after = api.readDeclared();
  check('[10] 改文件后读到新值', after.models[0].contextWindow === 524288, String(after.models[0].contextWindow));
  check('[10] 不是同一个对象引用（确实重解析了）', after !== before);
}

// ---- 11) 真源在位时的活体自检（本机 profile 存在才跑） ----
{
  const saved = process.env.DSH_PROFILE_DIR;
  if (saved) {
    const { call, api } = await loadPlugin({ strataDir: 'D:\\Strata' });
    const d = api.readDeclared();
    check('[11] 从 DSH_PROFILE_DIR 自动定位', d.source === 'profile' && /cordis\.patch\.yml$/.test(d.path), d.path);
    check('[11] 真源无解析错误', !d.error, d.error);
    const j = JSON.parse(await call('/strata-monitor/api/summary'));
    check('[11] /summary 带 declared 与 compare', !!j.declared && Array.isArray(j.compare) && j.compare.length >= 3);
    check('[11] compare 四条轴齐全', ['模型 id', '上下文', '模型', '读图'].every((a) => pick(j.compare, a)));
  } else {
    console.log('  skip [11] 无 DSH_PROFILE_DIR');
  }
}

console.log(fail === 0 ? '\nALL PASS' : '\n' + fail + ' FAILED');
process.exit(fail === 0 ? 0 : 1);