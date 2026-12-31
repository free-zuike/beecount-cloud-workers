import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { buildRouterApp, createLedger, insertRow, makeHarness, registerUser } from './mcp-harness';
import attachmentsRouter from '../src/routes/attachments';

function makeDelayedR2() {
  const store = new Map<string, Uint8Array>();
  let putCount = 0;
  let releaseFirst: (() => void) | null = null;
  const firstBlocked = new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (putCount >= 1) {
        clearInterval(timer);
        resolve();
      }
    }, 1);
  });
  const bucket = {
    put: async (key: string, value: Uint8Array | ArrayBuffer | string) => {
      putCount += 1;
      if (putCount === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      const bytes = typeof value === 'string'
        ? new TextEncoder().encode(value)
        : value instanceof Uint8Array ? value.slice() : new Uint8Array(value);
      store.set(key, bytes);
      return undefined as never;
    },
    get: async (key: string) => {
      const bytes = store.get(key);
      if (!bytes) return null;
      return { arrayBuffer: async () => bytes.slice().buffer } as never;
    },
    head: async (key: string) => {
      const bytes = store.get(key);
      return bytes ? { key, size: bytes.byteLength } as never : null;
    },
    delete: async (key: string) => { store.delete(key); return undefined as never; },
  };
  return {
    bucket: bucket as unknown as R2Bucket,
    store,
    firstBlocked,
    releaseBlockedPut: () => releaseFirst?.(),
  };
}

function uploadRequest(ledgerExternalId: string, bytes: Uint8Array) {
  const form = new FormData();
  form.append('ledger_id', ledgerExternalId);
  form.append('file', new Blob([bytes], { type: 'image/jpeg' }), 'photo.jpg');
  return { method: 'POST', body: form };
}

describe('POST /attachments/upload 并发同一文件', () => {
  it('慢请求先返回也不得删除另一个在途响应的附件（不出现文件缺失）', async () => {
    const h = makeHarness();
    registerUser(h, 'u1', 'u1@example.com');
    createLedger(h, 'u1', 'L1-i', 'L1', '主账本', 'CNY');
    const app = buildRouterApp(attachmentsRouter as never, '/api/v1/attachments', h.db);
    const r2 = makeDelayedR2();
    const env = { DB: h.db, JWT_SECRET: 'test-secret', R2: r2.bucket } as never;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 42, 43, 44, 0xff, 0xd9]);

    // 请求 1 的 R2 put 被卡住；请求 2 先完成上传并拿到 file_id
    const p1 = app.request('/api/v1/attachments/upload', uploadRequest('L1', bytes), env);
    await r2.firstBlocked;
    const p2 = app.request('/api/v1/attachments/upload', uploadRequest('L1', bytes), env);
    const res2 = await p2;
    expect(res2.status).toBe(200);
    const body2 = await res2.json() as { file_id: string };

    // 放行请求 1：旧逻辑会因时间戳更早而删掉请求 2 的行与 R2 对象
    r2.releaseBlockedPut();
    const res1 = await p1;
    expect(res1.status).toBe(200);
    const body1 = await res1.json() as { file_id: string };

    for (const fileId of [body1.file_id, body2.file_id]) {
      const row = h.sqlite.prepare('SELECT id, storage_path FROM attachment_files WHERE id = ?').get(fileId) as
        | { id: string; storage_path: string }
        | undefined;
      expect(row).toBeTruthy();
      expect(r2.store.has(`beecount/${row!.storage_path}`)).toBe(true);
    }
  });
});

describe('POST /attachments/upload 历史缺失附件自愈', () => {
  it('已有附件行但 R2 原件丢失时，重新上传同一文件补写回原存储路径', async () => {
    const h = makeHarness();
    registerUser(h, 'u1', 'u1@example.com');
    createLedger(h, 'u1', 'L1-i', 'L1', '主账本', 'CNY');
    const app = buildRouterApp(attachmentsRouter as never, '/api/v1/attachments', h.db);
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 8, 9, 0xff, 0xd9]);
    const sha = createHash('sha256').update(bytes).digest('hex');
    insertRow(h.sqlite, 'attachment_files', {
      id: 'att-broken',
      ledger_id: 'L1-i',
      user_id: 'u1',
      sha256: sha,
      size_bytes: bytes.length,
      mime_type: 'image/jpeg',
      file_name: 'photo.jpg',
      storage_path: 'attachments/L1/att-broken_photo.jpg',
      attachment_kind: 'transaction',
      created_at: '2026-01-01T00:00:00Z',
    });
    const store = new Map<string, Uint8Array>();
    const r2 = {
      put: async (key: string, value: Uint8Array) => { store.set(key, value.slice()); return undefined as never; },
      get: async (key: string) => {
        const b = store.get(key);
        return b ? { arrayBuffer: async () => b.slice().buffer } as never : null;
      },
      head: async (key: string) => {
        const b = store.get(key);
        return b ? { key, size: b.byteLength } as never : null;
      },
      delete: async (key: string) => { store.delete(key); return undefined as never; },
    } as unknown as R2Bucket;
    const env = { DB: h.db, JWT_SECRET: 'test-secret', R2: r2 } as never;

    const res = await app.request('/api/v1/attachments/upload', uploadRequest('L1', bytes), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { file_id: string };
    expect(body.file_id).toBe('att-broken');
    expect(store.has('beecount/attachments/L1/att-broken_photo.jpg')).toBe(true);
    const count = h.sqlite.prepare('SELECT COUNT(*) AS c FROM attachment_files').get() as { c: number };
    expect(count.c).toBe(1);
  });
});
