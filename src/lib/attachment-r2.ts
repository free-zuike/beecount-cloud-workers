/**
 * 附件在对象存储上的全部 key：原图 + 缩略图缓存。
 *
 * 缩略图缓存（GET /attachments/:id/thumbnail 生成，R2 key 见 attachmentThumbnailKey）
 * 早期没有任何删除路径：附件删除 / 账本删除 / clear-data / 数据清理都只删原图，
 * 缩略图永久残留在 R2，且数据清理的 B3 扫描不覆盖该前缀，用户也无从发现。
 * 所有删附件远端对象的地方统一走 deleteAttachmentObjects。
 */
import { deleteFromStorage } from './storage-adapter';

type StorageEnv = { R2?: R2Bucket };

/** 附件缩略图缓存 key（无 sha256 时 /thumbnail 不落缓存，返回 null） */
export function attachmentThumbnailKey(id: string, sha256: string | null | undefined): string | null {
  return sha256 ? `beecount/thumbnails/v1/${id}_${sha256}.jpg` : null;
}

/** 删除附件的远端对象：原图（R2 + 已配置的备份远端）与 R2 缩略图缓存。缩略图删除 best-effort。 */
export async function deleteAttachmentObjects(
  db: D1Database,
  env: StorageEnv,
  att: { id: string; sha256?: string | null; storage_path?: string | null },
): Promise<void> {
  if (att.storage_path) {
    await deleteFromStorage(db, env, att.storage_path.replace(/^beecount\//, ''));
  }
  const thumbKey = attachmentThumbnailKey(att.id, att.sha256);
  if (thumbKey && env.R2) {
    try { await env.R2.delete(thumbKey); } catch { /* 缩略图缓存删除失败不影响主流程 */ }
  }
}
