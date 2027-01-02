/**
 * 备份执行�?- 提取公共的备份执行逻辑
 *
 * �?src/index.ts（定时任务）�?src/routes/admin_backup.ts（管理员手动触发）共�?
 */

import { uploadToS3, listS3Objects, deleteS3Object, downloadFromS3 } from '../lib/s3';
import { createFtpClient } from '../lib/ftp';
import { createSftpClient } from '../lib/sftp';
import { createTarGz, type TarEntrySource } from '../lib/tar';
import { createEncryptedZipStream } from '../lib/zip-lib';
import { exportD1ToSqlite, DEFAULT_EXCLUDED_TABLES } from '../lib/sqlite-writer';
import { downloadFromStorage } from '../lib/storage-adapter';
import { parseRemoteConfigWithSecrets } from '../lib/backup-remote-config';

/**
 * 用 sql.js 改写 db.sqlite3 的 attachment_files.storage_path 为原版固定绝对路径
 * /data/attachments/<user>/<ledger>/<sha[:2]>/<fileId>_<name>（对齐原版 Docker 部署
 * ATTACHMENT_STORAGE_DIR=/data/attachments）。tar 附件用相对路径 attachments/...，
 * 解压后 rsync 到 /data 即命中。
 * cleanupTables：顺带清空的运维表（不存在则跳过）——原版 VACUUM INTO 前清表，
 * 这里与改写合并为同一个 sql.js 会话，整条打包路径只加载一次 sql.js（内存大头）。
 */
async function rewriteSqliteAttachmentPaths(
  sqliteBytes: Uint8Array,
  storagePathRewrite: Map<string, string>,
  avatarFileIdRewrite?: Map<string, string>,
  cleanupTables?: string[],
): Promise<Uint8Array> {
  const hasRewrite = storagePathRewrite.size > 0 || (avatarFileIdRewrite && avatarFileIdRewrite.size > 0);
  if (!hasRewrite && (!cleanupTables || cleanupTables.length === 0)) return sqliteBytes;
  try {
    const initSqlJs = (await import('sql.js/dist/sql-asm.js')).default;
    if (typeof self !== 'undefined' && !(self as any).location) {
      (self as any).location = { href: 'http://localhost/', origin: 'http://localhost', protocol: 'http:', host: 'localhost', hostname: 'localhost', port: '80', pathname: '/', search: '', hash: '' };
    }
    const SQL = await initSqlJs();
    const db = new SQL.Database(sqliteBytes);
    try {
      for (const t of cleanupTables ?? []) {
        try { db.run(`DELETE FROM "${t}"`); } catch { /* 表不存在则跳过 */ }
      }
      for (const [id, newPath] of storagePathRewrite) {
        db.run(`UPDATE attachment_files SET storage_path = ? WHERE id = ?`, [newPath, id]);
      }
      // 头像：原版 user_profiles.avatar_file_id 存纯文件名 avatar_<uuid>.<ext>，
      // worker 存完整路径 avatars/<userId>/<uuid> —— 改写为原版格式，恢复后命中
      if (avatarFileIdRewrite) {
        for (const [uid, newName] of avatarFileIdRewrite) {
          db.run(`UPDATE user_profiles SET avatar_file_id = ? WHERE user_id = ?`, [newName, uid]);
        }
      }
      return db.export();
    } finally {
      db.close();
    }
  } catch (err) {
    console.error(`[Backup] rewriteSqliteAttachmentPaths failed (keeping original sqlite): ${(err as Error).message}`);
    return sqliteBytes;
  }
}
import { APP_VERSION } from '../version';
import { computeRetentionDeletes, filterBackupFiles } from './backup-retention';
import { uploadToOAuth2Provider, listOAuth2Files, deleteOAuth2File, refreshAccessToken } from '../lib/oauth2-storage';


// ===========================
// WebDAV 工具函数
// ===========================

function buildWebDavAuth(username: string, password: string): string {
  return 'Basic ' + btoa(`${username}:${password}`);
}

function normalizeWebDavUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

async function webdavPropfind(url: string, auth: string, depth: number = 0): Promise<{ ok: boolean; status: number; body: string }> {
  const response = await fetch(url, {
    method: 'PROPFIND',
    headers: {
      'Authorization': auth,
      'Depth': String(depth),
      'Content-Type': 'application/xml',
    },
  });
  const body = await response.text().catch(() => '');
  return { ok: response.ok, status: response.status, body };
}

async function webdavMkcol(url: string, auth: string): Promise<{ ok: boolean; status: number }> {
  const response = await fetch(url, {
    method: 'MKCOL',
    headers: {
      'Authorization': auth,
    },
  });
  return { ok: response.ok || response.status === 405, status: response.status };
}

async function webdavPut(url: string, auth: string, content: string | Uint8Array): Promise<{ ok: boolean; status: number; message: string }> {
  const body = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const response = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': auth,
      'Content-Type': 'application/gzip',
      'Content-Length': String(body.length),
    },
    body,
  });
  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    return { ok: false, status: response.status, message: `PUT failed: HTTP ${response.status} ${response.statusText} ${errorText}`.slice(0, 200) };
  }
  return { ok: true, status: response.status, message: 'Upload successful' };
}

async function webdavGet(url: string, auth: string): Promise<{ ok: boolean; status: number; body: string; message: string }> {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'Authorization': auth,
    },
  });
  const body = await response.text().catch(() => '');
  if (!response.ok) {
    return { ok: false, status: response.status, body: '', message: `GET failed: HTTP ${response.status} ${response.statusText}` };
  }
  return { ok: true, status: response.status, body, message: 'Download successful' };
}

async function ensureWebDavDirectory(url: string, auth: string): Promise<void> {
  const parts = url.split('/').filter(Boolean);
  let current = url.includes('://') ? `${new URL(url).protocol}//${new URL(url).host}` : '';
  for (let i = 0; i < parts.length - 1; i++) {
    if (!current.endsWith('/')) current += '/';
    current += parts[i];
    if (!current.endsWith('/')) current += '/';
    await webdavMkcol(current, auth);
  }
}

async function uploadToWebDav(
  baseUrl: string,
  username: string,
  password: string,
  filePath: string,
  content: string | Uint8Array
): Promise<{ ok: boolean; message: string }> {
  try {
    const normalizedBase = normalizeWebDavUrl(baseUrl);
    const auth = buildWebDavAuth(username, password);
    const fileUrl = `${normalizedBase}/${filePath.replace(/^\/+/, '')}`;
    const dirUrl = fileUrl.substring(0, fileUrl.lastIndexOf('/') + 1);

    if (dirUrl && dirUrl !== `${normalizedBase}/`) {
      await ensureWebDavDirectory(dirUrl, auth);
    }

    const result = await webdavPut(fileUrl, auth, content);
    if (!result.ok) {
      return { ok: false, message: result.message };
    }
    return { ok: true, message: `WebDAV upload successful: ${filePath}` };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    return { ok: false, message: `WebDAV upload error: ${errorMsg}` };
  }
}

export interface BackupResult {
  success: boolean;
  status?: 'succeeded' | 'partial' | 'failed';
  message: string;
  backupSize?: number;
  backupPath?: string;
  attachmentsUploaded?: number;
  /** 每个远端的上传结果（对齐上游 BackupRunTarget 独立状态；Workflow 据此更新 targets） */
  targets?: Array<{ remoteId: string; ok: boolean; message: string; bytes: number }>;
}

// ===========================
// AES-256 加密 ZIP �?使用 '../lib/zip-lib' �?createEncryptedZip（基�?@zip.js/zip.js�?
// ===========================

