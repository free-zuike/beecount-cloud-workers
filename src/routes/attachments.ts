/**
 * 附件路由模块 - 实现 BeeCount Cloud 附件上传/下载接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /attachments 端点：
 * - POST   /attachments              - 上传附件
 * - GET    /attachments/:id          - 下载附件
 * - DELETE /attachments/:id          - 删除附件
 * - POST   /attachments/exists       - 批量检查附件是否存在
 *
 * 功能说明：
 * - 附件存储在外部 S3 兼容服务（如 AWS S3、MinIO、Cloudflare R2 等）
 * - 按 ledger_id 隔离附件访问权限
 * - 支持按 SHA256 去重（相同文件只存一份）
 * - 元数据存储在 D1 数据库中
 *
 * @module routes/attachments
 */

import { Hono } from 'hono';
import { serverLogger } from '../lib/logger';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { uploadToStorage, downloadFromStorage, deleteFromStorage, r2ObjectExists } from '../lib/storage-adapter';
import { attachmentThumbnailKey } from '../lib/attachment-r2';
import { formFileValue, formStringValue, readFormDataSafe } from '../lib/pydantic-form';
import { detectSafeImageMime } from '../lib/image-mime';
import { imagesToThumbnailJpeg, pngToThumbnailJpeg } from '../lib/image-thumbnail';
import { httpError, validationError } from '../lib/http-error';
import { apiValidator } from '../lib/api-validator';
import { requireAnyScopes } from '../middleware/scope';
import { toPydanticUtcIso } from '../lib/datetime';

/** 对齐上游 attachments._safe_file_name：取 basename、trim，空则 attachment.bin，截断 255。 */
function safeAttachmentFileName(raw: string | null | undefined, fallback = 'attachment.bin'): string {
  const base = String(raw || '').split('/').pop() || '';
  const trimmed = base.trim();
  return (trimmed || fallback).slice(0, 255);
}

function attachmentMaxUploadBytes(c: any): number {
  const raw = Number((c.env as Record<string, unknown>)?.ATTACHMENT_MAX_UPLOAD_BYTES ?? 64 * 1024 * 1024);
  return Number.isFinite(raw) && raw > 0 ? raw : 64 * 1024 * 1024;
}

