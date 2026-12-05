// strata-monitor 宿主端（Node / ESM，Cordis 插件）
//
// 职责：
//   1) 给浏览器提供一个同源代理 /strata-monitor/api/*，避免 CORS（浏览器不能直连 :8080）
//   2) 只有宿主端能开进程：启动 / 停止 Strata
//   3) 调 Strata 的 /load、/unload（必须 JSON、且不能带外部 Origin 头）
//
// 不修改 DSH 源码，也不修改 Strata 源码。

import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';

export const name = 'strata-monitor';
export const inject = ['webServer'];

// ---- 默认值：都可以用 profile 里的 config 覆盖（见下面的 Config）----
const DEFAULT_BASE = 'http://127.0.0.1:8080'; // Strata 服务地址
const DEFAULT_DIR = 'D:\\Strata'; // Strata 安装目录（里面有 run-*.bat 与 strata-*.json）
const DEFAULT_SCRIPT = 'run-qwen4-35b-a3b-ud-q4_k_xl.bat'; // 面板默认启动的 run-*.bat；留空则用清单里第一个。找得到就用，找不到自动回落
const DEFAULT_PROVIDER = 'strata'; // DSH 侧的 provider id；profile 里有四处按 provider/model 写死引用它
const PREFIX = '/strata-monitor/api';

// 压缩阈值比例：照抄 compaction-basic 的源码默认值（compaction-basic/src/config.ts:20
// `const DEFAULT_THRESHOLD_RATIO = 0.8`）。只在能读到 reserved/headroom 时用来算数，
// 读不到就不给具体数字，不拿它冒充真相。
const COMPACTION_THRESHOLD_RATIO = 0.8;

// Strata 0.2.16 起把源码、配置、run-*.bat 和引擎都搬进了 <安装目录>\terminal，
// 根目录只剩数据引用（模型仍在 D:\Strata-data）。所以安装目录不能写死：
// 先看配置目录本身像不像"放 run-*.bat / strata-*.json 的那一层"，不像再看它的 terminal 子目录。
const TERMINAL_SUBDIR = 'terminal';

/** 这一层是不是面板要扫的那一层（有 run-*.bat 或 strata-*.json） */
function looksLikeStrataDir(dir) {
  try {
    const files = readdirSync(dir);
    for (const f of files) {
      if (/^run-.*\.bat$/i.test(f) || /^strata-.*\.json$/i.test(f)) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

// 解析结果记 5 秒：/summary 每 2 秒轮询，不必每次都读目录；又不能永久缓存——
// 否则用户在 DSH 运行期间更新 Strata（布局变了）之后面板会一直用旧路径。
let dirMemo = { at: 0, base: '', dir: '' };

/** 布局感知的实际目录：旧布局=配置目录本身；新布局=配置目录\terminal；都不像就原样返回（面板会显示"没有模型"，不瞎猜） */
function activeDir() {
  const base = CFG.dir || DEFAULT_DIR;
  const now = Date.now();
  if (dirMemo.base === base && now - dirMemo.at < 5000) return dirMemo.dir;
  let dir = base;
  if (!looksLikeStrataDir(base)) {
    const sub = join(base, TERMINAL_SUBDIR);
    if (looksLikeStrataDir(sub)) dir = sub;
  }
  dirMemo = { at: now, base, dir };
  return dir;
}

/**
 * 插件配置。在 profile 的 cordis.patch.yml 里给这条 insert 加 config 即可，例如：
 *
 *   - insert:
 *       - id: strata-monitor
 *         name: 'strata-monitor'
 *         config:
 *           strataDir: 'E:\AI\Strata'
 *           defaultScript: 'run-qwen4-35b-a3b-ud-q4_k_xl.bat'
 *
 * 三个字段都能省略，省略时用上面的默认值。DSH 的设置页也能直接编辑这几个字段。
 */
export const Config = z.object({
  strataDir: z.string().default(DEFAULT_DIR).description('Strata 安装目录（里面有 run-*.bat 和 strata-*.json）'),
  strataBase: z.string().default(DEFAULT_BASE).description('Strata 服务地址，默认 http://127.0.0.1:8080'),
  defaultScript: z.string().default(DEFAULT_SCRIPT).description('面板默认启动的 run-*.bat；留空则用清单里第一个'),
  dshProvider: z.string().default(DEFAULT_PROVIDER).description('DSH 侧 provider id，默认 strata；对照表读它的声明值'),
  dshProfilePatch: z.string().default('').description('DSH profile 的 cordis.patch.yml 路径；留空则依次尝试宿主 profileContext 服务、DSH_PROFILE_DIR / DSH_HOME 环境变量自动定位'),
});

// 生效中的配置：apply 时按 profile 里的 config 覆盖。插件是单例，用模块级变量即可。
let CFG = {
  base: DEFAULT_BASE,
  port: 8080,
  dir: DEFAULT_DIR,
  script: DEFAULT_SCRIPT,
  provider: DEFAULT_PROVIDER,
  profilePatch: '',
};

// 启动超过这么久还连不上，就允许用户再点一次「启动 Strata」
const START_GIVEUP_MS = 10 * 60 * 1000;

// 已知模型名的友好显示（其余按原名显示）
const MODEL_LABELS = {
  'qwen4-35b-a3b-ud-q4_k_xl': 'Qwen4-35B-A3B (UD-Q4_K_XL)',
  'qwen3.8-flash-next-iq2_xs': 'Qwen3.8-Flash-Next IQ2_XS',
  'qwen3.8-flash-next-q2_0': 'Qwen3.8-Flash-Next Q2_0',
  'qwen3.8-flash-next-iq3_s': 'Qwen3.8-Flash-Next IQ3_S',
  'qwen3.8-flash-next-coder-iq1_m': 'Coder IQ1_M',
};

let launcherPid = null; // 启动脚本（cmd.exe）的进程号
let startedAt = 0; // 本次启动时间戳
let lastStartError = '';
let launcherScript = ''; // 本次启动用的脚本名（面板显示用）

// ---------------- 小工具 ----------------

function writeJson(res, code, obj) {
  let body;
  try {
    body = Buffer.from(JSON.stringify(obj), 'utf8');
  } catch (e) {
    body = Buffer.from('{"error":"serialize failed"}', 'utf8');
    code = 500;
  }
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
      if (s.length > 65536) req.destroy();
    });
    req.on('end', () => resolve(s));
    req.on('error', () => resolve(''));
  });
}

