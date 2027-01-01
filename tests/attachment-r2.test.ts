import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase } from '../src/db/schema';
import { attachmentThumbnailKey, deleteAttachmentObjects } from '../src/lib/attachment-r2';

// 缩略图缓存（GET /attachments/:id/thumbnail 写入 R2）此前没有任何删除路径：
// 附件删除 / 账本删除 / clear-data / 数据清理都只删原图。key 收敛到 attachmentThumbnailKey，
// 所有删附件远端对象的地方统一走 deleteAttachmentObjects（原图 + 缩略图缓存）。
let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
  await initializeDatabase(db);
});

afterEach(() => sqlite.close());

function makeR2(failThumbnail = false): { r2: R2Bucket; deleted: string[] } {
  const deleted: string[] = [];
  const r2 = {
    delete: async (key: string) => {
      deleted.push(key);
      if (failThumbnail && key.includes('thumbnails/')) throw new Error('simulated thumbnail unlink failure');
    },
  } as unknown as R2Bucket;
  return { r2, deleted };
}

const SHA = 'a'.repeat(64);

describe('attachmentThumbnailKey', () => {
  it('key = beecount/thumbnails/v1/<id>_<sha256>.jpg（/thumbnail 路由写缓存与删除共用同一来源）', () => {
    expect(attachmentThumbnailKey('f-1', SHA)).toBe(`beecount/thumbnails/v1/f-1_${SHA}.jpg`);
  });

  it('无 sha256 → null（路由不落缓存，也就没有缓存可删）', () => {
    expect(attachmentThumbnailKey('f-1', null)).toBeNull();
    expect(attachmentThumbnailKey('f-1', undefined)).toBeNull();
  });
});

describe('deleteAttachmentObjects', () => {
  it('原图 + 缩略图缓存都删；storage_path 带不带 beecount/ 前缀结果一致', async () => {
    const { r2, deleted } = makeR2();
    await deleteAttachmentObjects(db, { R2: r2 }, { id: 'f-1', sha256: SHA, storage_path: 'beecount/attachments/L1/a.png' });
    await deleteAttachmentObjects(db, { R2: r2 }, { id: 'f-1', sha256: SHA, storage_path: 'attachments/L1/a.png' });
    expect(deleted).toEqual([
      'beecount/attachments/L1/a.png',
      `beecount/thumbnails/v1/f-1_${SHA}.jpg`,
      'beecount/attachments/L1/a.png',
      `beecount/thumbnails/v1/f-1_${SHA}.jpg`,
    ]);
  });

  it('无 sha256 → 只删原图，不碰 thumbnails/', async () => {
    const { r2, deleted } = makeR2();
    await deleteAttachmentObjects(db, { R2: r2 }, { id: 'f-1', storage_path: 'attachments/L1/a.png' });
    expect(deleted).toEqual(['beecount/attachments/L1/a.png']);
  });

  it('无 storage_path → 只删缩略图缓存', async () => {
    const { r2, deleted } = makeR2();
    await deleteAttachmentObjects(db, { R2: r2 }, { id: 'f-1', sha256: SHA });
    expect(deleted).toEqual([`beecount/thumbnails/v1/f-1_${SHA}.jpg`]);
  });

  it('缩略图删除失败不抛（best-effort，不影响主流程）', async () => {
    const { r2 } = makeR2(true);
    await expect(
      deleteAttachmentObjects(db, { R2: r2 }, { id: 'f-1', sha256: SHA, storage_path: 'attachments/L1/a.png' }),
    ).resolves.toBeUndefined();
  });

  it('未配置 R2 → 不抛', async () => {
    await expect(
      deleteAttachmentObjects(db, {}, { id: 'f-1', sha256: SHA, storage_path: 'attachments/L1/a.png' }),
    ).resolves.toBeUndefined();
  });
});
