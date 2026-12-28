#!/usr/bin/env node
/**
 * 上游一致性自动化校验脚本。
 *
 * 做四件事，任意一步不一致都会以非 0 退出码结束（GitHub Actions 直接标红报错）：
 *  1. 用当前上游 Python 仓库重新生成全部 golden 到 tests/fixtures；
 *  2. 校验所有 golden 都真实生成（生成器打印“跳过”/缺少文件即失败，避免悄悄拿旧 golden 通过）；
 *  3. 运行全部差分测试（自动发现 tests/*-differential.test.ts + restore-cross）；
 *  4. 校验每个差分测试文件确实执行了用例（防止 golden 缺失导致 describe.skipIf 全部跳过仍算绿）。
 *
 * 生成的新 golden 会先复制到 .parity/parity-artifacts/ 作为 CI 产物，随后默认恢复仓库里的
 * 原 golden（--keep-generated 可保留新 golden，方便本地排查或更新基线）。
 *
 * 用法：
 *   node scripts/parity/check.mjs --upstream-dir .parity/upstream
 *   node scripts/parity/check.mjs --skip-generate          # 只跑现有 golden 的差分测试
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyCoverage } from './coverage.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURES_DIR = path.join(ROOT, 'tests', 'fixtures');
const ARTIFACT_DIR = path.join(ROOT, '.parity', 'parity-artifacts');

const EXPECTED_GOLDENS = [
  'upstream-golden.json',
  'upstream-mcp-extra-golden.json',
  'upstream-rest-golden.json',
  'upstream-import-golden.json',
  'upstream-transform-golden.json',
  'upstream-write-schema-golden.json',
  'upstream-subsystems-schema-golden.json',
  'upstream-sync-golden.json',
  'upstream-device-golden.json',
  'upstream-auth-golden.json',
  'upstream-profile-golden.json',
  'upstream-two-factor-golden.json',
  'upstream-pats-golden.json',
  'upstream-attachments-golden.json',
  'upstream-admin-golden.json',
  'upstream-admin-backup-golden.json',
  'upstream-preview-import-golden.json',
  'upstream-mcp-calls-golden.json',
  'upstream-csv-export-golden.json',
  'upstream-ai-golden.json',
  'upstream-mcp-tools-golden.json',
  'upstream-workspace-golden.json',
  'upstream-workspace-write-golden.json',
  'upstream-notifications-golden.json',
  'upstream-move-golden.json',
  'upstream-validation-golden.json',
  'upstream-param-golden.json',
  'upstream-multipart-golden.json',
  'upstream-json-edge-golden.json',
  'upstream-http-protocol-golden.json',
  'upstream-mcp-transport-golden.json',
  'upstream-mcp-args-golden.json',
  'upstream-rest-raw-golden.json',
];

/**
 * 随仓库提交的生成快照（并非 golden 差分夹具，而是本地实现直接使用的数据）：
 * 每次同步都用上游重新生成并与仓库内文件语义比对，漂移即失败 —— 提醒重新生成并提交。
 */
const SNAPSHOT_CHECKS = [
  { label: '上游路由表', script: 'gen_route_table.py', target: path.join(ROOT, 'src', 'lib', 'upstream-route-table.json'), args: 'out' },
  { label: 'FastAPI 文档快照', script: 'gen_docs_snapshot.py', target: path.join(ROOT, 'src', 'openapi', 'upstream-docs-snapshot.json'), args: 'out' },
  { label: 'FastMCP tools 目录', script: 'gen_mcp_tools_catalog.py', target: path.join(ROOT, 'src', 'mcp', 'upstream-tools-catalog.json'), args: 'out' },
];

const MANAGED_RE = /^upstream-.*golden\.json$/;
const BACKUP_TAR = 'upstream-backup-sample.tar.gz';