function errText(e) {
  if (!e) return String(e);
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return '请求超时';
  return String(e.message || e);
}

/** 服务端探测：绝不抛异常 */
async function probe(path, ms = 1500) {
  try {
    const r = await fetch(CFG.base + path, { signal: AbortSignal.timeout(ms) });
    if (!r.ok) {
      return { reachable: true, httpStatus: r.status, data: null };
    }
    return { reachable: true, httpStatus: r.status, data: await r.json() };
  } catch (e) {
    return { reachable: false, error: errText(e) };
  }
}

/** 调 Strata 的控制接口：Content-Type: application/json，且不带 Origin 头 */
async function control(path, ms = 15000) {
  try {
    const r = await fetch(CFG.base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(ms),
    });
    const text = await r.text();
    return { ok: r.ok, status: r.status, body: text.slice(0, 400) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** 跑一条命令并抓 stdout（不弹窗，超时即杀） */
function runCapture(cmd, args, ms = 4000) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) {
      resolve('');
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (e) {
        /* ignore */
      }
    }, ms);
    child.stdout.on('data', (c) => {
      out += c;
      if (out.length > 1_000_000) {
        try {
          child.kill();
        } catch (e) {
          /* ignore */
        }
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(out);
    });
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

/** 找出正在 LISTENING :8080 的进程号（不依赖是谁启动的 Strata） */
async function findListenerPids() {
  const out = await runCapture('netstat', ['-ano', '-p', 'tcp']);
  const pids = new Set();
  for (const raw of String(out).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes('LISTENING')) continue;
    const parts = line.split(/\s+/);
    // TCP  127.0.0.1:8080  0.0.0.0:0  LISTENING  12345
    if (parts.length < 5) continue;
    if (parts[3] !== 'LISTENING') continue;
    if (!parts[1].endsWith(':' + CFG.port)) continue;
    const pid = Number(parts[4]);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    if (pid === 4 || pid === process.pid) continue;
    pids.add(pid);
  }
  return [...pids];
}

function killTree(pid) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch (e) {
      resolve({ ok: false, pid, error: errText(e) });
      return;
    }
    child.on('error', () => resolve({ ok: false, pid, error: 'taskkill 无法启动' }));
    child.on('exit', (code) => resolve({ ok: code === 0, pid, code }));
  });
}

// ---------------- 可启动的模型清单 ----------------

function readTextSafe(p) {
  try {
    return readFileSync(p, 'utf8');
  } catch (e) {
    return '';
  }
}

/** 把 model_name 变成中文面板上好看的标签：Qwen4-35B-A3B (UD-Q4_K_XL) · 128K */
function labelFor(model, context) {
  const base = MODEL_LABELS[model] || model || '';
  const ctx = context ? Math.round(context / 1024) + 'K' : '';
  if (base && ctx) return base + ' · ' + ctx;
  return base || ctx || '';
}

