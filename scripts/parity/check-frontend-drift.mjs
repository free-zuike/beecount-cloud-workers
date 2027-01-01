#!/usr/bin/env node
/**
 * 前端漂移门禁（Frontend drift check）：防止上游前端变更被漏同步。
 *
 * 背景：本移植版的后端由 REST/MCP 差分门禁覆盖，但前端长期是「手动同步上游官方前端 +
 * 保留本地定制」。2026-12-27 上游 #185/#186 的沉浸式年度报告播放器整块前端没有同步进
 * fork，却一直没人发现（直到 2027-01 全量审计）。本脚本用 git blob hash 逐文件对比
 * 本地 `frontend/` 与上游 checkout 的 `frontend/`：
 *   - 与上游完全一致的文件 → 通过；
 *   - 本地已登记的 fork 定制（manifest.forkCustomized）且上游文件仍是登记时的 blob
 *     → 通过；上游改了该文件（blob 变了）→ 失败，提示 review 同步/更新 manifest；
 *   - 上游有而本地没有的文件 → 失败（上游新增/未同步）；
 *   - 本地有而上游没有且未登记 forkOnly 的文件 → 失败（未登记本地变更）；
 *   - 两边都有但不同且未登记 → 失败（上游变更未同步，或本地改了官方文件未登记）。
 *
 * 用法（CI 在 parity.yml / upstream-unreleased.yml 中调用）：
 *   node scripts/parity/check-frontend-drift.mjs --upstream-dir .parity/upstream \
 *     --upstream-ref "1.13.1@390e2b91"
 * 本地：先检查上游 checkout 到任意目录再传 --upstream-dir；默认 .parity/upstream。
 * 注意：比对的是 git 索引里的 blob（行尾归一化、忽略未追踪文件），本地运行前先 `git add`。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const root = path.resolve(arg('--root', process.cwd()));
const upstreamDir = path.resolve(arg('--upstream-dir', path.join(root, '.parity/upstream')));
const manifestPath = path.resolve(arg('--manifest', path.join(root, 'scripts/parity/frontend-drift-manifest.json')));
const upstreamRef = arg('--upstream-ref', 'upstream');

function fatal(message) {
  console.error(`::error::${message}`);
  process.exit(2);
}

if (!existsSync(path.join(upstreamDir, 'frontend'))) {
  fatal(`前端漂移门禁无法运行：上游 checkout 目录不存在或缺少 frontend/（${upstreamDir}）。请传 --upstream-dir <上游仓库目录>。`);
}
if (!existsSync(manifestPath)) {
  fatal(`前端漂移门禁缺少清单文件：${manifestPath}`);
}

let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch (err) {
  fatal(`前端漂移清单 JSON 解析失败（${manifestPath}）：${err.message}`);
}
const forkCustomized = manifest.forkCustomized || {};
const forkOnly = manifest.forkOnly || {};

/** 列出 git 追踪的 frontend/ 文件（path → blob sha1），自动忽略 node_modules/dist 等未追踪内容 */
function trackedBlobs(dir) {
  let out;
  try {
    out = execFileSync('git', ['-C', dir, 'ls-files', '-s', '-z', '--', 'frontend'], {
      encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024,
    });
  } catch (err) {
    fatal(`无法读取 ${dir} 的 git 文件索引：${String(err.stderr || err.message).slice(0, 400)}`);
  }
  const map = new Map();
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    if (meta[2] !== '0') continue; // 冲突条目跳过
    map.set(rec.slice(tab + 1), meta[1]);
  }
  return map;
}

const ours = trackedBlobs(root);
const upstream = trackedBlobs(upstreamDir);

const violations = [];
let identical = 0;
let knownCustomized = 0;

for (const [file, upSha] of upstream) {
  const ourSha = ours.get(file);
  if (!ourSha) {
    violations.push({
      type: 'MISSING',
      path: file,
      detail: `上游前端文件本地缺失（未同步；upstream blob ${upSha.slice(0, 8)}）`,
    });
    continue;
  }
  if (ourSha === upSha) {
    identical++;
    continue;
  }
  const entry = forkCustomized[file];
  if (entry && entry.upstreamBlob === upSha) {
    knownCustomized++;
    continue;
  }
  if (entry) {
    violations.push({
      type: 'UPSTREAM_CHANGED_FORK_FILE',
      path: file,
      detail: `上游更新了该 fork 定制文件（manifest 记录 upstreamBlob ${String(entry.upstreamBlob).slice(0, 8)}，当前上游 ${upSha.slice(0, 8)}）；请 review 是否同步，并更新 frontend-drift-manifest.json`,
    });
  } else {
    violations.push({
      type: 'DRIFT',
      path: file,
      detail: `本地与上游不同且未登记 fork 定制（ours ${ourSha.slice(0, 8)} vs upstream ${upSha.slice(0, 8)}）；请同步上游改动，或把它登记进 frontend-drift-manifest.json`,
    });
  }
}

for (const [file, ourSha] of ours) {
  if (upstream.has(file)) continue;
  if (forkOnly[file]) continue;
  violations.push({
    type: 'LOCAL_ONLY',
    path: file,
    detail: `本地独有前端文件未登记 forkOnly（ours ${ourSha.slice(0, 8)}）；请移入 manifest.forkOnly 并写明原因`,
  });
}

// manifest 中已过期/无用的条目仅告警（不妨碍 CI），提醒维护
const warnings = [];
for (const file of Object.keys(forkCustomized)) {
  const upSha = upstream.get(file);
  if (!upSha) warnings.push(`forkCustomized 条目在上游不存在（已清理？）：${file}`);
  else if (ours.get(file) === upSha) warnings.push(`forkCustomized 条目与上游已一致，可移除：${file}`);
}
for (const file of Object.keys(forkOnly)) {
  if (upstream.has(file)) warnings.push(`forkOnly 条目上游已存在同名文件，需复查：${file}`);
}

console.log(`[frontend-drift] 上游: ${upstreamRef}（${upstreamDir}）`);
console.log(
  `[frontend-drift] 文件数: upstream=${upstream.size} local=${ours.size} identical=${identical} 已登记fork定制=${knownCustomized}`,
);
for (const w of warnings) console.log(`::warning::[frontend-drift] ${w}`);

if (violations.length > 0) {
  for (const v of violations) {
    console.error(`::error title=Frontend drift (${v.type})::${v.path} — ${v.detail}`);
  }
  console.error(
    `[frontend-drift] 失败：发现 ${violations.length} 处未同步/未登记的前端差异。修复方式：同步上游官方前端变更（保留 fork 定制），或把确属 fork 定制的差异登记到 ${path.relative(root, manifestPath)}。`,
  );
  process.exit(1);
}

console.log('[frontend-drift] 通过：frontend/ 与上游一致或差异全部登记在 fork 定制清单内。');
