/**
 * REST 数据响应的「原始字节」差分（golden：upstream-rest-raw-golden.json）。
 *
 * 除解析后的 JSON 语义外，还逐字节比对上游 FastAPI JSONResponse 的原始响应体：
 * 浮点整数值 `.0`、字段顺序、时间格式（Z / +00:00）、null 字段等全部一致。
 * 夹具与 scripts/parity/gen_rest_raw.py 的 seed_db 一一对应。
 */
import { createHmac } from 'node:crypto';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import initSqlJs from 'sql.js/dist/sql-asm.js';
import { resetRagService } from '../src/services/rag-refresh';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createFullAppHarness, initFullApp, fetchApp, type FullAppHarness } from './helpers/full-app';
import { insertRow } from './mcp-harness';

interface RawCase {
  name: string; method?: string; path: string; status: number; content_type: string;
  body?: string; body_base64?: string; body_arch?: boolean; request_body?: string; auth?: 'web' | 'app';
  request_headers?: Record<string, string>;
  capture?: Record<string, string>; auth_var?: string;
  multipart?: { fields: Record<string, string>; file: { field?: string; name: string; mime: string; content_base64: string } };
}
interface RawGolden { cases: RawCase[] }

const GOLDEN_PATH = join(process.cwd(), 'tests/fixtures/upstream-rest-raw-golden.json');
const hasGolden = existsSync(GOLDEN_PATH);
const golden: RawGolden = hasGolden
  ? JSON.parse(readFileSync(GOLDEN_PATH, 'utf-8')) as RawGolden
  : { cases: [] };

const VOLATILE_FIELDS = [
  'exported_at', 'updated_at', 'generated_at', 'server_time',
  'server_timestamp', 'created_at', 'expires_at', 'last_used_at',
  'last_seen_at', 'revoked_at', 'next_due_at', 'time', 'lastSeenAt', 'joined_at', 'enabled_at',
  'fetched_at', 'next_run_at', 'last_run_at', 'last_test_at',
  'ts', 'last_checked_at', 'last_updated_at', 'started_at', 'finished_at',
];