/**
 * 扫描"实际安装目录"（见 activeDir：旧布局是安装目录本身，0.2.16+ 是它的 terminal 子目录）
 * 下的 run-*.bat，并从每个脚本引用的 strata-*.json 里读出
 * 模型名与上下文长度，组成面板下拉菜单的选项。
 * 默认脚本（CFG.script）排最前；其余按名字排序。
 */
function listModels() {
  const dir = activeDir();
  let files = [];
  try {
    files = readdirSync(dir);
  } catch (e) {
    return [];
  }
  const out = [];
  for (const name of files) {
    if (!/^run-.*\.bat$/i.test(name)) continue;
    const text = readTextSafe(join(dir, name));
    const m = text.match(/(strata-[A-Za-z0-9_.-]+\.json)/);
    let model = '';
    let context = null;
    let vision = null; // true=配置开了 --vision；false=明确没开；null=读不到配置
    if (m) {
      try {
        const cfg = JSON.parse(readTextSafe(join(dir, m[1])));
        model = typeof cfg.model_name === 'string' ? cfg.model_name : '';
        const args = Array.isArray(cfg.args) ? cfg.args : [];
        const i = args.indexOf('--max-context');
        if (i >= 0) context = Number(args[i + 1]) || null;
        vision = args.indexOf('--vision') >= 0;
      } catch (e) {
        /* 配置读不了就只显示脚本名 */
      }
    }
    out.push({ script: name, model, context, vision, label: labelFor(model, context) || name });
  }
  out.sort(function (a, b) {
    if (a.script === CFG.script) return -1;
    if (b.script === CFG.script) return 1;
    return a.script.localeCompare(b.script);
  });
  return out;
}

/** 只允许启动清单里真实存在的脚本（防路径注入），否则回落到默认 */
function resolveScript(wanted) {
  const scripts = listModels().map(function (m) {
    return m.script;
  });
  if (typeof wanted === 'string' && scripts.indexOf(wanted) >= 0) return wanted;
  if (scripts.indexOf(CFG.script) >= 0) return CFG.script;
  return scripts[0] || CFG.script;
}

// ---------------- DSH 声明值（只读真源） ----------------
//
// 面板要对照的"DSH 声明值"必须来自真源，不能在插件里另立一个常量顶替——
// 那只会造出第二个会脱节的东西。这里按三级来源只读解析：
//   1) config 里显式给的 dshProfilePatch 路径
//   2) 宿主发布的 profileContext 服务的 dir（DSH Desktop 这类宿主自己拥有
//      profile 的位置，不靠进程环境变量发布；launcher 的 dir 随 name 一起给，
//      不从 name 推导。dshmarket 与宿主代码自身都走这条路）
//   3) 环境变量 DSH_PROFILE_DIR，或 DSH_HOME/profiles/<DSH_PROFILE>（CLI/headless 宿主）
// 三级都拿不到就返回 source:'none'，面板显示「—」，绝不猜。
// 解析刻意不用通用 YAML 库：cordis.patch.yml 里有 `!!js` 标签，通用解析器会炸；
// 而且我们只需要 providers.<id>.models[] 与几处 provider/model 引用，定点扫行就够。

let declaredMemo = { key: '', value: null };
// 当前宿主 ctx（apply 时记下）。profileContext 服务可能晚于插件挂载才发布，
// 所以每次解析现查，不冻结快照。
let hostCtx = null;

function indentOf(s) {
  const m = s.match(/^(\s*)/);
  return m ? m[1].length : 0;
}

function isSkipLine(s) {
  return !s.trim() || /^\s*#/.test(s);
}

function unquote(v) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** profile 里 cordis.patch.yml 的绝对路径；定位不到返回 '' */
function profilePatchPath() {
  if (CFG.profilePatch) return CFG.profilePatch;
  // 宿主发布的 profileContext（DSH Desktop 等）：dir 是 launcher 自己拥有的
  // profile 目录，随 name 一起发布。每次现查——有的宿主在插件挂载后才发布它。
  // 形状不对（缺 dir / 非字符串）一律当没有，绝不拿 name 去拼路径。
  try {
    if (hostCtx && typeof hostCtx.get === 'function') {
      const pc = hostCtx.get('profileContext');
      const dir = pc && typeof pc.dir === 'string' ? pc.dir.trim() : '';
      if (dir) return join(dir, 'cordis.patch.yml');
    }
  } catch (e) {
    /* 服务查询炸了也当没有，走后面的环境变量兜底 */
  }
  const dir = process.env.DSH_PROFILE_DIR;
  if (dir) return join(dir, 'cordis.patch.yml');
  const home = process.env.DSH_HOME;
  const prof = process.env.DSH_PROFILE;
  if (home && prof) return join(home, 'profiles', prof, 'cordis.patch.yml');
  return '';
}

