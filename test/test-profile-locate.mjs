// 验证「声明值」的 profile 定位三级解析链（不依赖 DSH 宿主、不依赖 Strata 在线）：
//   1) config 显式 dshProfilePatch 最高优先
//   2) 宿主 profileContext 服务的 dir（DSH Desktop 不靠进程环境变量发布 profile 位置）
//   3) 环境变量 DSH_PROFILE_DIR / DSH_HOME+DSH_PROFILE 兜底
// 全部用夹具文件驱动。用法：node test/test-profile-locate.mjs
import { mkdirSync, writeFileSync } from 'node:fs';

const MOD = 'file:///E:/DshWorkspace/strata-monitor/lib/index.js';
// 夹具写在带时间戳的目录里，测试不做任何删除（本机规矩：删除一律走回收站）
const TMP = 'E:\\DshWorkspace\\_tmp\\smx-locate-' + Date.now();
let seq = 0;

let fail = 0;
function check(name, cond, detail) {
  console.log((cond ? '  ok   ' : '  FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!cond) fail++;
}

/** 载入一份全新的插件实例（缓存击穿）。ctxGet 为 null 时 fake ctx 不带 get 方法 */
async function loadPlugin(config, ctxGet) {
  const mod = await import(MOD + '?t=' + Date.now() + Math.random());
  const ctx = {
    effect(fn) { fn(); },
    webServer: { register() { return () => {}; } },
  };
  if (ctxGet) ctx.get = ctxGet;
  mod.apply(ctx, mod.Config(config));
  return mod;
}

/** 一个最小但结构真实的 cordis.patch.yml（providers.strata + 1 个模型条目） */
function profileYaml() {
  return [
    '    providers:',
    '      strata:',
    '        displayName: Strata (local)',
    '        models:',
    '          - id: strata',
    '            name: fixture',
    '            contextWindow: 262144',
    '            maxTokens: 16384',
    '            input:',
    '              - text',
    '              - image',
    '',
  ].join('\n');
}

function writeProfileDir(name) {
  const dir = TMP + '\\' + (++seq) + '-' + name;
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + '\\cordis.patch.yml', profileYaml(), 'utf8');
  return dir;
}

// 隔离环境变量：测试进程可能从外层继承 DSH_*，逐项存档后按需改写
const ENV_KEYS = ['DSH_PROFILE_DIR', 'DSH_HOME', 'DSH_PROFILE'];
const envSaved = {};
for (const k of ENV_KEYS) { envSaved[k] = process.env[k]; delete process.env[k]; }

try {
  // ---- 1) profileContext 服务在场：直接用它的 dir ----
  {
    const dir = writeProfileDir('pc');
    const api = await loadPlugin({}, (name) => (name === 'profileContext' ? { name: 'desktop', dir } : undefined));
    const d = api.readDeclared();
    check('[1] profileContext.dir 定位成功', d.source === 'profile' && !d.error, d.error || d.path);
    check('[1] 路径指向该 dir 下的 cordis.patch.yml', d.path === dir + '\\cordis.patch.yml', d.path);
  }

  // ---- 2) profileContext 晚发布：先查不到，服务出现后下一次就查到（现查不冻结） ----
  {
    const dir = writeProfileDir('late');
    let published = null;
    const api = await loadPlugin({}, (name) => (name === 'profileContext' ? published : undefined));
    const before = api.readDeclared();
    check('[2] 服务未发布时 source=none', before.source === 'none', before.source);
    published = { name: 'desktop', dir };
    const after = api.readDeclared();
    check('[2] 服务出现后立刻定位到', after.source === 'profile' && !after.error, after.error || after.path);
  }

  // ---- 3) profileContext 形状不对（缺 dir / dir 为空）：不拼路径，落到兜底 ----
  {
    const api = await loadPlugin({}, (name) => (name === 'profileContext' ? { name: 'desktop' } : undefined));
    const d = api.readDeclared();
    check('[3] 缺 dir 时不猜、source=none', d.source === 'none', d.source);
    const api2 = await loadPlugin({}, (name) => (name === 'profileContext' ? { name: 'desktop', dir: '   ' } : undefined));
    const d2 = api2.readDeclared();
    check('[3] dir 全空白时不猜、source=none', d2.source === 'none', d2.source);
  }

  // ---- 4) config 显式路径最高优先：profileContext 在场也不抢 ----
  {
    const dir = writeProfileDir('cfg-win');
    const decoy = writeProfileDir('cfg-decoy'); // profileContext 指向别处
    const p = dir + '\\cordis.patch.yml';
    writeFileSync(p, profileYaml().replace('contextWindow: 262144', 'contextWindow: 131072'), 'utf8');
    const api = await loadPlugin({ dshProfilePatch: p }, (name) => (name === 'profileContext' ? { name: 'desktop', dir: decoy } : undefined));
    const d = api.readDeclared();
    check('[4] config 路径优先于 profileContext', d.source === 'profile' && d.path === p, d.path);
    check('[4] 解析的是 config 指向的文件（131072）', d.models.length === 1 && d.models[0].contextWindow === 131072,
      JSON.stringify(d.models[0] && d.models[0].contextWindow));
  }

  // ---- 5) 无服务时回落环境变量 DSH_PROFILE_DIR ----
  {
    const dir = writeProfileDir('env');
    process.env.DSH_PROFILE_DIR = dir;
    const api = await loadPlugin({}); // fake ctx 不带 get
    const d = api.readDeclared();
    check('[5] DSH_PROFILE_DIR 兜底成功', d.source === 'profile' && d.path === dir + '\\cordis.patch.yml', d.error || d.path);
    delete process.env.DSH_PROFILE_DIR;
  }

  // ---- 6) 无服务且无环境变量：source=none，报错文案列全三级来源 ----
  {
    const api = await loadPlugin({});
    const d = api.readDeclared();
    check('[6] 三级都拿不到时 source=none', d.source === 'none', d.source);
    check('[6] 报错文案提到 profileContext 与环境变量', /profileContext/.test(d.error) && /DSH_PROFILE_DIR/.test(d.error), d.error);
  }

  // ---- 7) 老 ctx 兼容：没有 get 方法的宿主 ctx 不炸，走环境变量 ----
  {
    const dir = writeProfileDir('noget');
    process.env.DSH_PROFILE_DIR = dir;
    const api = await loadPlugin({}); // ctx 无 get
    let threw = false;
    let d = null;
    try { d = api.readDeclared(); } catch (e) { threw = true; }
    check('[7] ctx 无 get 时不抛异常', !threw);
    check('[7] 仍能用环境变量定位', d && d.source === 'profile', d && (d.error || d.path));
    delete process.env.DSH_PROFILE_DIR;
  }
} finally {
  for (const k of ENV_KEYS) {
    if (envSaved[k] === undefined) delete process.env[k];
    else process.env[k] = envSaved[k];
  }
}

console.log(fail ? `\n${fail} 项失败` : '\n全部通过');
process.exit(fail ? 1 : 0);