function parseArgs(argv) {
  const opts = {
    upstreamDir: process.env.PARITY_UPSTREAM_DIR || '.parity/upstream',
    upstreamRef: process.env.PARITY_UPSTREAM_REF_LABEL || '',
    python: process.env.PYTHON || 'python',
    skipGenerate: false,
    skipTests: false,
    skipCoverage: false,
    keepGenerated: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--upstream-dir') opts.upstreamDir = argv[++i];
    else if (arg === '--upstream-ref') opts.upstreamRef = argv[++i];
    else if (arg === '--python') opts.python = argv[++i];
    else if (arg === '--skip-generate') opts.skipGenerate = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--skip-coverage') opts.skipCoverage = true;
    else if (arg === '--keep-generated') opts.keepGenerated = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node scripts/parity/check.mjs [--upstream-dir DIR] [--python CMD] [--skip-generate] [--skip-tests] [--skip-coverage] [--keep-generated]');
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  return {
    status: res.status ?? 1,
    signal: res.signal ?? null,
    error: res.error ?? null,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function emitError(msg) {
  const oneLine = String(msg).replace(/\r?\n/g, '%0A');
  console.error(`::error::${oneLine}`);
}

function emitNotice(msg) {
  console.log(`::notice::${String(msg).replace(/\r?\n/g, '%0A')}`);
}

function snapshotFixtures() {
  const map = new Map();
  for (const name of fs.readdirSync(FIXTURES_DIR)) {
    if (MANAGED_RE.test(name) || name === BACKUP_TAR) {
      map.set(name, fs.readFileSync(path.join(FIXTURES_DIR, name)));
    }
  }
  return map;
}

function restoreFixtures(original) {
  for (const name of fs.readdirSync(FIXTURES_DIR)) {
    if (MANAGED_RE.test(name) || name === BACKUP_TAR) {
      if (!original.has(name)) fs.rmSync(path.join(FIXTURES_DIR, name), { force: true });
    }
  }
  for (const [name, data] of original) {
    fs.writeFileSync(path.join(FIXTURES_DIR, name), data);
  }
}


function listDifferentialTests() {
  const testsDir = path.join(ROOT, 'tests');
  const files = fs.readdirSync(testsDir)
    .filter((name) => name.endsWith('-differential.test.ts'))
    .sort()
    .map((name) => `tests/${name}`);
  const restore = 'tests/integration/restore-cross.test.ts';
  if (fs.existsSync(path.join(ROOT, restore))) files.push(restore);
  return files;
}

function appendJobSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    fs.appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
  } catch {
    // step summary 是可选输出，写入失败不影响校验结果
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const upstreamDir = path.resolve(ROOT, opts.upstreamDir);
  const report = {
    status: 'ok',
    upstreamDir,
    upstreamRef: opts.upstreamRef || null,
    startedAt: new Date().toISOString(),
    generator: { ran: !opts.skipGenerate, exitCode: null, warnings: [], missingGoldens: [], validation: [] },
    tests: { ran: false, files: [], failed: [], skippedFiles: [], missingFiles: [], exitCode: null },
    goldenDrift: [],
    coverage: null,
    errors: [],
  };
  const errors = report.errors;
  const originalFixtures = snapshotFixtures();
  let generatedFixtures = new Map();

  try {
    if (!opts.skipGenerate) {
      if (!fs.existsSync(upstreamDir)) {
        errors.push(`upstream 目录不存在: ${upstreamDir}（CI 需要先 checkout 上游 Python 仓库）`);
      } else {
        // 清掉旧 golden，防止生成失败时测试误用历史文件
        for (const name of [...originalFixtures.keys()]) {
          fs.rmSync(path.join(FIXTURES_DIR, name), { force: true });
        }
        fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-check-'));
        const dbPath = path.join(tmpDir, 'parity.db');
        const backupDbPath = path.join(tmpDir, 'backup.db');
        const attachDir = path.join(tmpDir, 'attachments');
        fs.mkdirSync(attachDir, { recursive: true });
        const baseEnv = {
          ...process.env,
          PYTHONPATH: [upstreamDir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
          SCHEDULER_TIMEZONE: process.env.SCHEDULER_TIMEZONE || 'Asia/Shanghai',
          ATTACHMENT_STORAGE_DIR: attachDir,
          REGISTRATION_ENABLED: 'true',
          PYTHONIOENCODING: 'utf-8',
        };
        const dbUrl = (p) => `sqlite:///${toPosix(path.resolve(p))}`;

        const dumpScript = path.join(ROOT, 'scripts', 'parity', 'upstream_dump.py');
        const dumpRes = run(opts.python, [dumpScript, path.join(FIXTURES_DIR, 'upstream-golden.json')], {
          cwd: upstreamDir,
          env: { ...baseEnv, DATABASE_URL: dbUrl(dbPath) },
        });
        report.generator.exitCode = dumpRes.status;
        const dumpOutput = `${dumpRes.stdout}\n${dumpRes.stderr}`;
        report.generator.warnings = dumpOutput
          .split(/\r?\n/)
          .filter((line) => /\[warn\].*(跳过|skip)/i.test(line) || /^Traceback \(most recent call last\):/m.test(line));
        if (dumpRes.error) errors.push(`无法启动 Python 生成器: ${dumpRes.error.message}`);
        if (dumpRes.status !== 0) {
          errors.push(`上游 golden 生成失败（exit=${dumpRes.status}）`);
          const tail = dumpOutput.trim().split(/\r?\n/).slice(-30).join('\n');
          if (tail) console.error(tail);
        }
        for (const line of report.generator.warnings) {
          errors.push(`生成器存在跳过/异常输出: ${line.trim()}`);
        }

        const validationScripts = [
          'gen_validation_body.py',
          'gen_validation_params.py',
          'gen_validation_multipart.py',
          'gen_validation_json_edges.py',
        ];
        report.generator.validation = [];
        for (const script of validationScripts) {
          const vres = run(opts.python, [path.join(ROOT, 'scripts', 'parity', script), FIXTURES_DIR], {
            cwd: upstreamDir,
            env: { ...baseEnv, DATABASE_URL: dbUrl(dbPath) },
          });
          const output = `${vres.stdout}\n${vres.stderr}`;
          report.generator.validation.push({ script, exitCode: vres.status });
          if (vres.error) errors.push(`无法启动校验矩阵生成器 ${script}: ${vres.error.message}`);
          if (vres.status !== 0) {
            errors.push(`校验矩阵生成失败 ${script}（exit=${vres.status}）`);
            const tail = output.trim().split(/\r?\n/).slice(-20).join('\n');
            if (tail) console.error(tail);
          } else if (/^Traceback \(most recent call last\):/m.test(output)) {
            errors.push(`校验矩阵生成器 ${script} 输出 Traceback`);
          }
        }

        // 协议层 / MCP 传输层 / MCP 参数校验 golden（真实 uvicorn 或真实 Pydantic 模型）
        const protocolScripts = [
          ['gen_http_protocol.py', FIXTURES_DIR, false],
          ['gen_mcp_transport.py', FIXTURES_DIR, false],
          ['gen_rest_raw.py', FIXTURES_DIR, false],
          ['gen_mcp_arg_validation.py', path.join(FIXTURES_DIR, 'upstream-mcp-args-golden.json'), true],
        ];
        report.generator.protocol = [];
        for (const [script, outArg, isFile] of protocolScripts) {
          if (isFile) fs.rmSync(outArg, { force: true });
          const pres = run(opts.python, [path.join(ROOT, 'scripts', 'parity', script), outArg], {
            cwd: upstreamDir,
            env: { ...baseEnv },
          });
          const output = `${pres.stdout}\n${pres.stderr}`;
          report.generator.protocol.push({ script, exitCode: pres.status });
          if (pres.error) errors.push(`无法启动协议层生成器 ${script}: ${pres.error.message}`);
          if (pres.status !== 0) {
            errors.push(`协议层 golden 生成失败 ${script}（exit=${pres.status}）`);
            const tail = output.trim().split(/\r?\n/).slice(-20).join('\n');
            if (tail) console.error(tail);
          } else if (/^Traceback \(most recent call last\):/m.test(output)) {
            errors.push(`协议层生成器 ${script} 输出 Traceback`);
          }
        }

        const expected = [...new Set([...EXPECTED_GOLDENS, ...originalFixtures.keys()])]
          .filter((name) => MANAGED_RE.test(name));
        for (const name of expected) {
          const file = path.join(FIXTURES_DIR, name);
          if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
            report.generator.missingGoldens.push(name);
          }
        }
        if (report.generator.missingGoldens.length > 0) {
          errors.push(`以下 golden 未生成（生成器可能因上游变更失效）: ${report.generator.missingGoldens.join(', ')}`);
        }
        // 部分 golden 区块把单用例异常写进文件（{"status":0,"error":"TypeError..."}）。
        // 这些内部异常说明差分生成器已经跟不上上游签名/依赖，必须让 Actions 失败而不是带着空结果继续跑。
        const internalErrorRe = /^(?:TypeError|AttributeError|ImportError|ModuleNotFoundError|NameError|KeyError|IndexError|ProgrammingError|OperationalError|IntegrityError):/;
        const scanEmbeddedErrors = (value, file, loc, found) => {
          if (Array.isArray(value)) {
            value.forEach((v, i) => scanEmbeddedErrors(v, file, `${loc}[${i}]`, found));
            return;
          }
          if (!value || typeof value !== 'object') return;
          if (value.status === 0) {
            found.push(`${file}${loc}: status=0 ${String(value.error || '').split('\n')[0]}`);
          }
          if (typeof value.error === 'string' && (value.error.includes('Traceback (most recent call last)') || internalErrorRe.test(value.error))) {
            found.push(`${file}${loc}: ${value.error.split('\n')[0]}`);
          }
          for (const [k, v] of Object.entries(value)) scanEmbeddedErrors(v, file, `${loc}.${k}`, found);
        };
        const embeddedGeneratorErrors = [];
        for (const name of expected) {
          const file = path.join(FIXTURES_DIR, name);
          if (!fs.existsSync(file)) continue;
          try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            scanEmbeddedErrors(parsed, name, '', embeddedGeneratorErrors);
          } catch (err) {
            errors.push(`golden 不是合法 JSON: ${name}: ${err.message}`);
          }
        }
        for (const line of embeddedGeneratorErrors) {
          errors.push(`生成器内部异常被写入 golden: ${line}`);
        }

        // 生成快照漂移检查：重新生成到临时文件，与仓库内文件比对（JSON 语义相等即可）
        const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-snapshot-'));
        for (const [snapIdx, snap] of SNAPSHOT_CHECKS.entries()) {
          const outFile = path.join(snapshotDir, path.basename(snap.target));
          const snapRes = run(opts.python, [path.join(ROOT, 'scripts', 'parity', snap.script), outFile], {
            cwd: upstreamDir,
            env: { ...baseEnv, DATABASE_URL: dbUrl(path.join(tmpDir, `snapshot-${snapIdx}.db`)) },
          });
          if (snapRes.error || snapRes.status !== 0) {
            const tail = `${snapRes.stdout}\n${snapRes.stderr}`.trim().split(/\r?\n/).slice(-15).join('\n');
            errors.push(`生成快照失败 ${snap.label}（${snap.script} exit=${snapRes.status}）${tail ? `: ${tail}` : ''}`);
            continue;
          }
          if (!fs.existsSync(snap.target)) {
            errors.push(`缺少已提交的生成快照 ${toPosix(path.relative(ROOT, snap.target))}（${snap.label}）`);
            continue;
          }
          const fresh = fs.readFileSync(outFile, 'utf8');
          const committed = fs.readFileSync(snap.target, 'utf8');
          let same = fresh === committed;
          if (!same) {
            // 允许仅 JSON 格式差异（键序/缩进），做一次语义比较
            try {
              same = JSON.stringify(JSON.parse(fresh)) === JSON.stringify(JSON.parse(committed));
            } catch {
              same = false;
            }
          }
          if (!same) {
            errors.push(
              `生成快照漂移：${snap.label}（${toPosix(path.relative(ROOT, snap.target))}）与上游不一致 —— ` +
              `在上游仓库目录运行 python scripts/parity/${snap.script} <输出文件> 更新后提交`,
            );
            report.generator.snapshotDrift = [...(report.generator.snapshotDrift || []), snap.label];
          }
        }
        fs.rmSync(snapshotDir, { recursive: true, force: true });

        // 真实上游备份归档（restore-cross 第 2 个用例依赖）
        const backupScript = path.join(ROOT, 'scripts', 'parity', 'gen_upstream_backup.py');
        const backupRes = run(opts.python, [backupScript], {
          cwd: upstreamDir,
          env: { ...baseEnv, DATABASE_URL: dbUrl(backupDbPath) },
        });
        if (backupRes.status !== 0) {
          errors.push(`上游备份样本生成失败（exit=${backupRes.status}）`);
          const tail = `${backupRes.stdout}\n${backupRes.stderr}`.trim().split(/\r?\n/).slice(-20).join('\n');
          if (tail) console.error(tail);
        } else {
          const tarPath = path.join(FIXTURES_DIR, BACKUP_TAR);
          if (!fs.existsSync(tarPath) || fs.statSync(tarPath).size === 0) {
            errors.push(`上游备份样本未生成: ${BACKUP_TAR}`);
          }
        }

        // 收集生成结果并写入 artifacts
        generatedFixtures = snapshotFixtures();
        for (const name of fs.readdirSync(FIXTURES_DIR)) {
          if (MANAGED_RE.test(name) || name === BACKUP_TAR) {
            fs.copyFileSync(path.join(FIXTURES_DIR, name), path.join(ARTIFACT_DIR, name));
          }
        }
        for (const [name, data] of generatedFixtures) {
          if (!MANAGED_RE.test(name)) continue;
          if (!originalFixtures.has(name)) {
            report.goldenDrift.push({ file: name, change: 'added' });
          } else if (!data.equals(originalFixtures.get(name))) {
            report.goldenDrift.push({ file: name, change: 'changed' });
          }
        }
        for (const name of originalFixtures.keys()) {
          if (!MANAGED_RE.test(name)) continue;
          if (!generatedFixtures.has(name)) {
            report.goldenDrift.push({ file: name, change: 'removed' });
          }
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } else {
      for (const name of EXPECTED_GOLDENS) {
        const file = path.join(FIXTURES_DIR, name);
        if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
          report.generator.missingGoldens.push(name);
        }
      }
      if (report.generator.missingGoldens.length > 0) {
        errors.push(`缺少 golden: ${report.generator.missingGoldens.join(', ')}`);
      }
    }

    if (!opts.skipCoverage) {
      if (!fs.existsSync(upstreamDir)) {
        errors.push(`覆盖门禁无法执行：上游目录不存在 ${upstreamDir}`);
      } else {
        const coverage = verifyCoverage(upstreamDir);
        report.coverage = { ...coverage.info, errors: coverage.errors };
        for (const err of coverage.errors) errors.push(`覆盖门禁: ${err}`);
      }
    }

    if (!opts.skipTests) {
      fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
      const testFiles = listDifferentialTests();
      report.tests.files = testFiles;
      const jsonPath = path.join(ARTIFACT_DIR, 'vitest-parity-report.json');
      const vitestBin = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
      if (!fs.existsSync(vitestBin)) {
        errors.push(`找不到 vitest 入口: ${vitestBin}（请先 npm ci）`);
      } else {
        // 全量运行本地测试：既验证差分矩阵，也实际执行覆盖清单里映射的本地测试文件
        const res = run(process.execPath, [
          vitestBin, 'run',
          '--reporter=json',
          `--outputFile=${jsonPath}`,
        ]);
        report.tests.ran = true;
        report.tests.exitCode = res.status;
        if (res.status !== 0) {
          errors.push(`本地测试/差分测试失败（exit=${res.status}）`);
        }
        let parsed = null;
        try {
          parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        } catch (err) {
          errors.push(`无法解析 vitest JSON 报告: ${err.message}`);
        }
        if (parsed) {
          const results = parsed.testResults || [];
          const byBase = new Map();
          const byRel = new Map();
          for (const tr of results) {
            const base = path.basename(tr.name || '');
            byBase.set(base, tr);
            const rel = toPosix(path.relative(ROOT, path.resolve(tr.name || '')));
            byRel.set(rel, tr);
          }
          if ((parsed.numFailedTests || 0) > 0 || (parsed.numFailedTestSuites || 0) > 0) {
            report.tests.failed = results
              .filter((tr) => tr.status === 'failed' || (tr.assertionResults || []).some((a) => a.status === 'failed'))
              .map((tr) => ({
                file: path.basename(tr.name || ''),
                tests: (tr.assertionResults || [])
                  .filter((a) => a.status === 'failed')
                  .map((a) => ({
                    title: a.fullName || a.title,
                    message: String((a.failureMessages || [])[0] || '').split('\n').slice(0, 4).join('\n'),
                  })),
              }));
          }
          for (const rel of testFiles) {
            const base = path.basename(rel);
            const tr = byBase.get(base);
            if (!tr) {
              report.tests.missingFiles.push(rel);
              errors.push(`差分测试文件未执行: ${rel}`);
              continue;
            }
            const passed = (tr.assertionResults || []).filter((a) => a.status === 'passed').length;
            if (passed === 0) {
              report.tests.skippedFiles.push(rel);
              errors.push(`差分测试全部被跳过或无用例: ${rel}（检查 golden 是否缺失/测试是否失效）`);
            }
          }
          if (report.coverage && Array.isArray(report.coverage.testTargetFiles)) {
            for (const rel of report.coverage.testTargetFiles) {
              const tr = byRel.get(rel) || byBase.get(path.basename(rel));
              if (!tr) {
                errors.push(`覆盖清单映射的本地测试未执行: ${rel}`);
                continue;
              }
              const passed = (tr.assertionResults || []).filter((a) => a.status === 'passed').length;
              if (passed === 0) {
                errors.push(`覆盖清单映射的本地测试全部被跳过/无用例: ${rel}`);
              }
            }
          }
          if (report.tests.failed.length > 0) {
            for (const f of report.tests.failed) {
              for (const t of f.tests) {
                errors.push(`测试失败 ${f.file} :: ${t.title}`);
              }
            }
          }
        } else if (res.status !== 0) {
          const tail = `${res.stdout}\n${res.stderr}`.trim().split(/\r?\n/).slice(-40).join('\n');
          if (tail) console.error(tail);
        }
      }
    }
  } finally {
    if (!opts.skipGenerate && !opts.keepGenerated) {
      restoreFixtures(originalFixtures);
    }
  }

  report.finishedAt = new Date().toISOString();
  report.status = errors.length === 0 ? 'ok' : 'failed';
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'parity-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const summary = [];
  summary.push(`## ${report.status === 'ok' ? '✅' : '❌'} 上游一致性校验 ${report.status === 'ok' ? '通过' : '失败'}`);
  summary.push('');
  if (opts.upstreamRef) summary.push(`- 上游 ref: \`${opts.upstreamRef}\``);
  summary.push(`- 差分测试文件: ${report.tests.files.length}`);
  if (report.coverage) {
    summary.push(`- 覆盖门禁: 上游测试 ${report.coverage.testFiles} 个（映射 ${report.coverage.coveredTests}，例外 ${report.coverage.exceptionTests}），路由 ${report.coverage.routeCount} 条（映射 ${report.coverage.coveredRoutes}，例外 ${report.coverage.exceptionRoutes}）`);
  }
  if (errors.length > 0) {
    summary.push('');
    summary.push('### 失败原因');
    for (const e of errors) summary.push(`- ${e}`);
  }
  appendJobSummary(summary);

  if (errors.length === 0) {
    emitNotice('上游一致性校验通过');
    console.log(`parity check passed (${report.tests.files.length} differential files)`);
    return 0;
  }
  for (const err of errors) emitError(err);
  console.error(`parity check failed (${errors.length} issue(s)); report: ${path.join(ARTIFACT_DIR, 'parity-report.json')}`);
  return 1;
}

process.exitCode = main();