function blankDeclared(path, error) {
  return { source: path ? 'profile' : 'none', path: path || '', provider: CFG.provider, models: [], policies: [], refs: [], error: error || '' };
}

/** 从 models: 块里解析出每个条目的 id/name/contextWindow/maxTokens/input[] */
function parseModelEntries(lines, startIdx, blockIndent) {
  const out = [];
  let cur = null;
  let listKey = null; // 值为嵌套列表的键（目前只有 input）
  let itemIndent = -1;
  let skipIndent = -1; // 遇到不关心的嵌套映射就整段跳过，别把 compat/reasoningEfforts 混进条目
  for (let i = startIdx + 1; i < lines.length; i++) {
    const s = lines[i];
    if (isSkipLine(s)) continue;
    const n = indentOf(s);
    if (n <= blockIndent) break; // 离开 models 块
    if (skipIndent >= 0) {
      if (n > skipIndent) continue;
      skipIndent = -1;
    }
    const body = s.replace(/^\s+/, '');
    const dash = body.match(/^-\s*(.*)$/);
    if (dash && itemIndent < 0) itemIndent = n;
    if (dash && n === itemIndent) {
      // 新条目：`- id: strata` 或裸 `- value`
      const rest = dash[1];
      const kv = rest.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
      listKey = null;
      skipIndent = -1;
      if (kv) {
        cur = { id: '', name: '', contextWindow: null, maxTokens: null, input: [] };
        setModelField(cur, kv[1], kv[2]);
        out.push(cur);
      }
      continue;
    }
    if (!cur) continue;
    if (dash) {
      // 嵌套列表项（input 下面的 - text / - image）
      if (listKey && Array.isArray(cur[listKey])) cur[listKey].push(unquote(dash[1]));
      continue;
    }
    const kv = body.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!kv) continue;
    const val = kv[2].trim();
    if (val === '') {
      if (kv[1] === 'input') {
        listKey = 'input';
        skipIndent = -1;
      } else {
        // compat: / reasoningEfforts: 之类的嵌套映射——不是我们要的字段，整段跳过
        listKey = null;
        skipIndent = n;
      }
      continue;
    }
    listKey = null;
    skipIndent = -1;
    setModelField(cur, kv[1], val);
  }
  return out;
}

function setModelField(cur, key, rawVal) {
  if (key === 'input') {
    if (!Array.isArray(cur.input)) cur.input = [];
    const v = unquote(rawVal);
    if (v) cur.input.push(v);
    return;
  }
  if (key === 'contextWindow' || key === 'maxTokens') {
    const n = Number(rawVal);
    cur[key] = Number.isFinite(n) ? n : null;
    return;
  }
  cur[key] = unquote(rawVal);
}

/**
 * 扫出 profile 里所有「provider: <name>」及其后紧跟的 model 值。
 * 这是"改 id 会让谁失效"的判据：subagent allowedModels、两份 compaction modelPolicies、
 * agent-default-model 都长这样（有的带 `- `，有的是裸键，都要抓到）。
 */
