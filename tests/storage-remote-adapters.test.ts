/**
 * 远端存储适配器自动化测试（无需真实凭证）：
 * - WebDAV：真实 fetch 协议路径（PUT/GET/DELETE + Basic auth + savePath）
 * - OAuth2：Dropbox / OneDrive / Google Drive（token 刷新 + 上传/下载/删除请求与 _secrets 合并）
 * - 失败传播：OAuth 上传失败必须返回 ok:false（不能把返回对象当 boolean 恒真）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealDb } from './helpers/realsql-db';
import { uploadToStorage, downloadFromStorage, deleteFromStorage } from '../src/lib/storage-adapter';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;
let originalFetch: typeof fetch;

beforeEach(async () => {
  const real = createRealDb();
  sqlite = real.sqlite;
  db = real.db;
  sqlite.exec(`CREATE TABLE backup_remotes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    name TEXT,
    backend_type TEXT NOT NULL,
    config_summary TEXT,
    encrypted INTEGER DEFAULT 0
  )`);
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sqlite.close();
});

function seedRemote(backend: string, config: Record<string, unknown>): void {
  sqlite.prepare('INSERT INTO backup_remotes (name, backend_type, config_summary) VALUES (?, ?, ?)')
    .run(`${backend}-remote`, backend, JSON.stringify(config));
}

function bytesOf(body: unknown): Uint8Array {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body === undefined || body === null) return new Uint8Array();
  throw new Error(`unsupported body type: ${typeof body}`);
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers as HeadersInit | undefined).get(name);
}

const env = () => ({ DB: db } as { DB: D1Database; R2?: R2Bucket });

describe('WebDAV 远端（fetch 协议）', () => {
  it('upload/download/delete 使用合并后的 _secrets 密码与 savePath 前缀', async () => {
    seedRemote('webdav', {
      url: 'https://dav.example.test/root',
      user: 'alice',
      pass: '******',
      _secrets: { pass: 's3cret' },
      savePath: 'backup',
    });
    const store = new Map<string, Uint8Array>();
    const requests: Array<{ url: string; method: string; auth: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      requests.push({ url, method, auth: headerOf(init, 'authorization') });
      if (method === 'PUT') {
        store.set(url, bytesOf(init?.body));
        return new Response(null, { status: 201 });
      }
      if (method === 'GET') {
        const data = store.get(url);
        return data ? new Response(data, { status: 200 }) : new Response('', { status: 404 });
      }
      if (method === 'DELETE') {
        store.delete(url);
        return new Response(null, { status: 204 });
      }
      return new Response('', { status: 405 });
    }) as typeof fetch;

    const payload = new TextEncoder().encode('hello webdav');
    const up = await uploadToStorage(db, env(), 'docs/hello.txt', payload, 'text/plain');
    expect(up).toEqual({ ok: true, key: 'webdav:1/docs/hello.txt' });
    const expectedUrl = 'https://dav.example.test/root/backup/beecount/docs/hello.txt';
    expect(requests[0].url).toBe(expectedUrl);
    expect(requests[0].auth).toBe('Basic ' + Buffer.from('alice:s3cret').toString('base64'));
    expect(store.get(expectedUrl)).toEqual(payload);

    const down = await downloadFromStorage(db, env(), 'docs/hello.txt');
    expect(down).toEqual(payload);
    expect(requests[1].method).toBe('GET');
    expect(requests[1].auth).toBe('Basic ' + Buffer.from('alice:s3cret').toString('base64'));

    await deleteFromStorage(db, env(), 'docs/hello.txt');
    expect(requests[2].method).toBe('DELETE');
    expect(store.has(expectedUrl)).toBe(false);
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('OAuth2 远端（Dropbox / OneDrive / Google Drive，fetch 协议）', () => {
  it('Dropbox：带 folder_path 的上传/下载/删除路径正确，失败上传返回 ok:false', async () => {
    seedRemote('dropbox', {
      client_id: 'cid',
      client_secret: '******',
      token: '******',
      folder_path: 'arch',
      _secrets: {
        client_secret: 'csec',
        token: JSON.stringify({ refresh_token: 'rt-1' }),
      },
    });
    const store = new Map<string, Uint8Array>();
    const calls: Array<{ url: string; method: string; auth: string | null; arg: string | null }> = [];
    let failUpload = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const arg = headerOf(init, 'dropbox-api-arg');
      calls.push({ url, method, auth: headerOf(init, 'authorization'), arg });
      if (url === 'https://api.dropbox.com/oauth2/token') {
        expect(String(init?.body)).toContain('refresh_token=rt-1');
        expect(String(init?.body)).toContain('client_secret=csec');
        return jsonResponse({ access_token: 'at-dropbox' });
      }
      if (url === 'https://content.dropboxapi.com/2/files/upload') {
        if (failUpload) return new Response('boom', { status: 500 });
        const path = JSON.parse(arg || '{}').path as string;
        store.set(path, bytesOf(init?.body));
        return jsonResponse({});
      }
      if (url === 'https://content.dropboxapi.com/2/files/download') {
        const path = JSON.parse(arg || '{}').path as string;
        const data = store.get(path);
        return data ? new Response(data, { status: 200 }) : new Response('', { status: 404 });
      }
      if (url === 'https://api.dropboxapi.com/2/files/delete_v2') {
        const path = JSON.parse(String(init?.body || '{}')).path as string;
        store.delete(path);
        return jsonResponse({});
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const payload = new TextEncoder().encode('dropbox data');
    const up = await uploadToStorage(db, env(), 'docs/d.txt', payload, 'text/plain');
    expect(up.ok).toBe(true);
    expect(store.get('/arch/beecount/docs/d.txt')).toEqual(payload);
    expect(calls.find(c => c.url === 'https://content.dropboxapi.com/2/files/upload')?.auth).toBe('Bearer at-dropbox');

    const down = await downloadFromStorage(db, env(), 'docs/d.txt');
    expect(down).toEqual(payload);
    expect(store.has('/arch/beecount/docs/d.txt')).toBe(true);

    await deleteFromStorage(db, env(), 'docs/d.txt');
    expect(store.has('/arch/beecount/docs/d.txt')).toBe(false);

    // OAuth 上传失败不能被当成成功
    failUpload = true;
    const failed = await uploadToStorage(db, env(), 'docs/d2.txt', payload, 'text/plain');
    expect(failed.ok).toBe(false);
  });

  it('OneDrive：上传/下载/删除走 Graph API 且保留 folder_path', async () => {
    seedRemote('onedrive', {
      client_id: 'cid-od',
      client_secret: '******',
      token: '******',
      folder_path: 'arch',
      _secrets: {
        client_secret: 'csec-od',
        token: JSON.stringify({ refresh_token: 'rt-od' }),
      },
    });
    const store = new Map<string, Uint8Array>();
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      calls.push({ url, method, auth: headerOf(init, 'authorization') });
      if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
        expect(String(init?.body)).toContain('refresh_token=rt-od');
        return jsonResponse({ access_token: 'at-od' });
      }
      if (url.startsWith('https://graph.microsoft.com/v1.0/me/drive/root:') && url.endsWith(':/content')) {
        const path = decodeURI(url.slice('https://graph.microsoft.com/v1.0/me/drive/root:'.length, -':/content'.length));
        if (method === 'PUT') {
          store.set(path, bytesOf(init?.body));
          return jsonResponse({});
        }
        if (method === 'GET') {
          const data = store.get(path);
          return data ? new Response(data, { status: 200 }) : new Response('', { status: 404 });
        }
      }
      if (url.startsWith('https://graph.microsoft.com/v1.0/me/drive/root:') && url.endsWith(':') && method === 'DELETE') {
        const path = decodeURI(url.slice('https://graph.microsoft.com/v1.0/me/drive/root:'.length, -1));
        store.delete(path);
        return new Response(null, { status: 204 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const payload = new TextEncoder().encode('onedrive data');
    const up = await uploadToStorage(db, env(), 'docs/od.txt', payload, 'text/plain');
    expect(up.ok).toBe(true);
    expect(store.get('/arch/beecount/docs/od.txt')).toEqual(payload);
    expect(calls.find(c => c.url.includes('/me/drive/root:'))?.auth).toBe('Bearer at-od');

    const down = await downloadFromStorage(db, env(), 'docs/od.txt');
    expect(down).toEqual(payload);

    await deleteFromStorage(db, env(), 'docs/od.txt');
    expect(store.has('/arch/beecount/docs/od.txt')).toBe(false);
  });

  it('Google Drive：创建目录/可续传上传/按路径解析下载/删除', async () => {
    seedRemote('drive', {
      client_id: 'cid-gd',
      client_secret: '******',
      token: '******',
      folder_id: 'root-folder',
      _secrets: {
        client_secret: 'csec-gd',
        token: JSON.stringify({ refresh_token: 'rt-gd' }),
      },
    });
    const store = new Map<string, Uint8Array>(); // fileId -> content
    const folders = new Map<string, string>(); // parentId/name -> folderId
    const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
    let seq = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      calls.push({ url, method, auth: headerOf(init, 'authorization'), body: typeof init?.body === 'string' ? init.body : undefined });
      if (url === 'https://oauth2.googleapis.com/token') {
        expect(String(init?.body)).toContain('refresh_token=rt-gd');
        return jsonResponse({ access_token: 'at-gd' });
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
        // resolveDrivePathToId 或 uploadToDrive 的目录搜索
        const files = [...folders.entries()]
          .filter(([k]) => url.includes(encodeURIComponent(k.split('/').pop() || '')))
          .map(([, id]) => ({ id, name: 'folder', mimeType: 'application/vnd.google-apps.folder' }));
        if (url.includes(encodeURIComponent('hello.txt'))) {
          const fileId = [...store.keys()][0];
          return jsonResponse({ files: fileId ? [{ id: fileId, mimeType: 'text/plain' }] : [] });
        }
        return jsonResponse({ files });
      }
      if (url === 'https://www.googleapis.com/drive/v3/files' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; parents: string[] };
        const id = `folder-${++seq}`;
        folders.set(`${body.parents[0]}/${body.name}`, id);
        return jsonResponse({ id });
      }
      if (url === 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; parents: string[] };
        const id = `file-${++seq}`;
        store.set(id, new Uint8Array());
        (globalThis as any).__driveUpload = { id, name: body.name, parent: body.parents[0], url: `https://upload.example.test/${id}` };
        return new Response('', { status: 200, headers: { Location: `https://upload.example.test/${id}` } });
      }
      if (url.startsWith('https://upload.example.test/') && method === 'PUT') {
        const id = url.split('/').pop()!;
        store.set(id, bytesOf(init?.body));
        return jsonResponse({ id });
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.endsWith('?alt=media') && method === 'GET') {
        const id = url.slice('https://www.googleapis.com/drive/v3/files/'.length, -'?alt=media'.length);
        const data = store.get(id);
        return data ? new Response(data, { status: 200 }) : new Response('', { status: 404 });
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && method === 'DELETE') {
        const id = url.slice('https://www.googleapis.com/drive/v3/files/'.length);
        store.delete(id);
        return new Response(null, { status: 204 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const payload = new TextEncoder().encode('gdrive data');
    const up = await uploadToStorage(db, env(), 'docs/hello.txt', payload, 'text/plain');
    expect(up.ok).toBe(true);
    const uploadMeta = (globalThis as any).__driveUpload as { id: string; name: string; parent: string };
    expect(uploadMeta.name).toBe('hello.txt');
    expect(folders.get('root-folder/beecount')).toBeTruthy();
    const beecountFolderId = folders.get('root-folder/beecount')!;
    expect(folders.get(`${beecountFolderId}/docs`)).toBeTruthy();
    expect(store.get(uploadMeta.id)).toEqual(payload);

    const down = await downloadFromStorage(db, env(), 'docs/hello.txt');
    expect(down).toEqual(payload);

    await deleteFromStorage(db, env(), 'docs/hello.txt');
    expect(store.size).toBe(0);
    delete (globalThis as any).__driveUpload;
  });
});