// 附件统一以 attachments/{ledgerExternalId}/{fileId}_{fileName} 为 key
// （storage-adapter 内部会自动加 beecount/ 前缀，key 本身不含该前缀）
// 下载历史数据时可能遇到含 beecount/ 前缀的旧路径，需去掉后传给 adapter
function stripBeecountPrefix(key: string): string {
  return key.replace(/^beecount\//, '').replace(/^attachments\/attachments\//, 'attachments/');
}

/** 候选 R2 key 顺序：优先按 storage-adapter 实际写入的 beecount/ 前缀路径，
 * 命中后不再对每个缺失路径逐个 R2 get，避免每次下载/缩略图多打几次空请求。 */
function attachmentR2CandidateKeys(
  storagePath: string,
  ledgerExternalId: string | null | undefined,
  fileId: string,
  fileName: string | null | undefined,
): string[] {
  const normalized = storagePath.replace(/^attachments\/attachments\//, 'attachments/');
  const stripped = stripBeecountPrefix(storagePath);
  const candidates = [
    `beecount/${stripped}`,
    stripped,
    storagePath,
    normalized,
    `beecount/${normalized}`,
  ];
  if (ledgerExternalId && fileName) {
    candidates.push(
      `beecount/attachments/${ledgerExternalId}/${fileId}_${fileName}`,
      `attachments/${ledgerExternalId}/${fileId}_${fileName}`,
    );
  }
  if (fileName) candidates.push(`beecount/attachments/${fileId}_${fileName}`);
  return [...new Set(candidates.filter(Boolean))];
}

function thumbnailResponse(bytes: Uint8Array, mime: string): Response {
  return new Response(bytes.slice().buffer as ArrayBuffer, {
    headers: {
      'Content-Type': mime,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * 对齐上游 download_attachment 权限校验（download 与 thumbnail 共用）：
 * admin / 上传者本人 / user-global 共享账本 owner / 账本可访问成员。
 */
async function canAccessAttachment(
  db: D1Database,
  userId: string,
  row: { user_id: string | null; ledger_id: string | null },
): Promise<boolean> {
  const userRow = await db
    .prepare('SELECT is_admin FROM users WHERE id = ?')
    .bind(userId)
    .first<{ is_admin: number | null }>();
  if (Boolean(userRow?.is_admin) || row.user_id === userId) return true;

  if (row.ledger_id === null) {
    const shared = await db
      .prepare(
        `SELECT 1 AS ok FROM ledger_members caller
         JOIN ledger_members owner ON owner.ledger_id = caller.ledger_id
         WHERE caller.user_id = ? AND owner.user_id = ? AND owner.role = 'owner'
         LIMIT 1`
      )
      .bind(userId, row.user_id)
      .first();
    return Boolean(shared);
  }

  const access = await db
    .prepare('SELECT 1 AS ok FROM ledger_members WHERE ledger_id = ? AND user_id = ? LIMIT 1')
    .bind(row.ledger_id, userId)
    .first();
  return Boolean(access);
}

export function buildAttachmentHeaders(mimeType: string, fileName: string, size: number): HeadersInit {
  const mime = (mimeType || 'application/octet-stream').toLowerCase();
  const inlineSafe = /^(image\/(jpeg|png|webp|gif))$/.test(mime);
  const disposition = inlineSafe ? 'inline' : 'attachment';
  const encodedName = encodeURIComponent(fileName || 'attachment');
  return {
    'Content-Type': mime,
    'Content-Disposition': `${disposition}; filename*=UTF-8''${encodedName}`,
    'Content-Length': String(size),
    'Cache-Control': 'private, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
  };
}

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  R2?: R2Bucket;
  IMAGES?: ImagesBinding;
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_BUCKET_NAME?: string;
  S3_PATH_STYLE?: string;
  S3_CDN_DOMAIN?: string;
  BEECOUNT_DO?: DurableObjectNamespace;
};

type Variables = {
  userId: string;
};

const attachmentsRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// 上传附件处理函数（供 / 和 /upload 共用）
const handleUpload = async (c: any) => {
    const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
    if (denied) return denied;
    const userId = c.get('userId');
    const db = c.env.DB;

    try {
        const { formData, error: formError } = await readFormDataSafe(c);
        if (formError) return c.json({ detail: formError }, 400);
        const ledgerResult = formStringValue(formData.get('ledger_id'), 'ledger_id', true);
        const fileResult = formFileValue(formData.get('file'), 'file');
        const issues = [...ledgerResult.issues, ...fileResult.issues];
        if (issues.length) return validationError(c, issues);
        const file = fileResult.value!;
        const ledgerExternalId = ledgerResult.value!;

        serverLogger.info('src.routers.attachments', '[ATTACHMENT] Upload request received');
        serverLogger.info('src.routers.attachments', '[ATTACHMENT] File:', file?.name, 'Size:', file?.size);
        serverLogger.info('src.routers.attachments', '[ATTACHMENT] Ledger ID:', ledgerExternalId);

        // 对齐上游 upload_attachment：先解析账本（不存在/无权 → 404），再校验内容
        let ledger = await db
            .prepare('SELECT id, external_id FROM ledgers WHERE user_id = ? AND external_id = ?')
            .bind(userId, ledgerExternalId)
            .first() as { id: string; external_id: string } | null;

        if (!ledger) {
            ledger = await db
                .prepare('SELECT l.id, l.external_id FROM ledgers l JOIN ledger_members lm ON l.id = lm.ledger_id WHERE lm.user_id = ? AND l.external_id = ?')
                .bind(userId, ledgerExternalId)
                .first() as { id: string; external_id: string } | null;
        }

        if (!ledger) {
            return httpError(c, 404, 'Ledger not found');
        }

        const fileBuffer = await file.arrayBuffer();
        if (!fileBuffer.byteLength) {
            return httpError(c, 400, 'Attachment file is empty');
        }
        const MAX_UPLOAD_BYTES = attachmentMaxUploadBytes(c);
        if (fileBuffer.byteLength > MAX_UPLOAD_BYTES) {
            return httpError(c, 413, 'Attachment upload too large');
        }

        const hashBuffer = await crypto.subtle.digest('SHA-256', fileBuffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        const sha256Hash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

        const mimeType = file.type || 'application/octet-stream';
        const actualFileName = safeAttachmentFileName(file.name);
        const size = fileBuffer.byteLength;

        const existing = await db
            .prepare(
                `SELECT id, sha256, size_bytes, mime_type, file_name, storage_path, created_at
                 FROM attachment_files
                 WHERE sha256 = ? AND ledger_id = ? AND attachment_kind = 'transaction'
                 ORDER BY created_at ASC, id ASC LIMIT 1`
            )
            .bind(sha256Hash, ledger.id)
            .first() as {
                id: string; sha256: string; size_bytes: number;
                mime_type: string | null; file_name: string | null;
                storage_path: string | null; created_at: string;
            } | null;

        let now: string;
        let effectiveFileId: string;
        if (existing) {
            // 历史坏数据修复：记录还在但 R2 原件已丢失时，重新上传同一文件
            // 不能只返回旧 id（否则永远缺失），把字节补写回原存储路径。
            if (existing.storage_path) {
                const storagePath = stripBeecountPrefix(existing.storage_path);
                const available = await r2ObjectExists(c.env, storagePath);
                if (available === false) {
                    const repair = await uploadToStorage(
                        db, c.env, storagePath, new Uint8Array(fileBuffer),
                        existing.mime_type || mimeType,
                    );
                    if (!repair.ok) {
                        serverLogger.error('src.routers.attachments', '[ATTACHMENT] Repair upload failed: no available storage', { storagePath });
                        return httpError(c, 503, 'Failed to upload attachment (no available storage)');
                    }
                    serverLogger.info('src.routers.attachments', '[ATTACHMENT] Repaired missing attachment object:', storagePath);
                }
            }
            now = existing.created_at;
            effectiveFileId = existing.id;
        } else {
            const fileId = randomUUID();

            // 统一附件 key：attachments/{ledgerExternalId}/{fileId}_{fileName}
            // storage-adapter 内部会加 beecount/ 前缀并回退到所有备份远端
            const storageKey = `attachments/${ledger.external_id}/${fileId}_${actualFileName}`;
            const uploadResult = await uploadToStorage(db, c.env, storageKey, new Uint8Array(fileBuffer), mimeType);
            if (!uploadResult.ok) {
                serverLogger.error('src.routers.attachments', '[ATTACHMENT] Upload failed: no available storage', { storageKey });
                return httpError(c, 503, 'Failed to upload attachment (no available storage)');
            }
            serverLogger.info('src.routers.attachments', '[ATTACHMENT] Upload ok:', storageKey);

            // 上传完成后再生成 created_at，避免慢请求带着更早时间戳插入后
            // 反过来成为“最早行”，导致另一个已完成上传的响应 id 被当成重复项。
            now = new Date().toISOString();
            await db
                .prepare(
                    `INSERT INTO attachment_files
                     (id, ledger_id, user_id, sha256, size_bytes, mime_type, file_name, storage_path, attachment_kind, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'transaction', ?)`
                )
                .bind(fileId, ledger.id, userId, sha256Hash, size, mimeType, actualFileName, storageKey, now)
                .run();

            // 并发上传兜底：统一返回最早插入的行 id（不在此处删除重复行/存储）。
            // 上传响应先于客户端 sync 推送到达；此时交易尚未引用该 fileId，
            // 若立即 sweep 会把另一个在途响应的附件删除，造成“文件缺失”。
            const canonical = await db
                .prepare(
                    `SELECT id FROM attachment_files
                     WHERE sha256 = ? AND ledger_id = ? AND attachment_kind = 'transaction'
                     ORDER BY created_at ASC, id ASC LIMIT 1`
                )
                .bind(sha256Hash, ledger.id)
                .first() as { id: string } | null;
            effectiveFileId = canonical?.id ?? fileId;
        }

        // 对齐原版：附件不写 sync_changes（App 不识别 attachment 实体类型，
        // 附件信息通过交易 payload 的 attachments 字段同步）

        if (existing) {
            return c.json({
                file_id: existing.id,
                ledger_id: ledger.external_id,
                sha256: existing.sha256,
                size: existing.size_bytes,
                mime_type: existing.mime_type,
                file_name: existing.file_name,
                created_at: toPydanticUtcIso(existing.created_at) ?? existing.created_at,
            });
        }
        return c.json({
            file_id: effectiveFileId,
            ledger_id: ledger.external_id,
            sha256: sha256Hash,
            size,
            mime_type: mimeType,
            file_name: actualFileName,
            created_at: toPydanticUtcIso(now) ?? now,
        });
    } catch (error) {
        serverLogger.error('src.routers.attachments', '[ATTACHMENT] Upload error:', error);
        return httpError(c, 500, 'Failed to upload attachment');
    }
};

// POST /attachments/upload - APP 兼容端点
attachmentsRouter.post('/upload', async (c) => {
    return handleUpload(c);
});

// POST /attachments/batch-exists - 批量检查附件是否存在
const AttachmentBatchExistsSchema = z.object({
    ledger_id: z.string(),
    sha256_list: z.array(z.string()).default([]),
});

attachmentsRouter.post('/batch-exists', apiValidator('json', AttachmentBatchExistsSchema), async (c) => {
    const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
    if (denied) return denied;
    const userId = c.get('userId');
    const db = c.env.DB;

    try {
        const body = c.req.valid('json');
        const ledgerExternalId = body.ledger_id;
        const sha256List = body.sha256_list;

        let ledger = await db
            .prepare('SELECT id FROM ledgers WHERE user_id = ? AND external_id = ?')
            .bind(userId, ledgerExternalId)
            .first<{ id: string }>();

        // 支持共享账本
        if (!ledger) {
            ledger = await db
                .prepare('SELECT l.id FROM ledgers l JOIN ledger_members lm ON l.id = lm.ledger_id WHERE lm.user_id = ? AND l.external_id = ?')
                .bind(userId, ledgerExternalId)
                .first<{ id: string }>();
        }

        if (!ledger) {
            return httpError(c, 404, 'Ledger not found');
        }

        const wanted = sha256List
            .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
            .map(v => v.trim().toLowerCase());
        if (wanted.length === 0) return c.json({ items: [] });

        const results: any[] = [];
        for (const sha256 of wanted) {
            const existing = await db
                .prepare(
                    `SELECT id, file_name, mime_type, size_bytes, created_at
                     FROM attachment_files
                     WHERE sha256 = ? AND ledger_id = ?`
                )
                .bind(sha256, ledger.id)
                .first<{ id: string; file_name: string; mime_type: string | null; size_bytes: number; created_at: string }>();

            if (existing) {
                results.push({
                    sha256,
                    exists: true,
                    file_id: existing.id,
                    size: existing.size_bytes,
                    mime_type: existing.mime_type,
                });
            } else {
                results.push({
                    sha256,
                    exists: false,
                    file_id: null,
                    size: null,
                    mime_type: null,
                });
            }
        }

        // 对齐上游信封：{items:[...]}（前端 api-client 的 AttachmentBatchExistsResponse 亦为 items）
        return c.json({ items: results });
    } catch (error) {
        serverLogger.error('src.routers.attachments', '[ATTACHMENT] Batch exists error:', error);
        return httpError(c, 500, 'Failed to check attachments');
    }
});

// POST /attachments - Web 端上传附件

// GET /attachments/:id - 下载附件
attachmentsRouter.get('/:id', async (c) => {
    const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
    if (denied) return denied;
    const userId = c.get('userId');
    const db = c.env.DB;
    const fileId = c.req.param('id');

    const row = await db
        .prepare(
            `SELECT a.id, a.sha256, a.size_bytes, a.mime_type, a.file_name, a.storage_path,
                    a.ledger_id, a.user_id, l.external_id as ledger_external_id
             FROM attachment_files a
             LEFT JOIN ledgers l ON a.ledger_id = l.id
             WHERE a.id = ?`
        )
        .bind(fileId)
        .first<{
            id: string;
            sha256: string;
            size_bytes: number;
            mime_type: string | null;
            file_name: string | null;
            storage_path: string;
            ledger_id: string | null;
            user_id: string | null;
            ledger_external_id: string | null;
        }>();

    if (!row) {
        return httpError(c, 404, 'Attachment not found');
    }
    if (!(await canAccessAttachment(db, userId, row))) {
        return httpError(c, 403, 'Attachment access forbidden');
    }

    // 先尝试 R2（附件存储在 R2 bucket）
    serverLogger.info('src.routers.attachments', '[ATTACH] R2 available:', !!c.env.R2, 'storage_path:', row.storage_path);
    if (c.env.R2) {
        const possiblePaths = attachmentR2CandidateKeys(
            row.storage_path,
            row.ledger_external_id,
            row.id,
            row.file_name,
        );
        for (const key of possiblePaths) {
            serverLogger.info('src.routers.attachments', '[ATTACH] Trying R2 key:', key);
            const obj = await c.env.R2.get(key);
            if (obj) {
                const mimeGuess = row.mime_type || 'application/octet-stream';
                serverLogger.info('src.routers.attachments', '[ATTACH] R2 found:', key, 'size:', obj.size, 'mime:', mimeGuess);
                return new Response(obj.body, {
                    headers: buildAttachmentHeaders(mimeGuess, row.file_name || 'attachment', obj.size),
                });
            }
        }
    }
    // R2 未命中：回退到 storage-adapter（自动遍历所有备份远端 S3/B2/WebDAV/FTP/SFTP）
    const fallbackKey = stripBeecountPrefix(row.storage_path);
    serverLogger.info('src.routers.attachments', '[ATTACH] R2 not found, trying backup remotes:', fallbackKey);
    const data = await downloadFromStorage(db, c.env, fallbackKey);
    if (data) {
        const mimeGuess = row.mime_type || 'application/octet-stream';
        return new Response(data.slice().buffer as ArrayBuffer, {
            headers: buildAttachmentHeaders(mimeGuess, row.file_name || 'attachment', data.byteLength),
        });
    }
    return httpError(c, 404, 'Attachment file missing');
});

// GET /attachments/:id/thumbnail - 缩略图（对齐上游 #129 attachment_thumbnail）
// 平台适配：上游用 Pillow 生成 640×640 JPEG 并落盘缓存；Workers 使用 Images binding 生成，
// 并把结果缓存到 R2（`beecount/thumbnails/v1/{fileId}_{sha256}.jpg`），避免每次重新读取
// 原图 + 变换；无 binding 或额度/临时异常时回退纯 JS PNG / 原图。非图片返回 415。
attachmentsRouter.get('/:id/thumbnail', async (c) => {
    const denied = requireAnyScopes(c, ['app_write', 'web_read', 'web_write'], []);
    if (denied) return denied;
    const userId = c.get('userId');
    const db = c.env.DB;
    const fileId = c.req.param('id');

    const row = await db
        .prepare(
            `SELECT a.id, a.sha256, a.mime_type, a.file_name, a.ledger_id, a.user_id,
                    a.storage_path, l.external_id as ledger_external_id
             FROM attachment_files a
             LEFT JOIN ledgers l ON a.ledger_id = l.id
             WHERE a.id = ?`
        )
        .bind(fileId)
        .first<{
            id: string;
            sha256: string | null;
            mime_type: string | null;
            file_name: string | null;
            ledger_id: string | null;
            user_id: string | null;
            storage_path: string | null;
            ledger_external_id: string | null;
        }>();

    if (!row) {
        return httpError(c, 404, 'Attachment not found');
    }
    if (!(await canAccessAttachment(db, userId, row))) {
        return httpError(c, 403, 'Attachment access forbidden');
    }

    const cacheKey = attachmentThumbnailKey(row.id, row.sha256);

    // 顺序对齐上游：先确认原图存在（missing → 404），再读缩略图缓存，最后才解码/变换。
    let bytes: Uint8Array | null = null;
    let r2OriginalKey: string | null = null;
    if (c.env.R2 && row.storage_path) {
        const candidateKeys = attachmentR2CandidateKeys(
            row.storage_path,
            row.ledger_external_id,
            fileId,
            row.file_name,
        );
        if (typeof c.env.R2.head === 'function') {
            for (const key of candidateKeys) {
                const head = await c.env.R2.head(key);
                if (head) { r2OriginalKey = key; break; }
            }
        } else {
            // 兼容没有 head 的旧 mock/适配层；生产 R2 一定支持 head。
            for (const key of candidateKeys) {
                const obj = await c.env.R2.get(key);
                if (obj) {
                    r2OriginalKey = key;
                    bytes = new Uint8Array(await obj.arrayBuffer());
                    break;
                }
            }
        }
        if (r2OriginalKey && cacheKey) {
            try {
                const cached = await c.env.R2.get(cacheKey);
                if (cached) {
                    const cachedBytes = new Uint8Array(await cached.arrayBuffer());
                    if (cachedBytes.length > 0) {
                        return thumbnailResponse(cachedBytes, 'image/jpeg');
                    }
                }
            } catch (err) {
                serverLogger.warn(
                    'src.routers.attachments',
                    `[ATTACH] Read thumbnail cache failed: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        }
        if (r2OriginalKey && !bytes) {
            const obj = await c.env.R2.get(r2OriginalKey);
            if (obj) bytes = new Uint8Array(await obj.arrayBuffer());
        }
    }
    if (!bytes && row.storage_path) {
        const data = await downloadFromStorage(db, c.env, stripBeecountPrefix(row.storage_path));
        bytes = data ?? null;
    }
    if (!bytes || bytes.length === 0) {
        return httpError(c, 404, 'Attachment file missing');
    }

    // 上游用 Pillow 实际解码字节判断可预览性（与存储 mime/扩展名无关）
    const detectedMime = detectSafeImageMime(bytes);
    let thumbBytes: Uint8Array | null = null;
    let thumbMime = 'image/jpeg';
    let generatedJpeg = false;

    if (c.env.IMAGES) {
        try {
            thumbBytes = await imagesToThumbnailJpeg(c.env.IMAGES, bytes);
            thumbMime = 'image/jpeg';
            generatedJpeg = true;
        } catch (err) {
            const code = (err as { code?: number } | null)?.code;
            if (code === 9412) {
                return httpError(c, 415, 'Attachment format cannot be previewed');
            }
            serverLogger.warn(
                'src.routers.attachments',
                `[ATTACH] Images binding thumbnail failed: code=${code ?? '-'} message=${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    if (!thumbBytes) {
        if (!detectedMime) {
            return httpError(c, 415, 'Attachment format cannot be previewed');
        }
        if (detectedMime === 'image/png') {
            const jpeg = await pngToThumbnailJpeg(bytes);
            if (!jpeg) return httpError(c, 415, 'Attachment format cannot be previewed');
            thumbBytes = jpeg;
            thumbMime = 'image/jpeg';
            generatedJpeg = true;
        } else {
            thumbBytes = bytes;
            thumbMime = detectedMime;
        }
    }

    if (generatedJpeg && cacheKey && r2OriginalKey && c.env.R2) {
        try {
            await c.env.R2.put(cacheKey, thumbBytes, { httpMetadata: { contentType: 'image/jpeg' } });
        } catch (err) {
            serverLogger.warn(
                'src.routers.attachments',
                `[ATTACH] Write thumbnail cache failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    return thumbnailResponse(thumbBytes, thumbMime);
});

// DELETE /attachments/:id - 删除附件

// POST /attachments/exists - 批量检查附件是否存在
const AttachmentExistsRequestSchema = z.object({
    checks: z.array(z.object({
        sha256: z.string(),
        ledger_id: z.string(),
    })),
});


// POST /attachments/category-icons/upload - 分类图标上传（user-global，无 ledger_id）
attachmentsRouter.post('/category-icons/upload', async (c) => {
    const denied = requireAnyScopes(c, ['app_write', 'web_write'], []);
    if (denied) return denied;
    const userId = c.get('userId');
    const db = c.env.DB;

    try {
        const { formData, error: formError } = await readFormDataSafe(c);
        if (formError) return c.json({ detail: formError }, 400);
        const fileResult = formFileValue(formData.get('file'), 'file');
        if (fileResult.issues.length) return validationError(c, fileResult.issues);
        const file = fileResult.value!;

        const fileBuffer = await file.arrayBuffer();
        if (!fileBuffer.byteLength) {
            return httpError(c, 400, 'Attachment file is empty');
        }
        if (fileBuffer.byteLength > attachmentMaxUploadBytes(c)) {
            return httpError(c, 413, 'Attachment upload too large');
        }

        const fileBytes = new Uint8Array(fileBuffer);
        const hashBuffer = await crypto.subtle.digest('SHA-256', fileBuffer);
        const sha256Hash = Array.from(new Uint8Array(hashBuffer))
            .map(b => b.toString(16).padStart(2, '0')).join('');
        const fileName = safeAttachmentFileName(file.name, 'category_icon.png');
        const mimeType = file.type || null;
        const size = fileBuffer.byteLength;

        // 去重：同一用户同SHA256的category_icon不重复创建
        const existing = await db.prepare(
            `SELECT id, sha256, size_bytes, mime_type, file_name, created_at
             FROM attachment_files WHERE user_id = ? AND sha256 = ? AND attachment_kind = ?`
        ).bind(userId, sha256Hash, 'category_icon').first<{
            id: string; sha256: string; size_bytes: number;
            mime_type: string | null; file_name: string | null; created_at: string;
        }>();
        if (existing) {
            return c.json({
                file_id: existing.id,
                ledger_id: '',
                sha256: existing.sha256,
                size: existing.size_bytes,
                mime_type: existing.mime_type,
                file_name: existing.file_name,
                created_at: existing.created_at,
            });
        }

        const r2Key = `category-icons/${userId}/${randomUUID()}_${fileName}`;

        // 上传到 storage-adapter（R2 优先，回退所有备份远端）
        const uploadResult = await uploadToStorage(db, c.env, r2Key, fileBytes, mimeType || 'application/octet-stream');
        if (!uploadResult.ok) {
            serverLogger.error('src.routers.attachments', '[ATTACH] Category icon upload failed: no available storage');
            return httpError(c, 503, 'Upload failed: no available storage');
        }

        const now = new Date().toISOString();
        const fileId = randomUUID();

        await db.prepare(
            `INSERT INTO attachment_files
             (id, ledger_id, user_id, sha256, size_bytes, mime_type, file_name, storage_path, attachment_kind, created_at)
             VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'category_icon', ?)`
        ).bind(fileId, userId, sha256Hash, size, mimeType, fileName, r2Key, now).run();

        serverLogger.info('src.routers.attachments', '[ATTACH] Category icon upload: name=', file.name, 'type=', file.type, 'size=', file.size);
        const result = {
            file_id: fileId,
            ledger_id: '',
            sha256: sha256Hash,
            size: Number(size),
            mime_type: mimeType,
            file_name: String(fileName),
            created_at: String(now),
        };
        serverLogger.info('src.routers.attachments', '[ATTACH] Category icon upload response:', JSON.stringify(result));
        return c.json(result);
    } catch (error) {
        serverLogger.error('src.routers.attachments', '[ATTACHMENT] Category icon upload error:', error);
        return httpError(c, 500, `Upload failed: ${(error as Error).message}`);
    }
});

export default attachmentsRouter;
