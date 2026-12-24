#!/usr/bin/env node
/**
 * 上游覆盖门禁（tests + routes）：
 *  - 对比 coverage-manifest.json 中的上游测试/路由快照与当前上游仓库；
 *    上游新增/删除/修改任何测试文件或路由时直接失败，强制同步覆盖映射。
 *  - 校验每个上游测试文件都映射到本地测试（targets）或明确架构例外（exception）。
 *  - 校验每条上游路由都映射到本地路由文件 + 实际注册的 method/path，或明确例外。
 *
 * 默认在 check.mjs 里和 golden 差分一起执行；也可单独运行：
 *   node scripts/parity/coverage.mjs --upstream-dir .parity/upstream
 * 更新上游快照（仅开发者在确认已补齐覆盖/映射后手动执行）：
 *   node scripts/parity/coverage.mjs --upstream-dir .parity/upstream --refresh-snapshot
 */
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANIFEST_PATH = path.join(ROOT, 'scripts', 'parity', 'coverage-manifest.json');

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function walk(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractTestFunctions(text) {
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^[ \t]*(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(/.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

function countAsserts(text) {
  return text.split(/\r?\n/).filter((line) => /^\s+assert\s+/.test(line)).length;
}

function extractUpstreamTestFiles(upstreamDir) {
  const testsDir = path.join(upstreamDir, 'tests');
  const files = fs.existsSync(testsDir)
    ? fs.readdirSync(testsDir).filter((name) => /^test_.*\.py$/.test(name)).sort()
    : [];
  const snapshot = {};
  for (const name of files) {
    const text = fs.readFileSync(path.join(testsDir, name), 'utf8').replace(/\r\n/g, '\n');
    snapshot[name] = {
      sha256: sha256(text),
      functions: extractTestFunctions(text),
      asserts: countAsserts(text),
    };
  }
  return snapshot;
}

function extractUpstreamRoutes(upstreamDir) {
  const srcDir = path.join(upstreamDir, 'src');
  const pyFiles = [];
  for (const f of walk(path.join(srcDir, 'routers'), (f) => f.endsWith('.py'))) pyFiles.push(f);
  const mainPy = path.join(srcDir, 'main.py');
  if (fs.existsSync(mainPy)) pyFiles.push(mainPy);
  pyFiles.sort();

  const routes = [];
  for (const file of pyFiles) {
    const rel = toPosix(path.relative(upstreamDir, file));
    const text = fs.readFileSync(file, 'utf8');
    const prefixMatch = /APIRouter\(\s*prefix\s*=\s*["']([^"']*)["']/.exec(text);
    const prefix = prefixMatch ? prefixMatch[1] : '';
    const re = /@(?:router|app)\.(get|post|put|patch|delete|websocket)\(\s*["']([^"']*)["']/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const method = m[1].toUpperCase();
      let routePath = m[2];
      if (prefix) {
        const left = prefix.replace(/\/+$/, '');
        const right = routePath.replace(/^\/+/, '');
        routePath = right ? `${left}/${right}` : (left || '/');
      }
      routes.push({ file: rel, method, path: routePath || '/' });
    }
  }
  routes.sort((a, b) => `${a.file}|${a.method} ${a.path}`.localeCompare(`${b.file}|${b.method} ${b.path}`));
  return routes;
}

function extractLocalRoutes() {
  const files = [
    ...walk(path.join(ROOT, 'src', 'routes'), (f) => f.endsWith('.ts')),
    path.join(ROOT, 'src', 'index.ts'),
  ].filter((f) => fs.existsSync(f)).sort();
  const routes = [];
  for (const file of files) {
    const rel = toPosix(path.relative(ROOT, file));
    const text = fs.readFileSync(file, 'utf8');
    const re = /\.(get|post|put|patch|delete|all)\(\s*['"`]([^'"`]+)['"`]/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = m[2];
      if (!raw.startsWith('/') && raw !== '*') continue;
      routes.push({ file: rel, method: m[1].toUpperCase(), path: raw });
    }
  }
  return routes;
}

function routeKey(route) {
  return `${route.file}::${route.method} ${route.path}`;
}

function normalizeRoutePath(p) {
  let out = String(p)
    // FastAPI path converter（{full_path:path}）对应通配段，不能与普通 :id 参数混同
    .replace(/\{[^}]*:path\}/g, ':*')
    .replace(/\{[^}]+\}/g, ':p')
    .replace(/:[A-Za-z0-9_]+/g, ':p')
    .replace(/(^|\/)\*/g, '$1:*')
    .replace(/\/+/g, '/');
  if (out.length > 1) out = out.replace(/\/+$/, '');
  if (!out.startsWith('/')) out = `/${out}`;
  return out;
}

/**
 * 初始化覆盖清单（仅用于首次建立基线或脚本演进；CI 检查不会调用）。
 * 返回 { manifest, problems }。
 */
export function buildCoverageManifest(upstreamDir, existingManifest = null) {
  const testSnapshot = extractUpstreamTestFiles(upstreamDir);
  const routes = extractUpstreamRoutes(upstreamDir);
  const localRoutes = extractLocalRoutes();
  const manifest = existingManifest ?? {
    version: 1,
    upstream: { tests: {}, routes: [] },
    testCoverage: {},
    routeCoverage: {},
  };
  manifest.upstream = { tests: testSnapshot, routes };

  const problems = [];
  // 测试映射：保留已有项；缺失项列出，由开发者补全。
  for (const name of Object.keys(testSnapshot)) {
    if (!manifest.testCoverage[name]) {
      problems.push(`缺少测试覆盖映射: ${name}`);
    }
  }
  for (const name of Object.keys(manifest.testCoverage)) {
    if (!testSnapshot[name]) problems.push(`覆盖清单引用了不存在的上游测试文件: ${name}`);
  }

  // 路由映射：对精确 method+normalized path 命中的路由自动补全（同一路由多候选时优先同源文件）。
  const byNorm = new Map();
  for (const r of localRoutes) {
    const key = `${r.method} ${normalizeRoutePath(r.path)}`;
    if (!byNorm.has(key)) byNorm.set(key, []);
    byNorm.get(key).push(r);
  }
  for (const r of routes) {
    const key = routeKey(r);
    if (manifest.routeCoverage[key]) continue;
    const upstreamMethod = r.method === 'WEBSOCKET' ? 'GET' : r.method;
    const candidates = byNorm.get(`${upstreamMethod} ${normalizeRoutePath(r.path)}`) ?? [];
    if (candidates.length === 1) {
      const c = candidates[0];
      manifest.routeCoverage[key] = { target: c.file, local_method: c.method, local_path: c.path };
    } else if (candidates.length > 1) {
      problems.push(`路由映射有多个本地候选，需要手工指定: ${key} -> ${candidates.map((c) => `${c.file} ${c.method} ${c.path}`).join(' | ')}`);
    } else {
      problems.push(`缺少路由覆盖映射: ${key}`);
    }
  }
  for (const key of Object.keys(manifest.routeCoverage)) {
    if (!routes.some((r) => routeKey(r) === key)) {
      // 上游删改路由后旧映射不再适用，提醒清理。
      problems.push(`路由覆盖清单引用了不存在的上游路由: ${key}`);
    }
  }
  return { manifest, problems };
}

export function verifyCoverage(upstreamDir, manifestPath = MANIFEST_PATH) {
  const errors = [];
  const info = {
    manifestPath,
    upstreamDir,
    testFiles: 0,
    routeCount: 0,
    coveredTests: 0,
    exceptionTests: 0,
    coveredRoutes: 0,
    exceptionRoutes: 0,
    testTargetFiles: [],
    routeTargetFiles: [],
  };
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, errors: [`覆盖清单不存在: ${manifestPath}`], info };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`覆盖清单不是合法 JSON: ${err.message}`], info };
  }
  if (!fs.existsSync(upstreamDir)) {
    return { ok: false, errors: [`上游目录不存在，无法校验覆盖: ${upstreamDir}`], info };
  }

  const currentTests = extractUpstreamTestFiles(upstreamDir);
  const currentRoutes = extractUpstreamRoutes(upstreamDir);
  const localRoutes = extractLocalRoutes();
  const localRouteKeys = new Set(localRoutes.map((r) => `${r.file}::${r.method} ${r.path}`));
  info.testFiles = Object.keys(currentTests).length;
  info.routeCount = currentRoutes.length;

  const snapTests = manifest.upstream?.tests ?? {};
  const snapRoutes = manifest.upstream?.routes ?? [];

  // 1) 上游测试快照变化检测
  for (const [name, cur] of Object.entries(currentTests)) {
    const old = snapTests[name];
    if (!old) {
      errors.push(`上游新增测试文件: ${name}（请补充本地测试/差分覆盖并更新 coverage-manifest.json）`);
      continue;
    }
    if (old.sha256 !== cur.sha256) {
      const oldFns = new Set(old.functions ?? []);
      const curFns = new Set(cur.functions ?? []);
      const added = [...curFns].filter((x) => !oldFns.has(x));
      const removed = [...oldFns].filter((x) => !curFns.has(x));
      const detail = [
        added.length ? `新增用例: ${added.join(', ')}` : '',
        removed.length ? `删除用例: ${removed.join(', ')}` : '',
        `断言数: ${old.asserts} -> ${cur.asserts}`,
      ].filter(Boolean).join('；');
      errors.push(`上游测试文件发生变化: ${name}（${detail}）；请复刻/确认本地覆盖后更新 coverage-manifest.json`);
    } else {
      const oldFns = old.functions ?? [];
      const curFns = cur.functions ?? [];
      if (oldFns.join('\n') !== curFns.join('\n')) {
        errors.push(`上游测试函数列表变化: ${name}`);
      }
    }
  }
  for (const name of Object.keys(snapTests)) {
    if (!currentTests[name]) {
      errors.push(`上游测试文件已删除或改名: ${name}（请同步更新 coverage-manifest.json）`);
    }
  }

  // 2) 上游路由快照变化检测
  const curRouteKeys = new Set(currentRoutes.map(routeKey));
  const snapRouteKeys = new Set(snapRoutes.map(routeKey));
  for (const r of currentRoutes) {
    if (!snapRouteKeys.has(routeKey(r))) {
      errors.push(`上游新增/变更路由: ${routeKey(r)}（请确认本地实现并更新 coverage-manifest.json）`);
    }
  }
  for (const r of snapRoutes) {
    if (!curRouteKeys.has(routeKey(r))) {
      errors.push(`上游路由已删除或改名: ${routeKey(r)}（请同步更新 coverage-manifest.json）`);
    }
  }

  // 3) 测试覆盖映射完整性 + 目标存在性
  const testTargets = new Set();
  const routeTargets = new Set();
  const testCoverage = manifest.testCoverage ?? {};
  for (const name of Object.keys(currentTests)) {
    const entry = testCoverage[name];
    if (!entry) {
      errors.push(`测试未映射覆盖: ${name}`);
      continue;
    }
    const targets = Array.isArray(entry.targets) ? entry.targets : [];
    const exception = typeof entry.exception === 'string' ? entry.exception.trim() : '';
    if (targets.length === 0 && !exception) {
      errors.push(`测试覆盖映射既没有 targets 也没有 exception: ${name}`);
      continue;
    }
    let hasTarget = false;
    for (const rel of targets) {
      testTargets.add(toPosix(rel));
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs)) {
        errors.push(`${name} 映射的本地测试不存在: ${rel}`);
        continue;
      }
      const text = fs.readFileSync(abs, 'utf8');
      if (!/\b(?:it|test)\s*\(/.test(text)) {
        errors.push(`${name} 映射的本地文件没有测试用例: ${rel}`);
        continue;
      }
      hasTarget = true;
    }
    if (hasTarget) info.coveredTests += 1;
    if (exception) info.exceptionTests += 1;
  }
  for (const name of Object.keys(testCoverage)) {
    if (!currentTests[name]) {
      errors.push(`testCoverage 引用了不存在的上游测试文件: ${name}`);
    }
  }

  // 4) 路由覆盖映射完整性 + 本地路由实际注册校验
  const routeCoverage = manifest.routeCoverage ?? {};
  for (const r of currentRoutes) {
    const key = routeKey(r);
    const entry = routeCoverage[key];
    if (!entry) {
      errors.push(`路由未映射覆盖: ${key}`);
      continue;
    }
    const exception = typeof entry.exception === 'string' ? entry.exception.trim() : '';
    if (entry.target) {
      routeTargets.add(toPosix(entry.target));
      const targetAbs = path.join(ROOT, entry.target);
      if (!fs.existsSync(targetAbs)) {
        errors.push(`${key} 映射的本地文件不存在: ${entry.target}`);
      } else if (!entry.local_method || !entry.local_path) {
        errors.push(`${key} 缺少 local_method/local_path，无法校验本地路由`);
      } else {
        const localKey = `${entry.target}::${String(entry.local_method).toUpperCase()} ${entry.local_path}`;
        const localMethod = String(entry.local_method).toUpperCase();
        const expectedMethod = r.method === 'WEBSOCKET' ? 'GET' : r.method;
        const sameMethod = localMethod === expectedMethod || (r.method === 'WEBSOCKET' && localMethod === 'GET');
        const samePath = normalizeRoutePath(r.path) === normalizeRoutePath(entry.local_path);
        if (!localRouteKeys.has(localKey)) {
          errors.push(`${key} 映射的本地路由未在源码中找到: ${localKey}`);
        } else if (!sameMethod || (!samePath && !entry.note)) {
          errors.push(`${key} 与本地路由 ${localKey} 不一致${samePath ? '' : ''}（如为挂载前缀/别名，请在 mapping 中补充 note 说明）`);
        } else {
          info.coveredRoutes += 1;
        }
      }
    } else if (exception) {
      info.exceptionRoutes += 1;
    } else {
      errors.push(`路由覆盖映射既没有 target 也没有 exception: ${key}`);
    }
  }
  for (const key of Object.keys(routeCoverage)) {
    if (!curRouteKeys.has(key)) {
      errors.push(`routeCoverage 引用了不存在的上游路由: ${key}`);
    }
  }
  info.testTargetFiles = [...testTargets].sort();
  info.routeTargetFiles = [...routeTargets].sort();

  return { ok: errors.length === 0, errors, info };
}

function parseCli(argv) {
  const opts = {
    upstreamDir: process.env.PARITY_UPSTREAM_DIR || '.parity/upstream',
    manifestPath: MANIFEST_PATH,
    refreshSnapshot: false,
    initManifest: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--upstream-dir') opts.upstreamDir = argv[++i];
    else if (a === '--manifest') opts.manifestPath = argv[++i];
    else if (a === '--refresh-snapshot') opts.refreshSnapshot = true;
    else if (a === '--init-manifest') opts.initManifest = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/parity/coverage.mjs --upstream-dir DIR [--refresh-snapshot] [--manifest FILE]');
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function main() {
  const opts = parseCli(process.argv.slice(2));
  const upstreamDir = path.resolve(ROOT, opts.upstreamDir);
  let existing = null;
  if (fs.existsSync(opts.manifestPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(opts.manifestPath, 'utf8'));
    } catch (err) {
      console.error(`coverage manifest JSON 解析失败: ${err.message}`);
      return 1;
    }
  }
  if (opts.initManifest || opts.refreshSnapshot) {
    if (!fs.existsSync(upstreamDir)) {
      console.error(`上游目录不存在: ${upstreamDir}`);
      return 1;
    }
    const { manifest, problems } = buildCoverageManifest(upstreamDir, existing);
    fs.writeFileSync(opts.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`wrote coverage manifest -> ${opts.manifestPath}`);
    if (problems.length > 0) {
      for (const p of problems) console.error(`coverage: ${p}`);
      return 1;
    }
  }
  const result = verifyCoverage(upstreamDir, opts.manifestPath);
  if (result.ok) {
    const i = result.info;
    console.log(`coverage check passed: tests=${i.testFiles} (covered=${i.coveredTests}, exceptions=${i.exceptionTests}), routes=${i.routeCount} (covered=${i.coveredRoutes}, exceptions=${i.exceptionRoutes})`);
    return 0;
  }
  for (const err of result.errors) console.error(`coverage: ${err}`);
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