async function getEncryptionPassword(
  remoteConfig: Record<string, string>,
  db: D1Database
): Promise<string | null> {
  if (remoteConfig.zipryption_password) {
    return remoteConfig.zipryption_password;
  }

  if (remoteConfig.zipryption_key_id) {
    const setting = await db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .bind(`backup_encryption_key:${remoteConfig.zipryption_key_id}`)
      .first<{ value: string }>();
    if (setting) {
      return setting.value;
    }
  }

  return null;
}

/**
 * 需要备份的用户数据表（排除运维类表，与原版 db_snapshot.py DEFAULT_EXCLUDED_TABLES 对齐�?
 * 排除：backup_runs, backup_run_targets, sync_push_idempotency, audit_logs, refresh_tokens, mcp_call_logs
 * 保留：PAT 表（用户 LLM 配置依赖�? backup_remotes/schedules（配置保留）, 所有用户数据表
 */
/**
 * 需要备份的表（与原版 db_snapshot.py DEFAULT_EXCLUDED_TABLES 对齐：
 * 运维类表排除数据，schema 由 db.sqlite3 完整保留）
 */
const EXCLUDED_BACKUP_TABLES = new Set(DEFAULT_EXCLUDED_TABLES);

/** 获取全部业务表（排除 SQLite/D1 内部对象） */
async function listUserTables(db: D1Database): Promise<string[]> {
  const r = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%' ORDER BY name`).all<{ name: string }>();
  return (r.results || []).map(x => x.name);
}



/** 并行执行异步操作，限制并发数（对齐 D1/R2 的 6 连接限制） */
async function parallelMap<T, R>(
  items: T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency: number = 6,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const batchResults = await Promise.all(batch.map((item, j) => fn(item, i + j)));
    results.push(...batchResults);
  }
  return results;
}
const D1_BATCH_SIZE = 1000;

/**
 * 导出单张表的所有数据（分批查询，处�?D1 行数限制�?
 */
async function exportTable(db: D1Database, tableName: string): Promise<unknown[]> {
  const allRows: unknown[] = [];
  let offset = 0;
  while (true) {
    const result = await db
      .prepare(`SELECT * FROM ${tableName} LIMIT ? OFFSET ?`)
      .bind(D1_BATCH_SIZE, offset)
      .all();
    const rows = result.results || [];
    allRows.push(...rows);
    if (rows.length < D1_BATCH_SIZE) break;
    offset += D1_BATCH_SIZE;
  }
  return allRows;
}

/**
 * 收集附件（R2 + 所有备份远端）并按原版路径结构重映射。
 *
 * 上传端 uploadToStorage 会把附件写到 R2（若配置）并回退到所有已配置的
 * 备份远端（WebDAV/S3/B2/FTP/SFTP 等）—— 所以备份必须用 downloadFromStorage
 * 遍历全部存储，而不能只查 R2（否则 WebDAV 等远端上的附件会全部丢失）。
 *
 * 返回：
 *  - originalAttachments: Map<原版相对路径, bytes>（tar 内附件路径）
 *  - storagePathRewrite: Map<attachment_files.id, 原版绝对路径>（供改写 db 里的 storage_path）
 */
async function fetchR2Attachments(
  db: D1Database,
  r2: R2Bucket | undefined,
  userId: string,
): Promise<{ originalAttachments: Map<string, AttachmentSource>; storagePathRewrite: Map<string, string>; avatarFileIdRewrite: Map<string, string> }> {
  const originalAttachments = new Map<string, AttachmentSource>();
  const storagePathRewrite = new Map<string, string>();
  const avatarFileIdRewrite = new Map<string, string>();

  // 附件行 + 关联账本 external_id（原版路径需要 ledger_external_id）
  // 覆盖全部 kind：transaction 交易附件 + category_icon 分类图标
  // （原版备份把整个 attachment_storage_dir 打包，包含所有类型）
  const rows = await db.prepare(
    `SELECT a.id, a.user_id, a.ledger_id, a.sha256, a.file_name, a.storage_path, a.attachment_kind, l.external_id
     FROM attachment_files a LEFT JOIN ledgers l ON a.ledger_id = l.id
     WHERE a.user_id = ?`
  ).bind(userId).all<{
    id: string; user_id: string; ledger_id: string | null; sha256: string | null;
    file_name: string | null; storage_path: string | null; attachment_kind: string | null; external_id: string | null;
  }>();

  await parallelMap(rows.results, async (row) => {
    if (!row.storage_path) return;
    // 优先 R2 流式源（只取元数据 + 按需再 get 流，附件字节不进内存）；
    // R2 无此 key 时回退 downloadFromStorage 缓冲（罕见，远端兜底）
    let source: AttachmentSource | null = null;
    if (r2) {
      const r2Obj = await r2.get(row.storage_path);
      if (r2Obj) {
        const key = row.storage_path;
        source = {
          size: r2Obj.size,
          getStream: async () => {
            const o = await r2.get(key);
            if (!o) throw new Error(`attachment vanished from R2: ${key}`);
            return o.body;
          },
        };
      }
    }
    if (!source) {
      const data = await downloadFromStorage(db, { R2: r2 }, row.storage_path);
      if (!data) return;
      const buf = data;
      source = { size: buf.length, getStream: () => new Blob([buf]).stream() };
    }

    const userPart = row.user_id;
    const shaDir = (row.sha256 ?? '').slice(0, 2) || 'na';
    const fileName = row.file_name || row.id;

    // 按 kind 分流（对齐原版目录结构）：
    //  - transaction 交易附件 → attachments/<user>/<ledger_ext>/<sha[:2]>/<fileId>_<name>
    //  - category_icon 分类图标 → attachments/<user>/category-icons/<sha[:2]>/<fileId>_<name>
    //    （原版 attachments.py:234-237：root/user_id/category-icons/sha256[:2]/，无 ledger 维度）
    // db 里 storage_path 用原版固定绝对路径 /data/attachments/...（原版 Docker 部署
    // ATTACHMENT_STORAGE_DIR=/data/attachments 固定，下载按 Path(storage_path) 直读）。
    // 用户解压 tar 后把 attachments/ rsync 到 /data，附件落在 /data/attachments/... 即命中。
    const isIcon = row.attachment_kind === 'category_icon';
    const subDir = isIcon ? 'category-icons' : (row.external_id ?? row.ledger_id ?? 'unknown');
    const originalRel = `attachments/${userPart}/${subDir}/${shaDir}/${row.id}_${fileName}`;
    const originalAbs = `/data/attachments/${userPart}/${subDir}/${shaDir}/${row.id}_${fileName}`;

    originalAttachments.set(originalRel, source);
    storagePathRewrite.set(row.id, originalAbs);
  }, 6);

  // 头像：存在 user_profiles.avatar_file_id。原版路径 profile-avatars/<user>/avatar_<uuid4.hex>.<ext>
  // tar 内完整路径是 attachments/profile-avatars/<user>/avatar_<uuid4.hex>.<ext>
  // （attachment_storage_dir 整棵打包成 attachments/，profile-avatars 是它的子目录）。
  // 且原版恢复靠扩展名猜 MIME（_guess_mime_type 用 path.suffix）——所以这里必须补上扩展名，
  // 否则恢复到原版后头像全变 application/octet-stream。
  // worker 存量头像可能存为 avatars/<userId>/<uuid>（无后缀），下载后按字节魔数推断类型。
  // best-effort：user_profiles 表缺失（老库/测试 mock）或头像下载失败不阻断附件收集。
  try {
    const profile = await db.prepare(
      'SELECT avatar_file_id, avatar_version FROM user_profiles WHERE user_id = ? AND avatar_file_id IS NOT NULL AND avatar_file_id != ?'
    ).bind(userId, '').first<{ avatar_file_id: string; avatar_version: number }>();
    if (profile?.avatar_file_id) {
      const sp = profile.avatar_file_id;
      // 头像单文件小，保持缓冲（需要魔数猜扩展名）
      const data = await downloadFromStorage(db, { R2: r2 }, sp);
      if (data) {
        const ext = detectImageExt(data);
        const normalizedKey = sp.includes('/') ? sp : `avatars/${userId}/${sp}`;
        const baseName = normalizedKey.split('/').pop() || 'avatar';
        // 原版文件名：avatar_<uuid4.hex>.<ext>。保留文件名主体，套 avatar_ 前缀 + 补扩展名：
        // <uuid> → avatar_<uuid>.jpg（有后缀则保留，不再重复）
        const rawStem = baseName.replace(/^avatar_/, '');
        const stemWithExt = rawStem.includes('.') ? rawStem : `${rawStem}${ext ? `.${ext}` : ''}`;
        const originalName = `avatar_${stemWithExt}`;
        const buf = data;
        originalAttachments.set(`attachments/profile-avatars/${userId}/${originalName}`, { size: buf.length, getStream: () => new Blob([buf]).stream() });
        // 记录 avatar_file_id 改写（由 worker 的完整路径 → 原版纯文件名），恢复后原版
        // _avatar_root()/<user_id>/<avatar_file_id> 即可命中
        avatarFileIdRewrite.set(userId, originalName);
      }
    }
  } catch (err) {
    console.warn(`[Backup] avatar collect skipped: ${(err as Error).message}`);
  }

  console.log(`[Backup] attachments remapped to original layout: ${originalAttachments.size} files`);
  return { originalAttachments, storagePathRewrite, avatarFileIdRewrite };
}

