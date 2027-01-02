/**
 * FTP / SFTP 适配器自动化测试（mock TCP 客户端）：
 * - storage-adapter 正确解出 _secrets.password、套 savePath 前缀并调用客户端
 * - 客户端返回 false（上传失败）时 uploadToStorage 必须返回 ok:false
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealDb } from './helpers/realsql-db';

const ftpMocks = vi.hoisted(() => ({ createFtpClient: vi.fn() }));
const sftpMocks = vi.hoisted(() => ({ createSftpClient: vi.fn() }));

vi.mock('../src/lib/ftp', () => ({ createFtpClient: ftpMocks.createFtpClient }));
vi.mock('../src/lib/sftp', () => ({ createSftpClient: sftpMocks.createSftpClient }));

import { uploadToStorage, downloadFromStorage, deleteFromStorage } from '../src/lib/storage-adapter';

let sqlite: ReturnType<typeof createRealDb>['sqlite'];
let db: D1Database;

beforeEach(() => {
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
  ftpMocks.createFtpClient.mockReset();
  sftpMocks.createSftpClient.mockReset();
});

afterEach(() => sqlite.close());

const env = () => ({ DB: db } as { DB: D1Database; R2?: R2Bucket });

function seedRemote(backend: string, config: Record<string, unknown>): void {
  sqlite.prepare('INSERT INTO backup_remotes (name, backend_type, config_summary) VALUES (?, ?, ?)')
    .run(`${backend}-remote`, backend, JSON.stringify(config));
}

function makeClient(overrides: Record<string, unknown> = {}) {
  return {
    upload: vi.fn().mockResolvedValue(true),
    download: vi.fn().mockResolvedValue(new TextEncoder().encode('remote-file')),
    delete: vi.fn().mockResolvedValue(true),
    list: vi.fn().mockResolvedValue([]),
    listRecursive: vi.fn().mockResolvedValue([]),
    test: vi.fn().mockResolvedValue({ success: true, message: 'ok' }),
    ...overrides,
  };
}

describe('FTP 远端', () => {
  it('upload/download/delete 使用合并后的 _secrets 密码和 savePath 前缀', async () => {
    seedRemote('ftp', {
      host: 'ftp.example.test',
      port: '2121',
      username: 'bob',
      pass: '******',
      savePath: 'backup',
      _secrets: { pass: 'ftp-secret' },
    });
    const client = makeClient();
    ftpMocks.createFtpClient.mockReturnValue(client);

    const payload = new TextEncoder().encode('ftp payload');
    const up = await uploadToStorage(db, env(), 'docs/a.txt', payload, 'text/plain');
    expect(up).toEqual({ ok: true, key: 'ftp:1/docs/a.txt' });
    expect(ftpMocks.createFtpClient).toHaveBeenCalledWith({
      host: 'ftp.example.test', port: 2121, username: 'bob', password: 'ftp-secret',
    });
    expect(client.upload).toHaveBeenCalledWith('backup/beecount/docs/a.txt', payload);

    const down = await downloadFromStorage(db, env(), 'docs/a.txt');
    expect(down).toEqual(new TextEncoder().encode('remote-file'));
    expect(client.download).toHaveBeenCalledWith('backup/beecount/docs/a.txt');

    await deleteFromStorage(db, env(), 'docs/a.txt');
    expect(client.delete).toHaveBeenCalledWith('backup/beecount/docs/a.txt');
  });

  it('client.upload 返回 false 时上传失败（不误报成功）', async () => {
    seedRemote('ftp', { host: 'ftp.example.test', username: 'bob', pass: 'p' });
    const client = makeClient({ upload: vi.fn().mockResolvedValue(false) });
    ftpMocks.createFtpClient.mockReturnValue(client);
    const result = await uploadToStorage(db, env(), 'docs/fail.txt', new TextEncoder().encode('x'), 'text/plain');
    expect(result.ok).toBe(false);
    expect(client.upload).toHaveBeenCalledWith('beecount/docs/fail.txt', expect.any(Uint8Array));
  });
});

describe('SFTP 远端', () => {
  it('upload/download/delete 使用 private_key/password 与 root_path 前缀', async () => {
    seedRemote('sftp', {
      host: 'sftp.example.test',
      port: '2222',
      username: 'carol',
      pass: '******',
      root_path: 'srv/backups',
      _secrets: { pass: 'sftp-secret' },
    });
    const client = makeClient();
    sftpMocks.createSftpClient.mockReturnValue(client);

    const payload = new TextEncoder().encode('sftp payload');
    const up = await uploadToStorage(db, env(), 'docs/s.txt', payload, 'text/plain');
    expect(up).toEqual({ ok: true, key: 'sftp:1/docs/s.txt' });
    expect(sftpMocks.createSftpClient).toHaveBeenCalledWith({
      host: 'sftp.example.test', port: 2222, username: 'carol', password: 'sftp-secret', privateKey: undefined,
    });
    expect(client.upload).toHaveBeenCalledWith('srv/backups/beecount/docs/s.txt', payload);

    const down = await downloadFromStorage(db, env(), 'docs/s.txt');
    expect(down).toEqual(new TextEncoder().encode('remote-file'));
    expect(client.download).toHaveBeenCalledWith('srv/backups/beecount/docs/s.txt');

    await deleteFromStorage(db, env(), 'docs/s.txt');
    expect(client.delete).toHaveBeenCalledWith('srv/backups/beecount/docs/s.txt');
  });

  it('client.upload 返回 false 时上传失败（不误报成功）', async () => {
    seedRemote('sftp', { host: 'sftp.example.test', username: 'carol', pass: 'p' });
    const client = makeClient({ upload: vi.fn().mockResolvedValue(false) });
    sftpMocks.createSftpClient.mockReturnValue(client);
    const result = await uploadToStorage(db, env(), 'docs/fail.txt', new TextEncoder().encode('x'), 'text/plain');
    expect(result.ok).toBe(false);
  });
});