function parseProviderRefs(lines, providerName) {
  const out = [];
  const re = new RegExp('^\\s*(-\\s+)?provider:\\s*' + providerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$');
  for (let i = 0; i < lines.length; i++) {
    if (isSkipLine(lines[i])) continue;
    if (!re.test(lines[i])) continue;
    const base = indentOf(lines[i]);
    const rec = { line: i + 1, model: '', headroomTokens: null, maxTokens: null };
    for (let j = i + 1; j < lines.length && j <= i + 8; j++) {
      if (isSkipLine(lines[j])) continue;
      // model 可能是更深一层的子键（`- provider:` 列表项），也可能是同缩进的兄弟键
      // （agent-default-model 的 config: 下就是 provider/model 平级）。用 >= 两种都收。
      if (indentOf(lines[j]) < base) break;
      const body = lines[j].replace(/^\s+/, '');
      // 撞上下一条 provider 记录就停，否则会把邻条的 model 算到本条头上
      if (/^(-\s+)?provider:\s/.test(body)) break;
      const kv = body.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
      if (!kv) continue;
      if (kv[1] === 'model') rec.model = unquote(kv[2]);
      else if (kv[1] === 'headroomTokens' || kv[1] === 'maxTokens') rec[kv[1]] = Number(kv[2]) || null;
    }
    out.push(rec);
  }
  return out;
}

/**
 * 读 DSH 声明值：按 mtime+size 缓存，文件没动就复用上次解析结果。
 * 导出只为单测能直接喂夹具；运行期由 /summary 调用。
 */
export function readDeclared() {
  const path = profilePatchPath();
  if (!path) {
    return blankDeclared('', '定位不到 profile 的 cordis.patch.yml：config 没给 dshProfilePatch，宿主没发布 profileContext.dir，DSH_PROFILE_DIR 与 DSH_HOME/DSH_PROFILE 也都没设');
  }
  let st;
  try {
    st = statSync(path);
  } catch (e) {
    return blankDeclared(path, '读不到 ' + path + '：' + (e && e.message ? e.message : String(e)));
  }
  const key = st.mtimeMs + ':' + st.size;
  if (declaredMemo.value && declaredMemo.key === key) return declaredMemo.value;

  const text = readTextSafe(path);
  if (!text) return blankDeclared(path, '文件为空或读不出内容：' + path);
  const lines = text.split(/\r?\n/);

  // providers: → <providerName>: → models:
  let pLine = -1;
  let pIndent = 0;
  for (let i = 0; i < lines.length; i++) {
    if (isSkipLine(lines[i])) continue;
    const m = lines[i].match(/^(\s*)providers:\s*$/);
    if (m) {
      pLine = i;
      pIndent = m[1].length;
      break;
    }
  }
  if (pLine < 0) return blankDeclared(path, '没找到 providers: 段');

  let provStart = -1;
  for (let i = pLine + 1; i < lines.length; i++) {
    if (isSkipLine(lines[i])) continue;
    if (indentOf(lines[i]) <= pIndent) break;
    const m = lines[i].match(/^\s*([A-Za-z0-9_.-]+):\s*$/);
    if (m && m[1] === CFG.provider) {
      provStart = i;
      break;
    }
  }
  if (provStart < 0) return blankDeclared(path, 'providers 下没有 ' + CFG.provider + ' 这一段');

  const provIndent = indentOf(lines[provStart]);
  let mIndent = -1;
  let mStart = -1;
  for (let i = provStart + 1; i < lines.length; i++) {
    if (isSkipLine(lines[i])) continue;
    if (indentOf(lines[i]) <= provIndent) break;
    const m = lines[i].match(/^\s*models:\s*$/);
    if (m) {
      mIndent = indentOf(lines[i]);
      mStart = i;
      break;
    }
  }
  if (mStart < 0) return blankDeclared(path, CFG.provider + ' 段下没有 models:');

  const models = parseModelEntries(lines, mStart, mIndent);
  const refs = parseProviderRefs(lines, CFG.provider);
  const policies = refs.map((r) => ({
    provider: CFG.provider,
    model: r.model,
    line: r.line,
    headroomTokens: r.headroomTokens,
    maxTokens: r.maxTokens,
  }));
  const value = {
    source: 'profile',
    path,
    provider: CFG.provider,
    models,
    policies,
    refs,
    error: models.length ? '' : 'models: 下没解析出条目（缩进或结构与预期不符）',
  };
  declaredMemo = { key, value };
  return value;
}

/** 压缩触发点：floor(min(ctx×0.8, ctx − reserved − headroom))，抄 compaction-basic/src/config.ts:172-194 */
function compactThreshold(ctx, reserved, headroom) {
  if (!Number.isFinite(ctx) || ctx <= 0) return null;
  const r = Number.isFinite(reserved) ? reserved : 0;
  if (!Number.isFinite(headroom)) return Math.floor(Math.min(ctx * COMPACTION_THRESHOLD_RATIO, ctx - r));
  const p = ctx - r - headroom;
  if (p <= 0) return null;
  return Math.floor(Math.min(ctx * COMPACTION_THRESHOLD_RATIO, p));
}

function fmtNum(n) {
  return Number.isFinite(n) ? Number(n).toLocaleString('en-US') : '—';
}

/**
 * 三列对照：DSH 声明 / 运行中 / 目标脚本。
 * 只读，不写任何配置；发现不一致只报红，怎么改由人决定。
 * 导出只为单测能直接喂夹具；运行期由 /summary 调用。
 */
export function buildCompare(declared, health, target) {
  const checks = [];
  const dm = declared.models && declared.models.length ? declared.models[0] : null;

  if (declared.error) {
    checks.push({ axis: 'DSH 声明', level: 'unknown', declared: '—', running: '—', target: '—', note: declared.error });
    return checks;
  }
  if (!dm) {
    checks.push({ axis: 'DSH 声明', level: 'unknown', declared: '—', running: '—', target: '—', note: '读到了 cordis.patch.yml，但没解析出 ' + CFG.provider + ' 的模型条目' });
    return checks;
  }

  const running = health && health.data ? health.data : null;
  const tgt = target || null;

  // 1) 模型 id：profile 里有若干处按 provider/model 写死引用，改了 id 它们会静默失效
  const refModels = [];
  for (const r of declared.refs) if (r.model && refModels.indexOf(r.model) < 0) refModels.push(r.model);
  const idOk = refModels.length === 1 && refModels[0] === dm.id;
  checks.push({
    axis: '模型 id',
    declared: dm.id || '—',
    running: '—',
    target: '—',
    level: idOk ? 'ok' : 'bad',
    note: idOk
      ? 'profile 里 ' + declared.refs.length + ' 处 provider/model 引用都对得上'
      : 'profile 里有 ' + declared.refs.length + ' 处引用指向 [' + refModels.join(', ') + ']，与声明的 id [' + (dm.id || '—') + '] 不一致：改过 id 会让这些策略/默认模型失效',
  });

  // 2) 上下文：声明值决定压缩触发点，运行值决定服务端什么时候硬拒
  const dCtx = Number.isFinite(dm.contextWindow) ? dm.contextWindow : null;
  const rCtx = running && Number.isFinite(Number(running.max_context)) ? Number(running.max_context) : null;
  const tCtx = tgt && Number.isFinite(tgt.context) ? tgt.context : null;
  const reserved = Number.isFinite(dm.maxTokens) ? dm.maxTokens : null;
  const pol = (declared.policies || []).find((p) => p.model === dm.id) || null;
  // headroomTokens 在 modelPolicies 里；本次只扫了 provider/model 引用，读不到就不编数字
  const headroom = pol && Number.isFinite(pol.headroomTokens) ? pol.headroomTokens : null;
  const dThr = compactThreshold(dCtx, reserved, headroom);
  let ctxLevel = 'unknown';
  let ctxNote = '';
  if (dCtx === null) {
    ctxNote = '声明里没读到 contextWindow';
  } else if (rCtx === null) {
    ctxNote = '服务未加载，拿不到运行值';
  } else if (dCtx > rCtx) {
    ctxLevel = 'bad';
    ctxNote =
      'DSH 声明 ' + fmtNum(dCtx) + '、服务端只有 ' + fmtNum(rCtx) + '：' +
      (dThr === null ? 'DSH 的压缩触发点高于服务端上限，' : 'DSH 约在 ' + fmtNum(dThr) + ' 才压缩，服务端 ' + fmtNum(rCtx) + ' 就拒，') +
      '长会话会先吃一次被拒的请求再强制压缩';
  } else if (dCtx < rCtx) {
    ctxLevel = 'warn';
    ctxNote =
      'DSH 声明 ' + fmtNum(dCtx) + '、服务端能到 ' + fmtNum(rCtx) + '：偏保守，' +
      (dThr === null ? '压缩会比必要的早，' : '压缩约在 ' + fmtNum(dThr) + ' 触发，') +
      '少用 ' + fmtNum(rCtx - dCtx) + ' token 窗口。不影响正确性';
  } else {
    ctxLevel = 'ok';
    ctxNote = '一致' + (dThr === null ? '' : '（压缩约在 ' + fmtNum(dThr) + ' 触发）');
  }
  checks.push({ axis: '上下文', declared: dCtx === null ? '—' : String(dCtx), running: rCtx === null ? '—' : String(rCtx), target: tCtx === null ? '—' : String(tCtx), level: ctxLevel, note: ctxNote });

  // 3) 模型身份：跑着的和默认脚本指的是不是同一个
  const rModel = running && typeof running.model === 'string' ? running.model : null;
  const tModel = tgt && tgt.model ? tgt.model : null;
  let modelLevel = 'unknown';
  let modelNote = '';
  if (!rModel) {
    modelNote = '服务未加载';
  } else if (!tModel) {
    modelNote = '读不到目标脚本的模型名';
  } else if (rModel === tModel) {
    modelLevel = 'ok';
    modelNote = '跑着的就是默认脚本那个';
  } else {
    modelLevel = 'warn';
    modelNote = '跑着 ' + rModel + '，默认脚本是 ' + tModel + '：换了模型，声明值要跟着看';
  }
  checks.push({ axis: '模型', declared: '—', running: rModel || '—', target: tModel || '—', level: modelLevel, note: modelNote });

  // 4) 读图：声明里没有 image，图片会被降级成占位；声明有而服务端没开，请求直接硬失败
  const dImg = Array.isArray(dm.input) && dm.input.indexOf('image') >= 0;
  const rImg = !!(running && running.images);
  const tImg = tgt ? tgt.vision : null;
  let imgLevel = 'ok';
  let imgNote = '';
  if (!running) {
    imgLevel = 'unknown';
    imgNote = '服务未加载';
  } else if (dImg && !rImg) {
    imgLevel = 'bad';
    imgNote = 'DSH 声明能收图，服务端这次没开 --vision：图片请求会硬失败';
  } else if (!dImg && rImg) {
    imgLevel = 'warn';
    imgNote = '服务端能读图，但 DSH 声明里没有 image：图片会被降级成占位符';
  } else {
    imgNote = dImg ? '两边都能读图' : '两边都不读图';
  }
  checks.push({
    axis: '读图',
    declared: dImg ? 'image' : '仅文本',
    running: running ? (rImg ? 'image' : '仅文本') : '—',
    target: tImg === null || tImg === undefined ? '—' : tImg ? 'image' : '仅文本',
    level: imgLevel,
    note: imgNote,
  });

  return checks;
}

/** 默认脚本对应的那条清单项（对照表的"目标脚本"列） */
function defaultModelEntry() {
  const want = resolveScript(CFG.script);
  const list = listModels();
  for (const m of list) if (m.script === want) return m;
  return list[0] || null;
}

// ---------------- 启动 / 停止 ----------------

function startStrata(script) {
  const bat = resolveScript(script);
  if (launcherPid) {
    return { state: 'starting', pid: launcherPid, startedAt, script: launcherScript, note: 'already starting' };
  }
  let child;
  try {
    child = spawn(process.env.ComSpec || 'cmd.exe', ['/c', bat], {
      cwd: activeDir(), // run-*.bat 就在这一层；0.2.16+ 只有 terminal\ 里有它
      detached: true, // 脱离 DSH 进程组：DSH 重载/重启插件也不影响它
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (e) {
    lastStartError = errText(e);
    return { state: 'error', error: lastStartError, script: bat };
  }
  if (!child) {
    lastStartError = 'spawn 返回空';
    return { state: 'error', error: lastStartError, script: bat };
  }
  child.on('error', (e) => {
    lastStartError = errText(e);
  });
  child.unref();
  launcherPid = child.pid || null;
  startedAt = Date.now();
  launcherScript = bat;
  lastStartError = '';
  return { state: 'starting', pid: launcherPid, startedAt, script: bat };
}

async function stopStrata() {
  const targets = new Set();
  if (launcherPid) targets.add(launcherPid);
  for (const pid of await findListenerPids()) targets.add(pid);
  targets.delete(0);
  targets.delete(process.pid);

  const killed = [];
  const failed = [];
  for (const pid of targets) {
    const r = await killTree(pid);
    if (r.ok) killed.push(pid);
    else failed.push(r);
  }

  // taskkill 的退出码不可靠（进程已消失时会返回非 0），以“端口是否还在监听”为准
  let remaining = await findListenerPids();
  for (let round = 0; round < 2 && remaining.length; round++) {
    await new Promise((r) => setTimeout(r, 900));
    for (const pid of remaining) {
      const r = await killTree(pid);
      if (r.ok) killed.push(pid);
    }
    remaining = await findListenerPids();
  }

  launcherPid = null;
  startedAt = 0;
  launcherScript = '';
  return {
    state: 'stopped',
    portFree: remaining.length === 0,
    stillListening: remaining,
    killed: [...new Set(killed)],
    failed,
    attempted: [...targets],
  };
}

/** 引擎正忙时 /unload 会返回 409 {"status":"busy"}，重试几次 */
async function unloadWithRetry(attempts = 8, gapMs = 1200) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    last = await control('/unload', 8000);
    if (last.ok) return { ...last, attempts: i + 1 };
    if (last.status !== 409) return { ...last, attempts: i + 1 };
    await new Promise((r) => setTimeout(r, gapMs));
  }
  return { ...last, attempts, busy: true };
}

function launcherInfo() {
  if (launcherPid && startedAt && Date.now() - startedAt > START_GIVEUP_MS) {
    // 启动太久还没起来：放开，允许用户重新点「启动 Strata」
    launcherPid = null;
    startedAt = 0;
  }
  return {
    pid: launcherPid,
    starting: !!launcherPid,
    startingForS: startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0,
    script: launcherScript,
    lastStartError,
  };
}

// ---------------- 精简 /metrics（原始约 12 KB，面板只要这些）----------------

function trimMetrics(m) {
  if (!m || typeof m !== 'object') return null;
  const history = {};
  if (m.history && typeof m.history === 'object') {
    for (const k of ['gpu_util', 'tok_s', 'gpu_mem_used', 'cpu']) {
      if (Array.isArray(m.history[k])) history[k] = m.history[k].slice(-40);
    }
  }
  return {
    engine: m.engine || null,
    live: m.live || null,
    hardware: m.hardware || null,
    hardware_static: m.hardware_static || null,
    totals: m.totals || null,
    requests_kept: m.requests_kept ?? null,
    time: m.time ?? null,
    history,
  };
}

// ---------------- 路由 ----------------

/** 把 profile 里的 config 合并进 CFG；空串/空白都回落到默认值 */
function applyConfig(config) {
  const c = config && typeof config === 'object' ? config : {};
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  const base = str(c.strataBase) || DEFAULT_BASE;
  let port = 8080;
  try {
    const u = new URL(base);
    port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch (e) {
    port = 8080;
  }
  CFG = {
    base: base.replace(/\/+$/, ''),
    port,
    dir: str(c.strataDir) || DEFAULT_DIR,
    script: str(c.defaultScript), // 显式留空 = 用清单里第一个
    provider: str(c.dshProvider) || DEFAULT_PROVIDER,
    profilePatch: str(c.dshProfilePatch),
  };
  declaredMemo = { key: '', value: null }; // 换了 provider/路径就重新解析
}

export function apply(ctx, config) {
  applyConfig(config);
  hostCtx = ctx; // profileContext 服务查询用；重载时会拿到新的 ctx
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: PREFIX,
        handler: async (req, res) => {
          const url = new URL(req.url || '/', 'http://dsh.local');
          const action = url.pathname.slice(PREFIX.length) || '/';

          // ---- 面板每 2 秒轮询这里 ----
          if (action === '/summary' && req.method === 'GET') {
            let launcher = launcherInfo();
            const health = await probe('/health');
            // 声明值来自本机文件，和 Strata 在不在线无关；停着的时候照样能对照
            const declared = readDeclared();
            const target = defaultModelEntry();
            if (!health.reachable || !health.data) {
              writeJson(res, 200, {
                reachable: false,
                launcher,
                dir: activeDir(),
                base: CFG.base,
                declared,
                compare: buildCompare(declared, null, target),
              });
              return;
            }
            // 服务已经起来了：启动器只是还挂着的 cmd.exe，不再算“正在启动”
            if (health.data.loaded) {
              launcher = { pid: launcherPid, starting: false, startingForS: 0, lastStartError };
            }
            const metrics = await probe('/metrics', 2500);
            writeJson(res, 200, {
              reachable: true,
              dir: activeDir(),
              base: CFG.base,
              loaded: !!health.data.loaded,
              model: health.data.model ?? null,
              maxContext: health.data.max_context ?? null,
              images: !!health.data.images,
              service: health.data.service ?? null,
              metrics: trimMetrics(metrics.data),
              metricsOk: metrics.reachable,
              launcher,
              declared,
              compare: buildCompare(declared, health, target),
            });
            return;
          }

          // ---- 可启动的模型清单（面板下拉菜单）----
          if (action === '/models' && req.method === 'GET') {
            writeJson(res, 200, { models: listModels(), default: resolveScript(CFG.script), dir: activeDir(), base: CFG.base });
            return;
          }

          // ---- 启动：连不上就开进程；连得上但没加载模型就 /load ----
          if (action === '/start' && req.method === 'POST') {
            const raw = await readBody(req);
            let wanted = '';
            try {
              const j = JSON.parse(raw || '{}');
              if (j && typeof j.script === 'string') wanted = j.script;
            } catch (e) {
              /* 空 body 或非 JSON：用默认脚本 */
            }
            const health = await probe('/health');
            if (!health.reachable || !health.data) {
              writeJson(res, 200, startStrata(wanted));
              return;
            }
            if (!health.data.loaded) {
              // Strata 的 /load 会阻塞到模型真正载入（1~3 分钟）才回响应：
              // 这里只负责把请求发出去，不等它返回，面板靠轮询 /health 自己翻到「运行中」
              control('/load', 180000).catch(() => {});
              writeJson(res, 200, { state: 'loading', ok: true, note: '已发送加载请求，模型载入约需 1~3 分钟' });
              return;
            }
            writeJson(res, 200, { state: 'running' });
            return;
          }

          // ---- 卸载模型：服务留着，显存/内存释放 ----
          if (action === '/unload' && req.method === 'POST') {
            await readBody(req);
            writeJson(res, 200, await unloadWithRetry());
            return;
          }

          // ---- 加载模型 ----
          if (action === '/load' && req.method === 'POST') {
            await readBody(req);
            control('/load', 180000).catch(() => {});
            writeJson(res, 200, { state: 'loading', ok: true, note: '已发送加载请求，模型载入约需 1~3 分钟' });
            return;
          }

          // ---- 停止整个服务 ----
          if (action === '/stop' && req.method === 'POST') {
            await readBody(req);
            await control('/unload', 5000);
            const r = await stopStrata();
            writeJson(res, 200, r);
            return;
          }

          if (action === '/pids' && req.method === 'GET') {
            writeJson(res, 200, { launcher: launcherInfo(), listeners: await findListenerPids() });
            return;
          }

          writeJson(res, 404, { error: 'unknown action' });
        },
      }),
    'strata-monitor: /strata-monitor/api routes',
  );
}