/** 附件条目源：已知大小 + 按需取流（R2 流式 / 缓冲回退） */
type AttachmentSource = { size: number; getStream: () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>> };

/** 按字节魔数推断图片扩展名（jpg/png/webp/gif），用于原版恢复时猜 MIME */
function detectImageExt(data: Uint8Array): string {
  if (data.length < 4) return '';
  const b = (i: number) => data[i];
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return 'jpg';
  if (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) return 'png';
  if (b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46) return 'webp'; // RIFF....WEBP
  if (b(0) === 0x47 && b(1) === 0x49 && b(2) === 0x46) return 'gif';
  return '';
}

/**
 * 带重试的异步操作
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  delayMs: number = 1000,
  label: string = 'operation'
): Promise<T> {
  let lastError: Error | null = null;
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err as Error;
      console.error(`[Backup] ${label} failed (attempt ${i + 1}/${maxRetries}): ${lastError.message}`);
      if (i < maxRetries - 1) {
        await new Promise(resolve => setTimeout(resolve, delayMs * (i + 1)));
      }
    }
  }
  throw lastError;
}

export interface GeneratedBackup {
  backupBytes: Uint8Array;
  entries: TarEntrySource[];
  encrypted: boolean;
  backupSize: number;
  logLines: string[];
}

/**
 * 生成备份字节（与原版 fan-out 对齐：生成一次，上传到多个远端）
 *
 * 格式与原版 Python 备份完全一致（可互相恢复）：
 *   - db.sqlite3：标准 SQLite 二进制（sql.js 构建，等效原版 VACUUM INTO）
 *   - meta.json： 原版字段（schemaVersion/appVersion/createdAt/scheduleId/scheduleName/userId/includeAttachments）
 *   - db.json：  后向兼容 TS 旧恢复端（仅用于内部恢复路径，原版忽略）
 *   - attachments/：R2 附件原样
 * 未加密 → tar.gz；加密 → AES-256 ZIP（对齐原版 pyzipper WZ_AES，7-Zip/解压工具可直接开）
 */
export async function generateBackupBytes(
  db: D1Database,
  userId: string,
  ledgerId: string,
  r2?: R2Bucket,
  logFn?: (msg: string) => void,
  schedule?: { scheduleId: number | null; scheduleName: string | null },
  preSqliteBytes?: Uint8Array | null,
  jwtSecret?: string | null,
  skipAttachments?: boolean,
  cleanupTables?: string[],
  skipPacking?: boolean,
): Promise<GeneratedBackup> {
  const log = logFn || console.log;
  const logLines: string[] = [];
  const logWrap = (msg: string) => { log(msg); logLines.push(`[${new Date().toISOString()}] ${msg}`); };

  logWrap(`[Backup] Starting full database backup, user: ${userId}`);

  // 1. db.sqlite3（主格式，与原版 VACUUM INTO 等效）
  let sqliteBytes: Uint8Array | null = preSqliteBytes ?? null;
  if (sqliteBytes) {
    logWrap(`[Backup] db.sqlite3: ${sqliteBytes.length} bytes (pre-generated)`);
  } else {
    try {
      sqliteBytes = await exportD1ToSqlite(db, undefined, logWrap);
      logWrap(`[Backup] db.sqlite3: ${sqliteBytes.length} bytes`);
    } catch (err) {
      logWrap(`[Backup] db.sqlite3 generation failed: ${(err as Error).message}`);
    }
  }

  // 2. db.json（后向兼容 TS 旧恢复端 + R2 列表摘要）
  const tables: Record<string, unknown[]> = {};
  const tableNames = (await listUserTables(db)).filter(n => !EXCLUDED_BACKUP_TABLES.has(n));
  // 并行导出所有表：每次 6 张表并行查 D1，减小串行等待
  const tableResults = await parallelMap(tableNames, async (tableName) => {
    try {
      const rows = await withRetry(() => exportTable(db, tableName), 3, 1000, `export ${tableName}`);
      return { tableName, rows };
    } catch (err) {
      logWrap(`[Backup] Skipping ${tableName}: ${(err as Error).message}`);
      return { tableName, rows: null };
    }
  }, 6);
  for (const { tableName, rows } of tableResults) {
    if (rows && rows.length > 0) tables[tableName] = rows;
  }



  // 3. 附件（R2 + 所有备份远端，按原版路径结构重映射）
  //    上传端 uploadToStorage 会写到 R2 或回退到任一备份远端，所以无论是否配置
  //    R2 都要尝试收集（downloadFromStorage 内部自动遍历 R2 + 全部远端）。
  //    skipAttachments=true：调用方（DO backup-pack）已自行按 R2 key 收集附件，
  //    这里跳过避免重复下载（Workflow 路径）。
  let originalAttachments = new Map<string, AttachmentSource>();
  let storagePathRewrite = new Map<string, string>();
  let avatarFileIdRewrite = new Map<string, string>();
  if (!skipAttachments) {
    try {
      const res = await withRetry(() => fetchR2Attachments(db, r2, userId), 2, 2000, 'fetch attachments');
      originalAttachments = res.originalAttachments;
      storagePathRewrite = res.storagePathRewrite;
      avatarFileIdRewrite = res.avatarFileIdRewrite;
      logWrap(`[Backup] R2 attachments: ${originalAttachments.size} files (original layout)`);
    } catch (err) {
      logWrap(`[Backup] fetch attachments failed: ${(err as Error).message}`);
    }
  }

  // 4. 构建文件条目（供 tar.gz / ZIP 使用；原版解包后根目录直接是这些文件）
  //    附件条目为 {name, size, stream} 流式源：tar.gz 路径归档时逐张从存储流入，
  //    内存只占一块；加密 zip 路径由调用方 materializeEntries 物化。
  const now = new Date().toISOString();
  const entries: TarEntrySource[] = [];
  entries.push({ name: 'meta.json', data: new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, appVersion: APP_VERSION, createdAt: now, scheduleId: schedule?.scheduleId ?? null, scheduleName: schedule?.scheduleName ?? null, userId, includeAttachments: true }, null, 2)) });
  if (sqliteBytes) {
    // 改写 db.sqlite3 的 attachment_files.storage_path + user_profiles.avatar_file_id
    // 为原版格式（绝对路径 / 纯文件名），供原版恢复后按表读；同时清空运维表数据。
    sqliteBytes = await rewriteSqliteAttachmentPaths(sqliteBytes, storagePathRewrite, avatarFileIdRewrite, cleanupTables);
    entries.push({ name: 'db.sqlite3', data: sqliteBytes });
  }
  if (jwtSecret) entries.push({ name: '.jwt_secret', data: new TextEncoder().encode(jwtSecret) });
  // db.json 同样改写 attachment_files.storage_path + user_profiles.avatar_file_id
  if (tables['attachment_files'] && storagePathRewrite.size > 0) {
    tables['attachment_files'] = (tables['attachment_files'] as Array<Record<string, unknown>>).map(row => {
      const id = String(row.id ?? '');
      const newPath = storagePathRewrite.get(id);
      if (newPath) return { ...row, storage_path: newPath };
      return row;
    });
  }
  if (tables['user_profiles'] && avatarFileIdRewrite.size > 0) {
    tables['user_profiles'] = (tables['user_profiles'] as Array<Record<string, unknown>>).map(row => {
      const uid = String(row.user_id ?? '');
      const newName = avatarFileIdRewrite.get(uid);
      if (newName) return { ...row, avatar_file_id: newName };
      return row;
    });
  }
  // db.json 紧凑格式（无 pretty-print）——仅内部恢复/列表摘要用，原版忽略；省一半 JSON 文本内存
  entries.push({ name: 'db.json', data: new TextEncoder().encode(JSON.stringify({ backup_time: now, version: '1.0', schema_version: 1, user_id: userId, tables })) });
  for (const [key, value] of originalAttachments) entries.push({ name: key, size: value.size, stream: value.getStream });

  let backupBytes: Uint8Array;
  if (skipPacking) {
    // DO 打包路径不需要物化 backupBytes（流式生成归档），避免重复下载附件
    backupBytes = new Uint8Array(0);
  } else {
    backupBytes = await withRetry(() => createTarGz(entries), 2, 1000, 'create tar.gz');
  }
  logWrap(`[Backup] tar.gz created: ${backupBytes.length} bytes, ${Object.keys(tables).length} tables, attachments ${originalAttachments.size}`);

  return { backupBytes, entries, encrypted: false, backupSize: backupBytes.length, logLines };
}