function normalizeBody(text: string, uid: string, caseName = ''): string {
  let out = text.split(uid).join('{UID}');
  out = out.replace(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g, '{UUID}');
  out = out.replace(/\b(?:tx|acc|cat|tag|bgt)_[0-9a-f]{4,}/g, '{SYNC_ID}');
  out = out.replace(/bcmcp_[A-Za-z0-9_-]{4,}/g, '{TOKEN}');
  out = out.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '{JWT}');
  out = out.replace(/imp_[0-9a-f]{24}/g, '{IMPORT_TOKEN}');
  if (caseName.startsWith('invite')) {
    for (const [key, ph] of [['code', '{INVITE_CODE}'], ['formatted_code', '{FORMATTED_CODE}'], ['share_url', '{SHARE_URL}']] as const) {
      out = out.replace(new RegExp(`("${key}"\\s*:\\s*")[^"]*(")`, 'g'), `$1${ph}$2`);
    }
  }
  for (const key of VOLATILE_FIELDS) {
    out = out.replace(new RegExp(`("${key}"\\s*:\\s*")[^"]*(")`, 'g'), `$1{TIME}$2`);
  }
  out = out.replace(/("file_path"\s*:\s*")[^"]*(")/g, '$1{FILE_PATH}$2');
  out = out.replace(/("image_id"\s*:\s*")[^"]*(")/g, '$1{IMAGE_ID}$2');
  for (const [key, ph] of [['secret', '{TOTP_SECRET}'], ['qr_code_uri', '{QR_CODE_URI}']] as const) {
    out = out.replace(new RegExp(`("${key}"\\s*:\\s*")[^"]*(")`, 'g'), `$1${ph}$2`);
  }
  out = out.replace(/("recovery_codes"\s*:\s*\[)[^\]]*(\])/g, '$1"{RECOVERY_CODE}"$2');
  out = out.replace(/"request_id":"[0-9a-f]{32}"/g, '"request_id":"{RID}"');
  out = out.replace(/("days_since_first_tx"\s*:\s*)\d+/g, '$1"{DAYS}"');
  out = out.replace(/("latency_ms"\s*:\s*)\d+/g, '$1"{LATENCY}"');
  out = out.replace(/("shownAt"\s*:\s*)\d+/g, '$1"{MS}"');
  if (caseName === 'net_worth_history') {
    out = out.replace(/"series":\[(.*?)\]/g, (_m, inner: string) => {
      const entries = inner.match(/\{[^{}]*\}/g) ?? [];
      const kept = entries.filter((e) => {
        const b = /"bucket":"(\d{4}-\d{2})"/.exec(e)?.[1] ?? '';
        return b <= '2026-03';
      });
      return `"series":[${kept.join(',')}]`;
    });
  }
  if (caseName === 'version') {
    out = out.replace(/("version"\s*:\s*")[^"]*(")/g, '$1{VERSION}$2');
  }
  return out;
}

const stepVars: Record<string, string> = {};
const AI_DRAFT = {
  type: 'expense', amount: 38, currency: 'CNY', happened_at: '2026-05-20',
  category_name: '餐饮', account_name: '现金', note: '午饭', tags: ['出差'], confidence: 'high',
};
const AI_CONFIG_JSON = JSON.stringify({
  providers: [{ id: 'p1', apiKey: 'sk-test', baseUrl: 'https://example.com/v1',
    textModel: 'glm-4-flash', visionModel: 'glm-4v-flash' }],
  binding: { textProviderId: 'p1', visionProviderId: 'p1' },
});
let aiFetchReady = false;
let originalFetch: typeof fetch | null = null;
let ragFetchBytes: Uint8Array | null = null;

async function buildRagIndexBytes(): Promise<Uint8Array> {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(`CREATE TABLE chunks (
    id INTEGER PRIMARY KEY, content TEXT NOT NULL, doc_path TEXT NOT NULL,
    doc_title TEXT, section TEXT, url TEXT, vector BLOB NOT NULL
  )`);
  db.run(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);
  db.run(
    `INSERT INTO chunks VALUES (1, ?, 'security/two-factor.md#0', '2FA 启用', 'section-0', 'https://count.beejz.com/docs/security/two-factor#0', ?)`,
    ['chunk 0 content about 2FA setup step 0', new Uint8Array(new Float32Array([1.0, 0.0]).buffer)],
  );
  db.run('INSERT INTO meta VALUES (?, ?)', ['embedding_model', 'BAAI/bge-m3']);
  db.run('INSERT INTO meta VALUES (?, ?)', ['dim', '2']);
  db.run('INSERT INTO meta VALUES (?, ?)', ['build_time', '2026-12-24T15:22:43Z']);
  const out = db.export();
  db.close();
  return new Uint8Array(out);
}

function makeRagR2(zh: Uint8Array, en: Uint8Array, hash: string): Record<string, unknown> {
  const store = new Map<string, Uint8Array>([
    ['beecount/rag-index/docs-index.hash', new TextEncoder().encode(hash)],
    ['beecount/rag-index/docs-index.zh.sqlite', zh],
    ['beecount/rag-index/docs-index.en.sqlite', en],
  ]);
  return {
    get: async (key: string) => {
      const bytes = store.get(key);
      if (!bytes) return null;
      return {
        text: async () => new TextDecoder().decode(bytes),
        arrayBuffer: async () => bytes.slice().buffer,
      };
    },
    put: async (key: string, value: Uint8Array) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
  };
}

function substitute(text: string, vars: Record<string, string>): string {
  let out = text;
  for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(v);
  return out;
}

function extractPath(obj: any, path: string): unknown {
  let cur = obj;
  for (const part of path.split('.')) {
    if (Array.isArray(cur)) cur = cur[Number(part)];
    else if (cur && typeof cur === 'object') cur = cur[part];
    else return null;
    if (cur === undefined || cur === null) return null;
  }
  return cur;
}

function totpCode(secret: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = (secret || '').trim().replace(/ /g, '').toUpperCase();
  let bits = '';
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    bits += idx.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const key = Buffer.from(bytes);
  const counter = Math.floor(Date.now() / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const digest = createHmac('sha1', key).update(buf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = ((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
  return code;
}

let h: FullAppHarness;
let uid = '';

function seedFixture(): void {
  const s = h.sqlite;
  insertRow(s, 'ledgers', {
    id: 'L1-i', user_id: uid, external_id: 'L1', name: '主账本', currency: 'CNY',
    month_start_day: 1, created_at: '2026-05-01T00:00:00Z',
  });
  insertRow(s, 'ledger_members', {
    ledger_id: 'L1-i', user_id: uid, role: 'owner', joined_at: '2026-05-01T00:00:00Z',
  });
  insertRow(s, 'devices', {
    id: 'raw-device', user_id: uid, name: 'Raw Device', platform: 'web', app_version: '1.0.0',
    created_at: '2026-05-01T00:00:00Z', last_seen_at: '2026-05-01T00:00:00Z',
  });
  insertRow(s, 'exchange_rate_cache', {
    base_currency: 'CNY', rate_date: '2026-05-01', source: 'seed',
    payload_json: JSON.stringify({ USD: '7.2', EUR: '7.8' }),
    fetched_at: new Date().toISOString(),
  });
  insertRow(s, 'backup_runs', {
    id: 1, user_id: uid, schedule_id: null, status: 'succeeded',
    backup_filename: 'raw-backup.tar.gz', bytes_total: 1234, error_message: null, log_text: 'raw log',
    started_at: '2026-05-01T01:00:00Z', finished_at: '2026-05-01T01:05:00Z',
  });
  insertRow(s, 'backup_restores', {
    id: 1, user_id: uid, run_id: 1, status: 'done',
    created_at: '2026-05-01T01:00:00Z', finished_at: '2026-05-01T01:05:00Z',
    extracted_path: '/tmp/raw-restore', error_message: null,
  });
  insertRow(s, 'ledgers', {
    id: 'L2-i', user_id: uid, external_id: 'L2', name: '目标账本', currency: 'CNY',
    month_start_day: 1, created_at: '2026-05-02T00:00:00Z',
  });
  insertRow(s, 'ledger_members', {
    ledger_id: 'L2-i', user_id: uid, role: 'owner', joined_at: '2026-05-02T00:00:00Z',
  });
  insertRow(s, 'user_category_projection', {
    sync_id: 'c1', user_id: uid, name: '餐饮', kind: 'expense', sort_order: 1, icon: '🍜',
    source_change_id: 0,
  });
  insertRow(s, 'user_category_projection', {
    sync_id: 'c2', user_id: uid, name: '工资', kind: 'income', sort_order: 2,
    source_change_id: 0,
  });
  insertRow(s, 'user_account_projection', {
    sync_id: 'a1', user_id: uid, name: '现金', account_type: 'cash', currency: 'CNY',
    initial_balance: 100, credit_limit: 500, hidden: 0, source_change_id: 0,
  });
  insertRow(s, 'user_account_projection', {
    sync_id: 'a2', user_id: uid, name: '招行', account_type: 'bank', currency: 'CNY',
    initial_balance: 0, credit_limit: 2000, hidden: 0, source_change_id: 0,
  });
  insertRow(s, 'user_tag_projection', { sync_id: 'g1', user_id: uid, name: '出差', color: '#00bcf2', source_change_id: 0 });
  insertRow(s, 'user_tag_projection', { sync_id: 'g2', user_id: uid, name: '客户', color: '#ff9800', source_change_id: 0 });
  const txs = [
    ['t1', 'expense', 38, '2026-05-02T03:30:00Z', 'c1', 'a1', '星巴克', null, 'CNY', null],
    ['t2', 'expense', 12.5, '2026-05-02T03:30:00Z', 'c1', 'a1', '同秒第二笔', null, 'CNY', null],
    ['t3', 'income', 8000, '2026-05-10T02:30:00Z', 'c2', 'a2', null, null, 'CNY', null],
    ['t4', 'expense', 100, '2026-05-11T02:30:00Z', 'c1', 'a1', null, null, 'CNY', null],
    ['t5', 'expense', 20, '2026-05-12T02:30:00Z', 'c1', 'a1', null, null, 'CNY', null],
    ['t6', 'expense', 7.5, '2026-05-13T02:30:00Z', null, 'a1', null, null, 'USD', 1.03],
    ['t7', 'expense', 30, '2026-05-14T02:30:00Z', 'c1', 'a1', null, '出差,客户', 'CNY', null],
  ] as const;
  txs.forEach(([sync, kind, amount, happened, cat, acc, note, tags, cur, native], idx) => {
    insertRow(s, 'read_tx_projection', {
      sync_id: sync, user_id: uid, ledger_id: 'L1-i', tx_type: kind, amount,
      happened_at: happened, category_sync_id: cat, account_sync_id: acc,
      category_name: cat === 'c1' ? '餐饮' : cat === 'c2' ? '工资' : null,
      category_kind: cat === 'c1' ? 'expense' : cat === 'c2' ? 'income' : null,
      account_name: acc === 'a1' ? '现金' : acc === 'a2' ? '招行' : null,
      note, tags_csv: tags, currency_code: cur, native_amount: native,
      attachments_json: sync === 't1' ? '[{"fileName":"receipt.jpg","originalName":"receipt.jpg"}]' : null,
      tx_index: idx, created_by_user_id: uid, source_change_id: 1,
      exclude_from_stats: sync === 't4' ? 1 : 0,
      exclude_from_budget: sync === 't5' ? 1 : 0,
    });
  });
  const l2txs = [
    ['l2t1', 'income', 100, '2026-01-10T03:00:00Z', 'c2', 'a2'],
    ['l2t2', 'expense', 30, '2026-02-10T03:00:00Z', 'c1', 'a1'],
    ['l2t3', 'expense', 20, '2026-03-10T03:00:00Z', 'c1', 'a2'],
  ] as const;
  l2txs.forEach(([sync, kind, amount, happened, cat, acc], idx) => {
    insertRow(s, 'read_tx_projection', {
      sync_id: sync, user_id: uid, ledger_id: 'L2-i', tx_type: kind, amount,
      happened_at: happened, category_sync_id: cat, account_sync_id: acc,
      category_name: cat === 'c1' ? '餐饮' : '工资',
      category_kind: cat === 'c1' ? 'expense' : 'income',
      account_name: acc === 'a1' ? '现金' : '招行',
      note: null, tags_csv: null, currency_code: 'CNY', native_amount: null,
      attachments_json: null, tx_index: idx, created_by_user_id: uid, source_change_id: 0,
      exclude_from_stats: 0, exclude_from_budget: 0,
    });
  });
  insertRow(s, 'read_budget_projection', {
    ledger_id: 'L1-i', sync_id: 'b1', user_id: uid, budget_type: 'total',
    category_sync_id: null, amount: 500, period: 'monthly', start_day: 1, enabled: 1, source_change_id: 0,
  });
  insertRow(s, 'read_budget_projection', {
    ledger_id: 'L1-i', sync_id: 'b2', user_id: uid, budget_type: 'category',
    category_sync_id: 'c1', amount: 100, period: 'monthly', start_day: 1, enabled: 1, source_change_id: 0,
  });
  insertRow(s, 'sync_changes', {
    user_id: uid, ledger_id: 'L1-i', scope: 'ledger', entity_type: 'transaction',
    entity_sync_id: 't1', action: 'upsert',
    payload_json: JSON.stringify({
      syncId: 't1', type: 'expense', amount: 38,
      happenedAt: '2026-05-02T03:30:00Z', note: '星巴克',
      excludeFromStats: false, excludeFromBudget: false,
      categoryId: 'c1', categoryName: '餐饮', categoryKind: 'expense',
      accountId: 'a1', accountName: '现金',
      currencyCode: 'CNY', nativeAmount: null,
      createdByUserId: uid, updatedByUserId: uid,
    }),
    updated_at: '2026-05-01T00:00:00Z', updated_by_user_id: uid, updated_by_device_id: null,
  });
}

function makeImportDo(): unknown {
  const store = new Map<string, { data: unknown; createdAt: number; expiresAt: number }>();
  return {
    idFromName: () => 'do-import',
    get: () => ({
      fetch: async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith('/import/save')) {
          const body = JSON.parse(String(init?.body)) as { token: string; data: { userId?: string } };
          const now = Date.now();
          const prev = body.data?.userId ? store.get(`active:${body.data.userId}`) : undefined;
          const prevToken = (prev?.data as { token?: string } | undefined)?.token;
          if (prevToken && prevToken !== body.token) store.delete(`import:${prevToken}`);
          if (body.data?.userId) store.set(`active:${body.data.userId}`, { data: body.data, createdAt: now, expiresAt: now + 30 * 60 * 1000 });
          store.set(`import:${body.token}`, { data: body.data, createdAt: now, expiresAt: now + 30 * 60 * 1000 });
          return Response.json({ ok: true });
        }
        if (u.pathname.endsWith('/import/get')) {
          const token = u.searchParams.get('token') || '';
          const entry = store.get(`import:${token}`);
          if (!entry || Date.now() > entry.expiresAt) return Response.json({ data: null });
          return Response.json({ data: entry.data });
        }
        if (u.pathname.endsWith('/import/delete')) {
          const body = JSON.parse(String(init?.body)) as { token: string };
          store.delete(`import:${body.token}`);
          return new Response('ok');
        }
        return new Response('Not found', { status: 404 });
      },
    }),
  };
}

describe.skipIf(!hasGolden)('REST 原始响应字节差分 vs 上游', () => {
  beforeAll(async () => {
    h = createFullAppHarness();
    await initFullApp(h);
    const email = 'rest-raw@example.com';
    const reg = await fetchApp(h.env, 'POST', '/api/v1/auth/register',
      { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      JSON.stringify({ email, password: 'password123', client_type: 'web', device_name: 'CI' }));
    expect(reg.status).toBeLessThan(300);
    const login = await fetchApp(h.env, 'POST', '/api/v1/auth/login',
      { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      JSON.stringify({ email, password: 'password123', client_type: 'web' }));
    const loginBody = (await login.json()) as { access_token?: string };
    expect(loginBody.access_token).toBeTruthy();
    const appLogin = await fetchApp(h.env, 'POST', '/api/v1/auth/login',
      { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
      JSON.stringify({ email, password: 'password123', client_type: 'app', device_name: 'CI' }));
    const appLoginBody = (await appLogin.json()) as { access_token?: string };
    expect(appLoginBody.access_token).toBeTruthy();
    uid = (h.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string }).id;
    h.sqlite.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(uid);
    seedFixture();
    token = loginBody.access_token as string;
    appToken = appLoginBody.access_token as string;
    stepVars.UID = uid;
  });

  afterAll(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
    h?.sqlite.close();
  });

  let token = '';
  let appToken = '';

  it('golden 用例齐全', () => {
    expect(golden.cases.length).toBeGreaterThan(15);
  });

  for (const c of golden.cases) {
    it(`${c.name} ${c.path}`, async () => {
      if (['twofa_confirm', 'twofa_verify', 'twofa_disable', 'twofa_recovery_regenerate'].includes(c.name)) {
        stepVars.twofa_totp = totpCode(stepVars.twofa_secret || '');
      }
      const path = substitute(c.path, stepVars);
      const requestBody = c.request_body !== undefined ? substitute(c.request_body, stepVars) : null;
      const bearer = c.auth_var ? stepVars[c.auth_var] : (c.auth === 'app' ? appToken : token);
      if (c.name === 'annual_story') {
        insertRow(h.sqlite, 'ledgers', {
          id: 'L24-i', user_id: uid, external_id: 'L24', name: '年度账本', currency: 'CNY',
          month_start_day: 10, created_at: '2024-01-01T00:00:00Z',
        });
        insertRow(h.sqlite, 'ledger_members', {
          ledger_id: 'L24-i', user_id: uid, role: 'owner', joined_at: '2024-01-01T00:00:00Z',
        });
        const annualRows: Array<[string, string, number, string, string, string, string, number]> = [
          ['ann1', 'income', 1.05, '2023-01-09T16:00:00Z', 'c2', '工资', 'income', 0],
          ['ann2', 'expense', 1.05, '2024-01-09T16:00:00Z', 'c1', '餐饮', 'expense', 0],
          ['ann3', 'expense', 1.05, '2024-02-29T08:00:00Z', 'c1', '餐饮', 'expense', 1],
          ['ann4', 'transfer', 1.05, '2024-06-10T00:00:00Z', 'c1', '餐饮', 'expense', 0],
          ['ann5', 'income', 1.05, '2025-01-09T15:59:59Z', 'c2', '工资', 'income', 0],
          ['ann6', 'expense', 1.05, '2025-01-09T16:00:00Z', 'c1', '餐饮', 'expense', 0],
        ];
        annualRows.forEach(([sync, kind, amount, happened, cat, cname, ckind, ex], idx) => {
          insertRow(h.sqlite, 'read_tx_projection', {
            sync_id: sync, user_id: uid, ledger_id: 'L24-i', tx_type: kind, amount,
            happened_at: happened, note: 'PRIVATE_NOTE', category_sync_id: cat,
            category_name: cname, category_kind: ckind, account_sync_id: 'a1',
            account_name: '现金', currency_code: 'CNY', native_amount: null,
            tx_index: idx, created_by_user_id: uid, source_change_id: 0,
            exclude_from_stats: ex, exclude_from_budget: 0,
          });
        });
      }
      let restoreAfterRequest: (() => void) | null = null;
      if (c.name === 'admin_rag_refresh_success') {
        const zh = await buildRagIndexBytes();
        ragFetchBytes = zh;
        const previousR2 = (h.env as Record<string, unknown>).R2;
        restoreAfterRequest = () => { (h.env as Record<string, unknown>).R2 = previousR2; };
        (h.env as Record<string, unknown>).R2 = makeRagR2(zh, zh, 'seed-hash');
        (h.env as Record<string, unknown>).RAG_INDEX_SOURCE_URL = 'https://example.com/rag';
        (h.env as Record<string, unknown>).EMBEDDING_MODEL = 'BAAI/bge-m3';
        resetRagService();
      }
      if (c.name === 'ai_ask_success') {
        const zh = await buildRagIndexBytes();
        const previousR2 = (h.env as Record<string, unknown>).R2;
        restoreAfterRequest = () => { (h.env as Record<string, unknown>).R2 = previousR2; };
        (h.env as Record<string, unknown>).R2 = makeRagR2(zh, zh, 'raw-hash');
        (h.env as Record<string, unknown>).EMBEDDING_API_KEY = 'sk-server';
        (h.env as Record<string, unknown>).EMBEDDING_BASE_URL = 'https://example.com/v1';
        (h.env as Record<string, unknown>).EMBEDDING_MODEL = 'BAAI/bge-m3';
        resetRagService();
        h.sqlite.prepare('UPDATE user_profiles SET ai_config_json = ? WHERE user_id = ?').run(AI_CONFIG_JSON, uid);
      }
      if (['admin_rag_refresh_success', 'ai_test_provider', 'ai_parse_text', 'ai_parse_image', 'ai_ask_success'].includes(c.name)) {
        if (!aiFetchReady) {
          originalFetch = globalThis.fetch;
          globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
            if (url.includes('example.com')) {
              const reqText = typeof init?.body === 'string' ? init.body : '';
              if (url.includes('/rag/docs-index.hash')) {
                return new Response('raw-hash\n', { status: 200 });
              }
              if (url.includes('/rag/docs-index.zh.sqlite') || url.includes('/rag/docs-index.en.sqlite')) {
                return new Response(ragFetchBytes!, { status: 200 });
              }
              if (url.endsWith('/embeddings')) {
                return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.1] }] }),
                  { status: 200, headers: { 'Content-Type': 'application/json' } });
              }
              if (reqText.includes('"stream":true')) {
                const sse = [
                  'data: {"choices":[{"delta":{"content":"在"}}]}',
                  'data: {"choices":[{"delta":{"content":"个人资料页"}}]}',
                  'data: {"choices":[{"delta":{"content":"点开 2FA。"}}]}',
                  'data: [DONE]',
                  '',
                ].join('\n\n');
                return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
              }
              const content = reqText.includes('test-model')
                ? 'hi-reply'
                : JSON.stringify({ tx_drafts: [AI_DRAFT] });
              return new Response(JSON.stringify({
                choices: [{ message: { content } }],
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return originalFetch!(input as never, init);
          }) as typeof fetch;
          aiFetchReady = true;
        }
        if (['ai_parse_text', 'ai_parse_image'].includes(c.name)) {
          h.sqlite.prepare('UPDATE user_profiles SET ai_config_json = ? WHERE user_id = ?').run(AI_CONFIG_JSON, uid);
        }
      }
      if (c.name === 'admin_logs') {
        const entry = (id: number, level: string, source: string, message: string, extra: Record<string, string> = {}) => ({
          id, level, source, message, timestamp: '2026-05-01T00:00:00Z', ...extra,
        });
        const logs = [
          entry(1, 'INFO', 'raw.test', 'hello raw log'),
          entry(2, 'WARNING', 'src.routers.sync', 'sync warn raw', {
            user_id: uid, ledger_id: 'L1-i', device_id: 'raw-device',
          }),
        ];
        const logStub = {
          fetch: async (input: string | URL) => {
            const u = new URL(String(input));
            if (u.pathname.endsWith('/log/get')) return Response.json({ logs, total: logs.length });
            return Response.json({ ok: true });
          },
        };
        const importDo = makeImportDo() as { get: () => typeof logStub };
        (h.env as Record<string, unknown>).BEECOUNT_DO = {
          idFromName: (name: string) => name,
          get: (id: string) => (id === 'log-global' ? logStub : importDo.get()),
        };
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${bearer}`, 'CF-Connecting-IP': '127.0.0.1' };
      if (c.request_headers) {
        for (const [k, v] of Object.entries(c.request_headers)) headers[k] = substitute(v, stepVars);
      }
      let sendBody: BodyInit | null = requestBody;
      if (c.multipart) {
        if (!(h.env as Record<string, unknown>).BEECOUNT_DO) {
          (h.env as Record<string, unknown>).BEECOUNT_DO = makeImportDo();
        }
        if (!(h.env as Record<string, unknown>).R2) {
          const store = new Map<string, Uint8Array>();
          (h.env as Record<string, unknown>).R2 = {
            put: async (key: string, value: ArrayBuffer | Uint8Array | string) => {
              const bytes = typeof value === 'string' ? new TextEncoder().encode(value)
                : value instanceof Uint8Array ? value : new Uint8Array(value);
              store.set(key, bytes);
            },
            get: async (key: string) => {
              const bytes = store.get(key);
              if (!bytes) return null;
              return {
                key,
                size: bytes.length,
                body: new Blob([bytes.slice()]).stream(),
                arrayBuffer: async () => bytes.slice().buffer,
              };
            },
            delete: async (key: string) => { store.delete(key); },
            head: async (key: string) => {
              const bytes = store.get(key);
              return bytes ? { key, size: bytes.length } : null;
            },
            list: async (opts?: { prefix?: string }) => {
              const prefix = opts?.prefix ?? '';
              return {
                objects: [...store.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ key: k, size: store.get(k)!.length })),
                truncated: false,
              };
            },
          };
        }
        const form = new FormData();
        for (const [k, v] of Object.entries(c.multipart.fields)) form.append(k, v);
        const f = c.multipart.file;
        form.append(f.field ?? 'file', new Blob([Buffer.from(f.content_base64, 'base64')], { type: f.mime }), f.name);
        sendBody = form;
      } else if (requestBody !== null) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await fetchApp(h.env, c.method ?? 'GET', path, headers, sendBody);
      if (restoreAfterRequest) restoreAfterRequest();
      const buf = Buffer.from(await res.arrayBuffer());
      if (c.body_arch) {
        // 上游用 Pillow/libjpeg 编码缩略图；Workers 用纯 JS 编码器，二进制字节属架构差异。
        // 仍校验状态、Content-Type 与 JPEG 可解码文件头。
        expect(res.status, c.name).toBe(c.status);
        expect(res.headers.get('content-type') || '').toBe(c.content_type);
        expect(buf[0]).toBe(0xff);
        expect(buf[1]).toBe(0xd8);
        return;
      }
      if (c.body_base64 !== undefined) {
        expect(res.status, c.name).toBe(c.status);
        expect(buf.toString('base64'), `${c.name} body`).toBe(c.body_base64);
        return;
      }
      // Response#text() 会吞掉 UTF-8 BOM；CSV 导出必须按原始字节保留 BOM。
      const text = new TextDecoder('utf-8', { ignoreBOM: true, fatal: false }).decode(buf);
      if (c.capture) {
        try {
          const parsed = JSON.parse(text);
          for (const [varName, src] of Object.entries(c.capture)) {
            const val = extractPath(parsed, src);
            if (typeof val === 'string') stepVars[varName] = val;
          }
        } catch { /* 非 JSON 响应 */ }
      }
      expect(res.status, c.name).toBe(c.status);
      const body = normalizeBody(text, uid, c.name);
      expect(body, `${c.name} body`).toBe(c.body);
    });
  }
});
