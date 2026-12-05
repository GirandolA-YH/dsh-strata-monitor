// 验证 strata-monitor 的布局感知目录解析（不依赖 DSH 宿主）
// 用法：node test-plugin-models.mjs
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';

const MOD = 'file:///E:/DshWorkspace/strata-monitor/lib/index.js';

async function loadPlugin(config) {
  const { apply, Config } = await import(MOD + '?t=' + Date.now());
  let handler = null;
  const ctx = {
    effect(fn) { fn(); },
    webServer: { register(desc) { handler = desc.handler; return () => {}; } },
  };
  // 模拟 DSH：profile 里的 config 先过 schema，默认值（含 DEFAULT_SCRIPT）由此补上
  apply(ctx, Config(config));
  return (urlPath) => new Promise((resolve) => {
    let body = '';
    const res = { writeHead() {}, end(b) { body = String(b); resolve(body); } };
    const req = { url: urlPath, method: 'GET', on() {} };
    Promise.resolve(handler(req, res)).catch((e) => resolve('ERR ' + e.message));
  });
}

let fail = 0;
function check(name, cond, detail) {
  console.log((cond ? '  ok   ' : '  FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!cond) fail++;
}

// ---- 1) 新布局（0.2.16+）：配置目录 = D:\Strata，实际层在 D:\Strata\terminal ----
{
  const call = await loadPlugin({ strataDir: 'D:\\Strata' });
  const j = JSON.parse(await call('/strata-monitor/api/models'));
  console.log('[1] 新布局 dir=' + j.dir + ' models=' + j.models.map((m) => m.script).join(','));
  check('识别到 terminal 子目录', /terminal$/i.test(j.dir), j.dir);
  check('扫到 run-*.bat 清单', j.models.length >= 1, 'got ' + j.models.length);
  check('默认脚本是 qwen4', j.default === 'run-qwen4-35b-a3b-ud-q4_k_xl.bat', j.default);
  check('清单含 Qwen4 脚本', j.models.some((m) => m.script === 'run-qwen4-35b-a3b-ud-q4_k_xl.bat'));
  check('模型名从配置读出', j.models.some((m) => /qwen4-35b-a3b-ud-q4_k_xl/.test(m.model)));
}

// ---- 2) 旧布局：配置目录本身就是放 run-*.bat 的那层 ----
const tmp = 'E:\\DshWorkspace\\_tmp\\strata-old-layout';
{
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(tmp + '\\run-legacy.bat', '"D:\\x\\.venv\\Scripts\\python.exe" serve.py --config "D:\\x\\strata-legacy.json"\r\n');
  writeFileSync(tmp + '\\strata-legacy.json', JSON.stringify({ model_name: 'legacy-model', args: ['--max-context', '32768'] }));
  const call = await loadPlugin({ strataDir: tmp });
  const j = JSON.parse(await call('/strata-monitor/api/models'));
  console.log('[2] 旧布局 dir=' + j.dir + ' models=' + j.models.map((m) => m.script + '/' + m.model + '/' + m.context).join(','));
  check('不额外套 terminal', j.dir === tmp, j.dir);
  check('扫到 1 个旧脚本', j.models.length === 1);
  check('context 从 --max-context 读出', j.models[0] && j.models[0].context === 32768, String(j.models[0] && j.models[0].context));
}

// ---- 3) 目录不存在：不崩、不乱猜，返回空清单 ----
{
  const call = await loadPlugin({ strataDir: 'D:\\no-such-strata-dir' });
  const j = JSON.parse(await call('/strata-monitor/api/models'));
  console.log('[3] 不存在 dir=' + j.dir + ' models=' + j.models.length);
  check('原样返回配置目录', j.dir === 'D:\\no-such-strata-dir', j.dir);
  check('清单为空而非抛错', Array.isArray(j.models) && j.models.length === 0);
}

rmSync(tmp, { recursive: true, force: true });
console.log(fail === 0 ? '\nALL PASS' : '\n' + fail + ' FAILED');
process.exit(fail === 0 ? 0 : 1);