/**
 * 列出远端存储中的文件（用�?retention 清理�?
 */
export async function listRemoteFiles(
  config: Record<string, string>,
): Promise<Array<{ Name?: string; Path?: string; IsDir?: boolean }>> {
  if (config.backend_type === 's3' || config.backend_type === 'b2') {
    const isB2 = config.backend_type === 'b2';
    const endpoint = config.endpoint || (isB2 ? 'https://s3.eu-central-003.backblazeb2.com' : 'https://s3.amazonaws.com');
    const bucket = config.bucket;
    const accessKey = isB2 ? (config.account || config.access_key_id)?.trim() : (config.access_key_id || config.key)?.trim();
    const secretKey = isB2 ? (config.key || config.secret_access_key)?.trim() : (config.secret_access_key || config.account)?.trim();
    const region = config.region || 'auto';
    let prefix = '';
    if (config.savePath && config.savePath !== 'custom') prefix = config.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (config.root_path) prefix = config.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    else prefix = 'beecount/';
    return await listS3Objects(endpoint, bucket!, accessKey!, secretKey!, region, prefix);
  }

  if (config.backend_type === 'r2' && config._r2Bucket) {
    const bucket = config._r2Bucket as unknown as R2Bucket;
    const prefix = 'beecount/backups/';
    const objects = await bucket.list({ prefix });
    return objects.objects.map(o => ({ Name: o.key, Path: o.key, IsDir: false }));
  }

  if (config.backend_type === 'webdav') {
    // WebDAV 列出文件（PROPFIND�?
    try {
      const baseUrl = config.url!;
      const username = config.username!;
      const password = config.password!;
      const auth = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
      const response = await fetch(baseUrl, {
        method: 'PROPFIND',
        headers: { 'Authorization': auth, 'Depth': 'infinity' },
      });
      if (!response.ok) return [];
      const text = await response.text();
      const items: Array<{ Name?: string; Path?: string; IsDir?: boolean }> = [];
      const hrefRegex = /<d:href>([^<]+)<\/d:href>/g;
      let match;
      while ((match = hrefRegex.exec(text)) !== null) {
        const href = match[1];
        const name = href.split('/').pop() || href;
        if (name) items.push({ Name: name, Path: href, IsDir: false });
      }
      return items;
    } catch {
      return [];
    }
  }

  if (config.backend_type === 'ftp') {
    const ftpClient = createFtpClient({
      host: config.host || config.hostname || '',
      port: parseInt(config.port || '21', 10),
      username: config.username || '',
      password: config.password || '',
    });
    let prefix = '';
    if (config.savePath && config.savePath !== 'custom') prefix = config.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (config.root_path) prefix = config.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    return await ftpClient.listRecursive(prefix);
  }

  if (config.backend_type === 'sftp') {
    const sftpClient = createSftpClient({
      host: config.host || config.hostname || '',
      port: parseInt(config.port || '22', 10),
      username: config.username || '',
      password: config.password || '',
      privateKey: config.private_key || config.privateKey,
    });
    let prefix = '';
    if (config.savePath && config.savePath !== 'custom') prefix = config.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (config.root_path) prefix = config.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    return await sftpClient.listRecursive(prefix);
  }

  if (config.backend_type === 'drive' || config.backend_type === 'onedrive' || config.backend_type === 'dropbox') {
    return await listOAuth2Files(config);
  }

  return [];
}

/**
 * 从远端删除文件（用于 retention 清理�?
 */
export async function deleteRemoteFile(
  config: Record<string, string>,
  fileName: string,
): Promise<boolean> {
  if (config.backend_type === 's3' || config.backend_type === 'b2') {
    const isB2 = config.backend_type === 'b2';
    const endpoint = config.endpoint || (isB2 ? 'https://s3.eu-central-003.backblazeb2.com' : 'https://s3.amazonaws.com');
    const bucket = config.bucket;
    const accessKey = isB2 ? (config.account || config.access_key_id)?.trim() : (config.access_key_id || config.key)?.trim();
    const secretKey = isB2 ? (config.key || config.secret_access_key)?.trim() : (config.secret_access_key || config.account)?.trim();
    const region = config.region || 'auto';
    // S3 list 返回完整 key（含前缀），直接使用 fileName 即可
    return await deleteS3Object(endpoint, bucket!, accessKey!, secretKey!, region, fileName);
  }

  if (config.backend_type === 'r2' && config._r2Bucket) {
    const bucket = config._r2Bucket as unknown as R2Bucket;
    try {
      await bucket.delete(fileName);
      return true;
    } catch {
      return false;
    }
  }

  if (config.backend_type === 'webdav') {
    try {
      const baseUrl = config.url!;
      const username = config.username!;
      const password = config.password!;
      const auth = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
      const response = await fetch(baseUrl + fileName, {
        method: 'DELETE',
        headers: { 'Authorization': auth },
      });
      return response.ok || response.status === 404;
    } catch {
      return false;
    }
  }

  if (config.backend_type === 'ftp') {
    const ftpClient = createFtpClient({
      host: config.host || config.hostname || '',
      port: parseInt(config.port || '21', 10),
      username: config.username || '',
      password: config.password || '',
    });
    let prefix = '';
    if (config.savePath && config.savePath !== 'custom') prefix = config.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (config.root_path) prefix = config.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    return await ftpClient.delete(prefix + fileName);
  }

  if (config.backend_type === 'sftp') {
    const sftpClient = createSftpClient({
      host: config.host || config.hostname || '',
      port: parseInt(config.port || '22', 10),
      username: config.username || '',
      password: config.password || '',
      privateKey: config.private_key || config.privateKey,
    });
    let prefix = '';
    if (config.savePath && config.savePath !== 'custom') prefix = config.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (config.root_path) prefix = config.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    return await sftpClient.delete(prefix + fileName);
  }

  if (config.backend_type === 'drive' || config.backend_type === 'onedrive' || config.backend_type === 'dropbox') {
    return await deleteOAuth2File(config, fileName);
  }

  return false;
}

/**
 * 上传备份到单个远端（与原�?fan-out 单个 worker 对齐�?
 */
export async function uploadBackupToRemote(
  backupBytes: Uint8Array,
  encrypted: boolean,
  remoteConfig: Record<string, string>,
  userId: string,
  logFn?: (msg: string) => void,
  filenameSuffix?: string,
): Promise<{ ok: boolean; message: string; key?: string }> {
  const log = logFn || console.log;
  const suffix = filenameSuffix || '';

  if (remoteConfig.backend_type === 's3' || remoteConfig.backend_type === 'b2') {
    const isB2 = remoteConfig.backend_type === 'b2';
    let endpoint = remoteConfig.endpoint;
    // B2 �?API 获取 S3 兼容端点（原�?rclone 方式�?
    if (isB2 && !endpoint) {
      try {
        const b2Auth = await fetch('https://api.backblazeb2.com/b2api/v2/b2_authorize_account', {
          headers: { 'Authorization': 'Basic ' + btoa(`${(remoteConfig.account || remoteConfig.access_key_id || '').trim()}:${(remoteConfig.key || remoteConfig.secret_access_key || '').trim()}`) },
        });
        if (b2Auth.ok) {
          const b2Data = await b2Auth.json() as { s3ApiUrl?: string };
          if (b2Data.s3ApiUrl) endpoint = b2Data.s3ApiUrl;
        }
      } catch {}
    }
    if (!endpoint) endpoint = isB2 ? 'https://s3.eu-central-003.backblazeb2.com' : 'https://s3.amazonaws.com';
    const bucket = remoteConfig.bucket;
    // B2 �?account/key 字段名（rclone 风格），S3 �?access_key_id/secret_access_key
    const accessKey = (isB2 ? (remoteConfig.account || remoteConfig.access_key_id) : (remoteConfig.access_key_id || remoteConfig.key))?.trim();
    const secretKey = (isB2 ? (remoteConfig.key || remoteConfig.secret_access_key) : (remoteConfig.secret_access_key || remoteConfig.account))?.trim();
    const region = isB2
      ? (() => { try { const m = new URL(endpoint).hostname.match(/^s3\.([^.]+)\.backblazeb2\.com$/); return m ? m[1] : 'auto'; } catch { return 'auto'; }})()
      : (remoteConfig.region || 'auto');
    if (!bucket || !accessKey || !secretKey) return { ok: false, message: 'S3 configuration incomplete' };

    let prefix = '';
    if (remoteConfig.savePath && remoteConfig.savePath !== 'custom') prefix = remoteConfig.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (remoteConfig.root_path) prefix = remoteConfig.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    else prefix = 'beecount/';

    const localTime = new Date(Date.now() + 8 * 3600000);
    const y = localTime.getFullYear(); const mo = String(localTime.getMonth()+1).padStart(2,'0'); const d = String(localTime.getDate()).padStart(2,'0'); const h = String(localTime.getHours()).padStart(2,'0'); const mi = String(localTime.getMinutes()).padStart(2,'0'); const s = String(localTime.getSeconds()).padStart(2,'0');
    const ts = `${y}${mo}${d}-${h}${mi}${s}`;
    // 文件夹按日期分（YYYYMMDD），文件名保留完整时间戳避免同日覆盖
    const folder = `${y}${mo}${d}`;
    const key = `${prefix}backups/${userId}/${folder}/${ts}${suffix}${encrypted ? '.zip' : '.tar.gz'}`;

    const result = await uploadToS3(endpoint, bucket, accessKey, secretKey, region, key, backupBytes, 'application/gzip');
    return result.ok ? { ok: true, message: 'Upload successful', key } : { ok: false, message: result.message };
  }

  if (remoteConfig.backend_type === 'webdav') {
    const localTime = new Date(Date.now() + 8 * 3600000);
    const y = localTime.getFullYear(); const mo = String(localTime.getMonth()+1).padStart(2,'0'); const d = String(localTime.getDate()).padStart(2,'0'); const h = String(localTime.getHours()).padStart(2,'0'); const mi = String(localTime.getMinutes()).padStart(2,'0'); const s = String(localTime.getSeconds()).padStart(2,'0');
    const ts = `${y}${mo}${d}-${h}${mi}${s}`;
    // 文件夹按日期分（YYYYMMDD），文件名保留完整时间戳避免同日覆盖
    const folder = `${y}${mo}${d}`;
    let prefix = '';
    if (remoteConfig.savePath && remoteConfig.savePath !== 'custom') prefix = remoteConfig.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (remoteConfig.root_path) prefix = remoteConfig.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    else prefix = 'beecount/';
    const key = `${prefix}backups/${userId}/${folder}/${ts}${suffix}${encrypted ? '.zip' : '.tar.gz'}`;
    const webdavUser = remoteConfig.username || remoteConfig.user;
    const webdavPass = remoteConfig.password || remoteConfig.pass;
    const result = await uploadToWebDav(remoteConfig.url!, webdavUser!, webdavPass!, key, backupBytes);
    return result.ok ? { ok: true, message: 'Upload successful', key } : { ok: false, message: result.message };
  }

  if (remoteConfig.backend_type === 'r2' && remoteConfig._r2Bucket) {
    const bucket = remoteConfig._r2Bucket as unknown as R2Bucket;
    const localTime = new Date(Date.now() + 8 * 3600000);
    const y = localTime.getFullYear(); const mo = String(localTime.getMonth()+1).padStart(2,'0'); const d = String(localTime.getDate()).padStart(2,'0'); const h = String(localTime.getHours()).padStart(2,'0'); const mi = String(localTime.getMinutes()).padStart(2,'0'); const s = String(localTime.getSeconds()).padStart(2,'0');
    const ts = `${y}${mo}${d}-${h}${mi}${s}`;
    // 文件夹按日期分（YYYYMMDD），文件名保留完整时间戳避免同日覆盖
    const folder = `${y}${mo}${d}`;
    const key = `beecount/backups/${userId}/${folder}/${ts}${suffix}${encrypted ? '.zip' : '.tar.gz'}`;
    await bucket.put(key, backupBytes, { httpMetadata: { contentType: 'application/gzip' } });
    return { ok: true, message: 'R2 upload successful', key };
  }

  if (remoteConfig.backend_type === 'drive' || remoteConfig.backend_type === 'onedrive' || remoteConfig.backend_type === 'dropbox') {
    if (!remoteConfig.client_id || !remoteConfig.client_secret || !remoteConfig.token) {
      return { ok: false, message: 'OAuth2 configuration incomplete' };
    }
    const localTime = new Date(Date.now() + 8 * 3600000);
    const y = localTime.getFullYear(); const mo = String(localTime.getMonth()+1).padStart(2,'0'); const d = String(localTime.getDate()).padStart(2,'0'); const h = String(localTime.getHours()).padStart(2,'0'); const mi = String(localTime.getMinutes()).padStart(2,'0'); const s = String(localTime.getSeconds()).padStart(2,'0');
    const ts = `${y}${mo}${d}-${h}${mi}${s}`;
    // 文件夹按日期分（YYYYMMDD），文件名保留完整时间戳避免同日覆盖
    const folder = `${y}${mo}${d}`;
    let prefix = '';
    if (remoteConfig.savePath && remoteConfig.savePath !== 'custom') prefix = remoteConfig.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (remoteConfig.root_path) prefix = remoteConfig.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    else prefix = 'beecount/';
    const key = `${prefix}backups/${userId}/${folder}/${ts}${suffix}${encrypted ? '.zip' : '.tar.gz'}`;
    const result = await uploadToOAuth2Provider(remoteConfig, key, backupBytes);
    return result.ok ? { ok: true, message: 'Upload successful', key } : { ok: false, message: result.message };
  }

  if (remoteConfig.backend_type === 'ftp') {
    const ftpHost = remoteConfig.host || remoteConfig.hostname;
    const ftpPort = parseInt(remoteConfig.port || '21', 10);
    const ftpUser = remoteConfig.username || remoteConfig.user;
    const ftpPass = remoteConfig.password || remoteConfig.pass;

    if (!ftpHost || !ftpUser || !ftpPass) {
      return { ok: false, message: 'FTP configuration incomplete (host, username, password required)' };
    }

    const localTime = new Date(Date.now() + 8 * 3600000);
    const y = localTime.getFullYear(); const mo = String(localTime.getMonth()+1).padStart(2,'0'); const d = String(localTime.getDate()).padStart(2,'0'); const h = String(localTime.getHours()).padStart(2,'0'); const mi = String(localTime.getMinutes()).padStart(2,'0'); const s = String(localTime.getSeconds()).padStart(2,'0');
    const ts = `${y}${mo}${d}-${h}${mi}${s}`;
    // 文件夹按日期分（YYYYMMDD），文件名保留完整时间戳避免同日覆盖
    const folder = `${y}${mo}${d}`;
    let prefix = '';
    if (remoteConfig.savePath && remoteConfig.savePath !== 'custom') prefix = remoteConfig.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (remoteConfig.root_path) prefix = remoteConfig.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    else prefix = 'beecount/';
    const key = `${prefix}backups/${userId}/${folder}/${ts}${suffix}${encrypted ? '.zip' : '.tar.gz'}`;

    try {
      const { createFtpClient } = await import('../lib/ftp');
      const ftpClient = createFtpClient({ host: ftpHost, port: ftpPort, username: ftpUser, password: ftpPass });
      const ok = await ftpClient.upload(key, backupBytes);
      return ok ? { ok: true, message: 'Upload successful', key } : { ok: false, message: 'FTP upload failed' };
    } catch (e) {
      return { ok: false, message: `FTP upload failed: ${(e as Error).message}` };
    }
  }

  if (remoteConfig.backend_type === 'sftp') {
    const sftpHost = remoteConfig.host || remoteConfig.hostname;
    const sftpPort = parseInt(remoteConfig.port || '22', 10);
    const sftpUsername = remoteConfig.username || remoteConfig.user;
    const sftpPassword = remoteConfig.password || remoteConfig.pass;
    const sftpKey = remoteConfig.private_key || remoteConfig.privateKey || remoteConfig.key_file;

    if (!sftpHost || !sftpUsername) {
      return { ok: false, message: 'SFTP configuration incomplete (host, username required)' };
    }

    const localTime = new Date(Date.now() + 8 * 3600000);
    const y = localTime.getFullYear(); const mo = String(localTime.getMonth()+1).padStart(2,'0'); const d = String(localTime.getDate()).padStart(2,'0'); const h = String(localTime.getHours()).padStart(2,'0'); const mi = String(localTime.getMinutes()).padStart(2,'0'); const s = String(localTime.getSeconds()).padStart(2,'0');
    const ts = `${y}${mo}${d}-${h}${mi}${s}`;
    // 文件夹按日期分（YYYYMMDD），文件名保留完整时间戳避免同日覆盖
    const folder = `${y}${mo}${d}`;
    let prefix = '';
    if (remoteConfig.savePath && remoteConfig.savePath !== 'custom') prefix = remoteConfig.savePath.trim().replace(/^\/+|\/+$/g, '') + '/';
    else if (remoteConfig.root_path) prefix = remoteConfig.root_path.trim().replace(/^\/+|\/+$/g, '') + '/';
    else prefix = 'beecount/';
    const key = `${prefix}backups/${userId}/${folder}/${ts}${suffix}${encrypted ? '.zip' : '.tar.gz'}`;

    try {
      const { createSftpClient } = await import('../lib/sftp');
      const sftpClient = createSftpClient({
        host: sftpHost,
        port: sftpPort,
        username: sftpUsername,
        password: sftpPassword || undefined,
        privateKey: sftpKey || undefined,
      });
      const ok = await sftpClient.upload(key, backupBytes);
      return ok ? { ok: true, message: 'SFTP upload successful', key } : { ok: false, message: 'Update Create failed: permission denied' };
    } catch (e) {
      return { ok: false, message: `Update Create failed: ${(e as Error).message}` };
    }
  }

  return { ok: true, message: 'Local backup (no upload)' };
}

/**
 * 并行上传备份到多个远端（与原�?fan-out ThreadPoolExecutor 对齐�?
 */
export async function performBackupFanOut(
  db: D1Database,
  runId: number,
  userId: string,
  ledgerId: string,
  remoteConfigs: Array<{ remoteId: string; config: Record<string, string> }>,
  shouldEncrypt?: boolean,
  r2?: R2Bucket,
  logFn?: (msg: string) => void,
  retentionDays?: number,
  progressFn?: (phase: string, meta?: Record<string, unknown>) => void,
  schedule?: { scheduleId: number | null; scheduleName: string | null },
  preSqliteBytes?: Uint8Array | null,
  jwtSecret?: string | null,
): Promise<BackupResult> {
  const log = logFn || console.log;
  const logLines: string[] = [];
  const logWrap = (msg: string) => { log(msg); logLines.push(`[${new Date().toISOString()}] ${msg}`); };

  progressFn?.('starting');

  // 1. 生成一次备份字�?
  const generated = await generateBackupBytes(db, userId, ledgerId, r2, logFn, schedule, preSqliteBytes, jwtSecret);
  logLines.push(...generated.logLines);
  progressFn?.('snapshot_db');
  progressFn?.('snapshot_attachments');
  progressFn?.('packing');

  // 2. 加密（如果需要）�?对齐原版：直接加密文件到 ZIP，无中间 tar �?
  // 加密（需要时）→ 对齐原版 build_encrypted_zip：整个备份以 AES-256 ZIP 输出（zip 内各文件直接平铺，无中间 tar 层）
  let backupBytes = generated.backupBytes;
  let encrypted = false;
  if (shouldEncrypt && remoteConfigs.length > 0) {
    const pw = remoteConfigs[0].config.age_passphrase || remoteConfigs[0].config.zipryption_password;
    if (pw) {
      try {
        // 附件条目流式进加密管线（zip.js 2.15 支持 ReadableStream entry）
        backupBytes = await createEncryptedZipStream(generated.entries, pw);
        encrypted = true;
        logWrap(`[Backup] Encrypted (AES-256 ZIP): ${backupBytes.length} bytes`);
      } catch (e) {
        logWrap(`[Backup] Encryption failed: ${e}`);
      }
    }
  }

  // 3. 上传已打包的备份：alias 解析 + 并行上传 + retention
  return await uploadPreparedBackup(
    db, runId, userId, ledgerId, remoteConfigs, r2, logFn, retentionDays, progressFn, backupBytes, encrypted,
  );
}

/**
 * 上传已打包的备份字节到所有远端（alias 解析 + 并行上传 + retention）。
 * 供 Workflow 在 DO 打包完成后调用（DO 内 30s CPU 预算打包，此处只做 I/O 上传）。
 */
export async function uploadPreparedBackup(
  db: D1Database,
  runId: number,
  userId: string,
  ledgerId: string,
  remoteConfigs: Array<{ remoteId: string; config: Record<string, string> }>,
  r2: R2Bucket | undefined,
  logFn: ((msg: string) => void) | undefined,
  retentionDays: number | undefined,
  progressFn: ((phase: string, meta?: Record<string, unknown>) => void) | undefined,
  backupBytes: Uint8Array,
  encrypted: boolean,
  filenameSuffix?: string,
): Promise<BackupResult> {
  const log = logFn || console.log;
  const logLines: string[] = [];
  const logWrap = (msg: string) => { log(msg); logLines.push(`[${new Date().toISOString()}] ${msg}`); };

  // 3. 解析 alias 远端
  let effectiveConfigs = remoteConfigs;
  const hasAlias = remoteConfigs.some(rc => rc.config.backend_type === 'alias');
  if (hasAlias) {
    effectiveConfigs = await Promise.all(remoteConfigs.map(async (rc) => {
      if (rc.config.backend_type !== 'alias') return rc;
      const resolved = await resolveAliasRemote(db, rc.config);
      if (resolved.error) {
        logWrap(`[Backup] Alias resolution failed: ${resolved.error}`);
        return { ...rc, config: { ...rc.config, backend_type: 'local' } };
      }
      return { ...rc, config: resolved };
    }));
  }

  // 4. 并行上传到所有远端（与原�?ThreadPoolExecutor fan-out 对齐�?
  const remoteIds = effectiveConfigs.map(r => r.remoteId);
  logWrap(`[Backup] Fan-out to ${effectiveConfigs.length} remotes: ${remoteIds.join(', ')}`);
  progressFn?.('fan_out_start');

  const uploadResults = await Promise.allSettled(
    effectiveConfigs.map(async ({ remoteId, config }) => {
      // 对齐上游 runner on_progress：uploading 带字节数与远端名（前端进度条实时显示大小）。
      // 受平台限制无逐块进度回调，bytesTransferred 先置 0、bytesTotal=备份包大小（上传完成时跳满）。
      progressFn?.('uploading', { remoteId, bytesTransferred: 0, bytesTotal: backupBytes.length, speed: 0 });
      try {
        const result = await uploadBackupToRemote(backupBytes, encrypted, config, userId, logWrap, filenameSuffix);
        logWrap(`[Backup] Remote ${remoteId}: ${result.ok ? 'success' : 'failed'} ${result.message}`);
        progressFn?.('uploading', { remoteId, bytesTransferred: result.ok ? backupBytes.length : 0, bytesTotal: backupBytes.length, speed: 0 });
        return { remoteId, ...result };
      } catch (err) {
        const msg = (err as Error).message;
        logWrap(`[Backup] Remote ${remoteId}: failed ${msg}`);
        return { remoteId, ok: false, message: msg };
      }
    })
  );

  const successful = uploadResults.filter(r => r.status === 'fulfilled' && r.value.ok);
  const failed = uploadResults.filter(r => r.status === 'rejected' || (r.status === 'fulfilled' && !r.value.ok));

  // 4. 取第一个有 key 的成功路径（不限�?R2�?
  let backupPath: string | null = null;
  if (successful.length > 0) {
    for (const result of successful) {
      const successResult = (result as PromiseFulfilledResult<{ remoteId: string; ok: boolean; message: string; key?: string }>).value;
      if (successResult.key) {
        backupPath = successResult.key;
        break;
      }
    }
  }

  // 4.1 备份产物记录（对齐原版 backup_artifacts）：完整存储 key 落库，
  // 恢复时通过 storage_path 定位文件（backup_runs.backup_path 列已废弃）
  if (backupPath) {
    try {
      const artifactId = crypto.randomUUID();
      await db.prepare(
        `INSERT OR IGNORE INTO backup_artifacts (id, user_id, ledger_id, kind, file_name, storage_path, content_type, checksum_sha256, size_bytes, metadata_json, created_at)
         VALUES (?, ?, ?, 'db', ?, ?, ?, '', ?, ?, ?)`
      ).bind(
        artifactId,
        userId,
        ledgerId === 'global' ? null : ledgerId,
        backupPath.split('/').pop() || null,
        backupPath,
        null,
        backupBytes.length,
        JSON.stringify({ run_id: runId }),
        new Date().toISOString(),
      ).run();
    } catch (err) {
      logWrap(`[Backup] Artifact record failed: ${(err as Error).message}`);
    }
  }

  // 5. 附件已打包进 backup.zip / tar.gz，无需单独重新上传到 R2（原残留逻辑已删）
  // 6. 保留策略（只�?schedule 模式且有成功上传时执行）
  if (retentionDays && retentionDays > 0 && successful.length > 0) {
    logWrap(`[Backup] Retention: running with retention_days=${retentionDays}`);
    for (const result of successful) {
      const r = (result as PromiseFulfilledResult<{ remoteId: string; ok: boolean; message: string; key?: string }>).value;
      const remoteConfig = effectiveConfigs.find(rc => rc.remoteId === r.remoteId);
      if (!remoteConfig) continue;
      try {
        const items = await listRemoteFiles(remoteConfig.config);
        const backupFiles = filterBackupFiles(items);
        const toDelete = computeRetentionDeletes(backupFiles, retentionDays, undefined, 2);
        for (const f of toDelete) {
          try {
            await deleteRemoteFile(remoteConfig.config, f.path || f.name);
            logWrap(`[Backup] Retention deleted: ${f.name}`);
          } catch (exc) {
            logWrap(`[Backup] Retention delete failed: ${f.name}: ${exc}`);
          }
        }
      } catch (exc) {
        logWrap(`[Backup] Retention list failed on ${remoteConfig.config.name || 'remote'}: ${exc}`);
      }
    }
  }

  const allSucceeded = failed.length === 0;
  const status = allSucceeded ? 'succeeded' : (successful.length > 0 ? 'partial' : 'failed');

  return {
    success: allSucceeded,
    status,
    message: allSucceeded
      ? `Backup completed to ${remoteConfigs.length} remote(s)`
      : `${successful.length}/${remoteConfigs.length} succeeded, ${failed.length} failed`,
    backupSize: backupBytes.length,
    backupPath: backupPath || undefined,
    attachmentsUploaded: 0,
    targets: uploadResults.map((r) => {
      if (r.status === 'fulfilled') {
        return { remoteId: r.value.remoteId, ok: r.value.ok, message: r.value.message, bytes: backupBytes.length };
      }
      return { remoteId: '', ok: false, message: String(r.reason), bytes: 0 };
    }),
  };
}



/**
 * 计算下次运行时间
 * Cron 表达式格�? 分钟 小时 日期 月份 星期
 * cronExpr 中的时间�?UTC 时间
 * @param cronExpr cron表达式（UTC时间�?
 * @param timezoneOffset 用户时区偏移（分钟，东八区为-480，仅用于显示�?
 */
/**
 * 验证 cron 表达式是否合法（5 字段：分 �?�?�?周）
 * 与原�?APScheduler CronTrigger.from_crontab() 对齐
 */
export function validateCronExpression(cronExpr: string): { valid: boolean; error?: string } {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) {
    return { valid: false, error: `Cron expression must have 5 fields, got ${parts.length}` };
  }

  const ranges = [
    { name: 'minute', min: 0, max: 59 },
    { name: 'hour', min: 0, max: 23 },
    { name: 'day', min: 1, max: 31 },
    { name: 'month', min: 1, max: 12 },
    { name: 'weekday', min: 0, max: 7 },
  ];

  for (let i = 0; i < 5; i++) {
    const field = parts[i];
    const { name, min, max } = ranges[i];

    if (field === '*') continue;

    // 处理 */N
    if (field.startsWith('*/')) {
      const step = parseInt(field.slice(2), 10);
      if (isNaN(step) || step < 1 || step > max) {
        return { valid: false, error: `Invalid ${name} step: ${field}` };
      }
      continue;
    }

    // 处理 N-M
    const rangeMatch = field.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      if (start < min || end > max || start > end) {
        return { valid: false, error: `Invalid ${name} range: ${field}` };
      }
      continue;
    }

    // 处理逗号分隔的�?
    const values = field.split(',');
    for (const v of values) {
      const num = parseInt(v, 10);
      if (isNaN(num) || num < min || num > max) {
        return { valid: false, error: `Invalid ${name} value: ${v} (valid range ${min}-${max})` };
      }
    }
  }

  return { valid: true };
}

export function calculateNextRun(cronExpr: string, timezoneOffset: number | string = 0): string {
  try {
    const parts = cronExpr.trim().split(/\s+/);

    if (parts.length < 5) {
      const nextDate = new Date();
      nextDate.setMinutes(nextDate.getMinutes() + 5);
      return nextDate.toISOString();
    }

    const minuteStr = parts[0];
    const hourStr = parts[1];
    const dayStr = parts[2];

    const targetMinute = minuteStr === '*' ? 0 : parseInt(minuteStr, 10);
    const targetHour = hourStr === '*' ? 0 : parseInt(hourStr, 10);

    // 解析时区偏移（分钟），支�?IANA 时区�?
    let offsetMs = 0;
    if (typeof timezoneOffset === 'string' && timezoneOffset) {
      // IANA 时区名，�?Date 计算当前偏移
      const now = new Date();
      const utcMs = now.getTime();
      const localStr = now.toLocaleString('en-US', { timeZone: timezoneOffset });
      const localDate = new Date(localStr);
      offsetMs = localDate.getTime() - utcMs;
    } else if (typeof timezoneOffset === 'number') {
      offsetMs = timezoneOffset * 60 * 1000;
    }

    // �?cron 时间视为本地时间（带时区偏移），计算对应�?UTC 时间
    // timezone_offset 使用 JS 约定（new Date().getTimezoneOffset()）：UTC+8 = -480
    // 公式：UTC = 本地时间 + timezone_offset（分钟）
    // 例如�?4:00 CST = 04:00 UTC + (-480min) = 04:00 UTC - 8h = 20:00 UTC 前一�?
    const now = new Date();
    const nowMs = now.getTime();

    // 创建目标时间（将 cron �?hour/minute 设为 UTC 时间�?
    const targetDate = new Date();
    targetDate.setUTCHours(targetHour, targetMinute, 0, 0);
    // 加上时区偏移得到实际 UTC 时间（JS 约定：UTC+8 = -480，加 -480分钟 = �?小时�?
    let targetUtcMs = targetDate.getTime() + offsetMs;

    // 如果目标时间已过，加一�?
    while (targetUtcMs <= nowMs) {
      targetUtcMs += 24 * 60 * 60 * 1000;
    }

    if (dayStr !== '*') {
      const targetDay = parseInt(dayStr, 10);
      if (!isNaN(targetDay) && targetDay > 0 && targetDay <= 31) {
        const tempDate = new Date(targetUtcMs);
        if (targetDay < tempDate.getUTCDate()) {
          targetUtcMs += 31 * 24 * 60 * 60 * 1000;
        }
        tempDate.setTime(targetUtcMs);
        tempDate.setUTCDate(targetDay);
        targetUtcMs = tempDate.getTime();
      }
    }

    return new Date(targetUtcMs).toISOString();
  } catch (e) {
    console.error('[Schedule] Error parsing cron expression:', cronExpr, e);
    const nextDate = new Date();
    nextDate.setMinutes(nextDate.getMinutes() + 5);
    return nextDate.toISOString();
  }
}

/**
 * 解析 alias 远端配置：查找目标远端并合并路径前缀
 */
export async function downloadBackupFile(
  remoteConfig: Record<string, string>,
  key: string,
): Promise<Uint8Array | null> {
  const bt = remoteConfig.backend_type;

  if (bt === 's3' || bt === 'b2') {
    const isB2 = bt === 'b2';
    const endpoint = remoteConfig.endpoint || (isB2 ? 'https://s3.eu-central-003.backblazeb2.com' : 'https://s3.amazonaws.com');
    const bucket = remoteConfig.bucket;
    const accessKey = isB2 ? (remoteConfig.account || remoteConfig.access_key_id)?.trim() : (remoteConfig.access_key_id || remoteConfig.key)?.trim();
    const secretKey = isB2 ? (remoteConfig.key || remoteConfig.secret_access_key)?.trim() : (remoteConfig.secret_access_key || remoteConfig.account)?.trim();
    const region = remoteConfig.region || 'auto';
    return await downloadFromS3(endpoint, bucket!, accessKey!, secretKey!, region, key);
  }

  if (bt === 'webdav') {
    const baseUrl = remoteConfig.url;
    const username = remoteConfig.username || remoteConfig.user;
    const password = remoteConfig.password || remoteConfig.pass;
    if (!baseUrl || !username || !password) return null;
    const auth = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
    const response = await fetch(baseUrl + key, {
      headers: { 'Authorization': auth },
    });
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  }

  if (bt === 'drive' || bt === 'onedrive' || bt === 'dropbox') {
    const tokenEndpoints: Record<string, string> = {
      drive: 'https://oauth2.googleapis.com/token',
      onedrive: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      dropbox: 'https://api.dropbox.com/oauth2/token',
    };
    const token = await refreshAccessToken(bt as any, remoteConfig.client_id!, remoteConfig.client_secret!, remoteConfig.token!);
    if (!token) return null;

    if (bt === 'drive') {
      // Google Drive: use file ID in key (Path from list)
      const res = await fetch(`https://www.googleapis.com/drive/v3/files/${key}?alt=media`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (!res.ok) return null;
      const buffer = await res.arrayBuffer();
      return new Uint8Array(buffer);
    }
    if (bt === 'dropbox') {
      const res = await fetch('https://content.dropboxapi.com/2/files/download', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Dropbox-API-Arg': JSON.stringify({ path: key }),
        },
      });
      if (!res.ok) return null;
      const buffer = await res.arrayBuffer();
      return new Uint8Array(buffer);
    }
    return null;
  }

  return null;
}

export async function resolveAliasRemote(
  db: D1Database,
  config: Record<string, string>,
): Promise<Record<string, string>> {
  const remoteSpec = config.remote || '';
  const colonIdx = remoteSpec.indexOf(':');
  if (colonIdx < 0) return { ...config, error: 'Invalid alias format' };
  const targetName = remoteSpec.slice(0, colonIdx).trim();
  const aliasPath = remoteSpec.slice(colonIdx + 1).trim();
  const target = await db
    .prepare('SELECT id, backend_type, config_summary FROM backup_remotes WHERE name = ?')
    .bind(targetName)
    .first<{ id: string; backend_type: string; config_summary: string }>();
  if (!target) return { ...config, error: `Alias target "${targetName}" not found` };
  const targetConfig = parseRemoteConfigWithSecrets(target.config_summary);
  const resolved: Record<string, string> = { backend_type: target.backend_type, ...targetConfig };
  if (aliasPath) resolved.savePath = aliasPath;
  return resolved;
}




