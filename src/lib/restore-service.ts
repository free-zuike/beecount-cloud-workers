/**
 * Workers 版本的备份恢复服务
 * 
 * 原版用 Docker + rclone：下载 → 解包到本地目录 → shell 命令替换文件
 * Workers 版本：R2 读取 → 内存解压 → D1 导入 → R2 上传
 */

// 配置 zip.js 必须先于其他导入
import { configure } from '@zip.js/zip.js';
configure({ useWebWorkers: false });
import { ZipReader, Uint8ArrayReader, Uint8ArrayWriter } from '@zip.js/zip.js/index-native.js';
import { readSqliteToTables } from './sqlite-writer';

/**
 * 统一归档内文件名：原版 tar 用 arcname='.' 会产生 './db.sqlite3' 前缀，去掉
 */
function normalizeEntryName(name: string): string {
  return name.replace(/^\.\//, '');
}

export interface RestoreProgress {
  phase: 'downloading' | 'importing' | 'uploading' | 'done' | 'failed';
  bytesTransferred: number;
  bytesTotal: number;
  message?: string;
}

export interface RestoreResult {
  success: boolean;
  message: string;
  tablesImported: number;
  rowsImported: number;
  attachmentsUploaded: number;
  /** 实际导入了数据的用户 id（已按邮箱映射）：调用方需为这些用户重建 sync_changes */
  affectedUserIds: string[];
}

/**
 * 从 R2 下载备份并解析
 * 支持格式：
 *   - .zip（AES-256 加密 ZIP，使用 @zip.js/zip.js）
 *   - .enc（AES-256-GCM 加密 tar.gz）
 *   - .tar.gz（未加密 tar.gz）
 */
async function downloadAndExtractBackup(
  r2: R2Bucket,
  backupPath: string,
  password?: string,
  preloadedData?: Uint8Array,
): Promise<{ meta: any; tables: Record<string, unknown[]>; attachments: Map<string, Uint8Array> }> {
  // 下载备份文件
  let data: Uint8Array;
  if (preloadedData) {
    data = preloadedData;
  } else {
    const obj = await r2.get(backupPath);
    if (!obj) throw new Error(`Backup not found: ${backupPath}`);
    data = new Uint8Array(await obj.arrayBuffer());
  }
  let entries: { name: string; size: number; data: Uint8Array }[];

  // 判断是否为 ZIP 格式（PK\x03\x04 开头）
  const isZip = data.length > 2 && data[0] === 0x50 && data[1] === 0x4b;

  if (isZip) {
    // ZIP 格式（AES-256 加密 ZIP）
    if (!password) {
      throw new Error('Encrypted backup requires password');
    }
    const reader = new ZipReader(new Uint8ArrayReader(data));
    const zipEntries = await reader.getEntries();
    entries = [];
    for (const ze of zipEntries) {
      if (ze.directory) continue;
      const writer = new Uint8ArrayWriter();
      await ze.getData?.(writer, { password });
      const fileData = writer.getData() as unknown as Uint8Array;
      const normalized = normalizeEntryName(ze.filename);
      if (normalized) entries.push({ name: normalized, size: fileData.length, data: fileData });
    }
    await reader.close();
  } else if (data.length > 10) {
    // age 加密格式（ASCII armored 或二进制格式）
    const header = new TextDecoder().decode(data.slice(0, 40));
    const isAge = header.includes('age-encryption.org') || header.startsWith('-----BEGIN AGE');
    if (isAge) {
      if (!password) {
        throw new Error('Encrypted backup requires password');
      }
      const { decryptData } = await import('./encryption');
      data = new Uint8Array(await decryptData(data, password));
      const decompressed = await decompressGzip(data);
      entries = parseTar(decompressed);
    } else if (backupPath.endsWith('.enc')) {
      // AES-256-GCM 加密 tar.gz
      if (!password) {
        throw new Error('Encrypted backup requires password');
      }
      const { decryptData } = await import('./encryption');
      data = new Uint8Array(await decryptData(data, password));
      const decompressed = await decompressGzip(data);
      entries = parseTar(decompressed);
    } else {
      // 未加密 tar.gz
      const decompressed = await decompressGzip(data);
      entries = parseTar(decompressed);
    }
  } else {
    // 无法识别的格式
    entries = [];
  }

  // 提取 meta.json
  const metaEntry = entries.find(e => e.name === 'meta.json');
  const meta = metaEntry ? JSON.parse(new TextDecoder().decode(metaEntry.data)) : {};

  // 提取附件（兼容两种备份布局：无前缀 attachments/avatars/category-icons 旧格式，
  // 与 beecount/ 前缀新格式——DO 打包直接以 R2 key 作 tar entry 名；以及原版
  // profile-avatars/ 头像目录）
  const attachments = new Map<string, Uint8Array>();
  for (const entry of entries) {
    const n = entry.name;
    if (
      n.startsWith('attachments/') || n.startsWith('avatars/') || n.startsWith('category-icons/') ||
      n.startsWith('profile-avatars/') ||
      n.startsWith('beecount/attachments/') || n.startsWith('beecount/avatars/') || n.startsWith('beecount/category-icons/') ||
      n.startsWith('beecount/profile-avatars/')
    ) {
      attachments.set(entry.name, entry.data);
    }
  }

  // 数据来源优先 db.json（老 TS 备份格式，向后兼容）；否则读 db.sqlite3（原版格式）
  let tables: Record<string, unknown[]> = {};
  const dbJsonEntry = entries.find(e => e.name === 'db.json');
  if (dbJsonEntry) {
    const dbJson = JSON.parse(new TextDecoder().decode(dbJsonEntry.data));
    tables = dbJson.tables || {};
  } else {
    const sqliteEntry = entries.find(e => e.name === 'db.sqlite3');
    if (sqliteEntry) {
      const { tables: sqliteTables } = await readSqliteToTables(sqliteEntry.data);
      tables = sqliteTables;
    }
  }

  return { meta, tables, attachments };
}

/**
 * gzip 解压
 */
async function decompressGzip(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  writer.write(data);
  writer.close();
  
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  
  let totalLength = 0;
  for (const chunk of chunks) totalLength += chunk.length;
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/**
 * 简易 tar 解析器
 */
function parseTar(data: Uint8Array): { name: string; size: number; data: Uint8Array }[] {
  const entries: { name: string; size: number; data: Uint8Array }[] = [];
  let offset = 0;
  
  while (offset < data.length - 512) {
    const header = data.slice(offset, offset + 512);
    const name = new TextDecoder().decode(header.slice(0, 100)).replace(/\0/g, '');
    if (!name) break;
    
    const sizeOctal = new TextDecoder().decode(header.slice(124, 136)).replace(/\0/g, '').trim();
    const size = parseInt(sizeOctal, 8) || 0;
    
    const contentOffset = offset + 512;
    const fileData = data.slice(contentOffset, contentOffset + size);
    
    if (name !== '.' && name !== './') {
      const normalized = normalizeEntryName(name);
      if (normalized) {
        entries.push({ name: normalized, size, data: fileData });
      }
    }
    
    offset = contentOffset + Math.ceil(size / 512) * 512;
  }
  
  return entries;
}

/**
 * 按外键依赖排序：父表先于子表。
 *
 * D1 不能关闭外键（每个查询都在隐式事务里 foreign_keys=on，`PRAGMA foreign_keys = OFF`
 * 实测无效），而备份按表名字母序 dump —— `attachment_files` / `ledger_members` 排在
 * `ledgers` 之前、所有子表排在 `users` 之前；不排序会整批 `FOREIGN KEY constraint failed`。
 * 环（自引用等）按原顺序落下。
 */
async function orderByForeignKeyDependencies(db: D1Database, tableNames: string[]): Promise<string[]> {
  const deps = new Map<string, string[]>();
  for (const t of tableNames) {
    const r = await db.prepare(`PRAGMA foreign_key_list("${t}")`).all<{ table: string }>();
    deps.set(t, [...new Set((r.results ?? []).map(x => x.table).filter(p => p && p !== t && tableNames.includes(p)))]);
  }
  const out: string[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (t: string): void => {
    const s = state.get(t);
    if (s) return;
    state.set(t, 1);
    for (const p of deps.get(t) ?? []) visit(p);
    state.set(t, 2);
    out.push(t);
  };
  for (const t of tableNames) visit(t);
  return out;
}

/**
 * 导入数据到 D1
 * 策略：先查表的实际列，只导入匹配的列，保留原始 user_id
 * userIdMapping: 备份中旧 user_id → 现有用户实际 user_id 的映射（按邮箱匹配）
 */
async function importToD1(
  db: D1Database,
  tables: Record<string, unknown[]>,
  userIdMapping?: Record<string, string>,
): Promise<{ tablesImported: number; rowsImported: number; errors: string[]; affectedUserIds: string[] }> {
  let tablesImported = 0;
  let rowsImported = 0;
  const errors: string[] = [];
  // 实际导入过数据的用户（映射后的 user_id）：恢复后要为这些用户重建 sync_changes，
  // 而不只是发起恢复的管理员 —— 备份里可能带别的用户（按邮箱映射或新建）
  const affectedUsers = new Set<string>();

  // 获取 D1 中已存在的表
  const existingTablesResult = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all<{ name: string }>();
  const existingTableNames = new Set((existingTablesResult.results || []).map(r => r.name));

  // 跳过运维表，这些是运行时数据，不应被备份覆盖
  const SKIP_TABLES = new Set(['backup_runs', 'backup_run_targets', 'backup_restores', 'backup_snapshots', 'sync_cursors', 'sync_push_idempotency', 'mcp_call_logs']);

  // 只处理 D1 中存在且不在跳过名单里的表，并按外键依赖排序（父表先导）
  const importable = Object.keys(tables).filter(t =>
    Array.isArray(tables[t]) && tables[t].length > 0 && !SKIP_TABLES.has(t) && existingTableNames.has(t));
  const orderedNames = await orderByForeignKeyDependencies(db, importable);

  for (const tableName of orderedNames) {
    const rows = tables[tableName];

    // 获取表的实际列
    const tableInfoResult = await db.prepare(`PRAGMA table_info("${tableName}")`).all<{ name: string; pk: number }>();
    const tableInfoRows = tableInfoResult.results || [];
    const dbColumns = new Set(tableInfoRows.map(c => c.name));

    // 获取备份中的列名
    const firstRow = rows[0] as Record<string, unknown>;
    if (!firstRow || typeof firstRow !== 'object') continue;
    const backupColumns = Object.keys(firstRow);

    // 只使用 D1 表中存在的列
    const matchedColumns = backupColumns.filter(col => dbColumns.has(col));
    if (matchedColumns.length === 0) {
      console.debug(`[Restore] Skipping table ${tableName}: no matching columns`);
      continue;
    }

    // 如果备份列多于 D1 列，记录差异
    const missingInD1 = backupColumns.filter(col => !dbColumns.has(col));
    if (missingInD1.length > 0) {
      console.debug(`[Restore] ${tableName}: skipping columns: ${missingInD1.join(', ')}`);
    }

    // 主键齐全时用 ON CONFLICT DO UPDATE：`INSERT OR REPLACE` 会先 DELETE 再 INSERT，
    // 在 D1（外键不可关）上触发 ON DELETE CASCADE，把先导入/已存在的子表行级联删掉
    // （实测：同账号恢复后 attachment_files / ledger_members 归零），还会改变投影 rowid。
    const pkColumns = tableInfoRows.filter(c => c.pk > 0).map(c => c.name);
    const canUpsert = pkColumns.length > 0 && pkColumns.every(c => matchedColumns.includes(c));
    // users：现有用户保留自己的 password_hash（只从 SET 里排除；列里仍带备份值供新用户插入——
    // SQLite 先做 INSERT 的 NOT NULL 检查再走 DO UPDATE，直接去掉列会让整批失败）
    const keepOnUpdate = new Set(tableName === 'users' ? ['password_hash'] : []);
    const updateCols = matchedColumns.filter(c => !pkColumns.includes(c) && !keepOnUpdate.has(c));
    const conflictSql = !canUpsert ? ''
      : updateCols.length === 0 ? ` ON CONFLICT(${pkColumns.map(c => `"${c}"`).join(', ')}) DO NOTHING`
      : ` ON CONFLICT(${pkColumns.map(c => `"${c}"`).join(', ')}) DO UPDATE SET ${updateCols
          .map(c => `"${c}" = excluded."${c}"`).join(', ')}`;

    // 批量插入（每批最多 100 条，避免超过 Workers 子请求限制）
    let importedCount = 0;
    const BATCH_SIZE = 100;
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const batch = rows.slice(i, i + BATCH_SIZE);
      const stmts: D1PreparedStatement[] = [];

      for (const row of batch) {
        const record = row as Record<string, unknown>;
        // 如果指定了 userIdMapping，替换 user_id 列
        if (userIdMapping && matchedColumns.includes('user_id') && record['user_id'] && userIdMapping[String(record['user_id'])]) {
          record['user_id'] = userIdMapping[String(record['user_id'])];
        }
        // users 表：跳过已存在邮箱的用户
        if (tableName === 'users' && userIdMapping && record['id'] && userIdMapping[String(record['id'])]) {
          continue;
        }
        const values = matchedColumns.map(col => record[col] ?? null);
        stmts.push(
          db.prepare(`INSERT INTO "${tableName}" (${matchedColumns.map(c => `"${c}"`).join(',')}) VALUES (${matchedColumns.map(() => '?').join(',')})${conflictSql}`)
            .bind(...values),
        );
      }

      if (stmts.length > 0) {
        try {
          await db.batch(stmts);
          importedCount += stmts.length;
          if (matchedColumns.includes('user_id')) {
            for (const row of batch) {
              const uid = (row as Record<string, unknown>)['user_id'];
              if (uid) affectedUsers.add(String(uid));
            }
          }
        } catch (e) {
          errors.push(`${tableName} batch ${Math.floor(i / BATCH_SIZE) + 1}: ${(e as Error).message}`);
        }
      }
    }

    if (importedCount > 0) {
      tablesImported++;
      rowsImported += importedCount;
      console.debug(`[Restore] ${tableName}: ${importedCount}/${rows.length} rows imported`);
    }
  }

  return { tablesImported, rowsImported, errors, affectedUserIds: [...affectedUsers] };
}

/**
 * 上传附件到 R2
 *
 * 对齐原版：附件落库的 storage_path（attachment_files.storage_path，形如
 * beecount/attachments/...）必须与 R2 实际 key 一致，下载时才能按表行命中。
 * 备份 tar 内的附件 key 是无前缀的相对路径（attachments/...），上传时补上
 * beecount/ 前缀，与 attachment_files 表行对齐（index.ts 打包时按 R2 真实
 * key 打包，见 createTarGzStream 的附件收集——两者必须同一约定）。
 */
async function uploadAttachments(
  r2: R2Bucket,
  attachments: Map<string, Uint8Array>,
): Promise<{ uploaded: number; uploadedKeys: string[] }> {
  let uploaded = 0;
  const uploadedKeys: string[] = [];

  for (const [key, data] of attachments) {
    try {
      // 头像特殊处理：原版备份入口是 attachments/profile-avatars/<userId>/avatar_<uuid>.<ext>
      // 上传为 worker 期望的 beecount/avatars/<userId>/<uuid>（下载端 avatar_file_id 直接用）
      const avatarMatch = /^(?:beecount\/)?attachments\/profile-avatars\/([^/]+)\/(.+)$/.exec(key);
      let r2Key: string;
      let contentType: string;
      if (avatarMatch) {
        const [, uid, origName] = avatarMatch;
        const fileId = origName.replace(/^avatar_/, ''); // avatar_<uuid>.<ext> → <uuid>.<ext>
        r2Key = `beecount/avatars/${uid}/${fileId}`;
        const ext = fileId.split('.').pop()?.toLowerCase() || '';
        contentType = ext === 'png' ? 'image/png'
          : ext === 'webp' ? 'image/webp'
          : ext === 'gif' ? 'image/gif'
          : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
          : 'image/png';
      } else {
        // 附件：统一加 beecount/ 前缀，与 attachment_files 表行对齐
        r2Key = key.startsWith('beecount/') ? key : `beecount/${key}`;
        const ext = key.split('.').pop()?.toLowerCase() || '';
        contentType = ext === 'png' ? 'image/png'
          : ext === 'webp' ? 'image/webp'
          : ext === 'gif' ? 'image/gif'
          : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
          : 'application/octet-stream';
      }
      await r2.put(r2Key, data, { httpMetadata: { contentType } });
      uploaded++;
      uploadedKeys.push(r2Key);
    } catch (err) {
      console.error(`[Restore] Failed to upload ${key}: ${(err as Error).message}`);
    }
  }

  return { uploaded, uploadedKeys };
}

/**
 * 恢复后把 attachment_files.storage_path 改写为与 R2 实际 key 一致。
 *
 * 原因：原版备份的 storage_path 是绝对路径（/data/attachments/<user>/<ledger_ext>/<sha[:2]>/<uuid>_<name>），
 * 直接导入后下载端按 storage_path 拼 R2 key 永远 404（beecount/data/... ≠ beecount/attachments/...）。
 * 这里按「文件名尾段」关联——原版附件文件名 uuid4.hex 随机唯一，与附件 id 不同，只能按文件名匹配。
 * worker 自己备份的 storage_path 已是 beecount/ 格式，匹配后不变（幂等）。
 */
async function remapAttachmentStoragePaths(
  db: D1Database,
  uploadedKeys: string[],
): Promise<number> {
  if (uploadedKeys.length === 0) return 0;
  const rows = await db.prepare(
    `SELECT id, storage_path FROM attachment_files WHERE storage_path IS NOT NULL AND storage_path != ''`
  ).all<{ id: string; storage_path: string }>();

  // 文件名尾段 → 实际 R2 key（同一个文件名可能在多个 key 中出现，取最后一个）
  const keyByFileName = new Map<string, string>();
  for (const key of uploadedKeys) {
    const fileName = key.split('/').pop();
    if (fileName) keyByFileName.set(fileName, key);
  }

  let updated = 0;
  for (const row of rows.results) {
    const fileName = row.storage_path.split('/').pop();
    if (!fileName) continue;
    const targetKey = keyByFileName.get(fileName);
    if (!targetKey || targetKey === row.storage_path) continue;
    await db.prepare('UPDATE attachment_files SET storage_path = ? WHERE id = ?')
      .bind(targetKey, row.id).run();
    updated++;
  }
  return updated;
}

/**
 * 恢复后改写 user_profiles.avatar_file_id 为 worker 的 R2 key 格式。
 *
 * 原因：原版备份里 avatar_file_id 是纯文件名（avatar_<uuid4.hex>.<ext>），worker
 * 下载端（/api/v1/profile/avatar）直接把它当 storage key 用（avatars/<userId>/<uuid>）。
 * 恢复时头像已上传为 beecount/avatars/<userId>/<uuid>，必须把 avatar_file_id 改成
 * 一致的 R2 key，否则恢复后头像引用断裂（404）。
 */
async function remapAvatarFileIds(
  db: D1Database,
  uploadedKeys: string[],
): Promise<number> {
  if (uploadedKeys.length === 0) return 0;
  // worker 头像 key 形如 avatars/<userId>/<fileId> 或 beecount/avatars/<userId>/<fileId>
  const avatarKeys = uploadedKeys.filter(k => k.includes('/avatars/'));
  if (avatarKeys.length === 0) return 0;

  const rows = await db.prepare(
    `SELECT user_id, avatar_file_id FROM user_profiles WHERE avatar_file_id IS NOT NULL AND avatar_file_id != ?`
  ).bind('').all<{ user_id: string; avatar_file_id: string }>();

  let updated = 0;
  for (const row of rows.results) {
    // 原版 avatar_file_id 是 `avatar_<hex>.<ext>`（纯文件名）；worker 存的是完整 key。
    // 若已是 worker 格式（含 '/' 的完整路径）则跳过。
    if (row.avatar_file_id.includes('/')) continue;
    // 匹配上传的该用户头像 key：取文件名尾段比对 + 用户匹配
    const fileName = row.avatar_file_id;
    const targetKey = avatarKeys.find(k =>
      k.endsWith(`/${fileName}`) || k.endsWith(`/${row.user_id}/${fileName}`)
    );
    if (!targetKey) continue;
    if (targetKey === row.avatar_file_id) continue;
    await db.prepare('UPDATE user_profiles SET avatar_file_id = ? WHERE user_id = ?')
      .bind(targetKey, row.user_id).run();
    updated++;
  }
  return updated;
}

/**
 * 执行完整的恢复流程
 */
export async function performRestore(
  db: D1Database,
  r2: R2Bucket,
  backupPath: string,
  onProgress?: (progress: RestoreProgress) => void,
  password?: string,
  preloadedData?: Uint8Array,
): Promise<RestoreResult> {
  try {
    // 注意：D1 不能关闭外键（PRAGMA foreign_keys = OFF 无效，实测仍为 1），
    // 导入顺序与冲突语义由 importToD1 负责（父表先导 + ON CONFLICT DO UPDATE）。

    // Phase 1: 下载并解压（支持加密备份）
    onProgress?.({ phase: 'downloading', bytesTransferred: 0, bytesTotal: 0 });
    
    const { meta, tables, attachments } = await downloadAndExtractBackup(r2, backupPath, password, preloadedData);
    
    const totalBytes = Object.values(tables).reduce((sum, rows) => sum + rows.length, 0) * 500; // 估算
    onProgress?.({ phase: 'downloading', bytesTransferred: totalBytes, bytesTotal: totalBytes });
    
    // Phase 2: 导入数据到 D1
    onProgress?.({ phase: 'importing', bytesTransferred: 0, bytesTotal: totalBytes });

    // 按邮箱匹配用户：如果备份中的用户 email 已存在于 D1，将备份数据映射到现有用户
    let userIdMapping: Record<string, string> | undefined;
    const backupUsers = tables['users'] as Record<string, unknown>[] | undefined;
    if (backupUsers && backupUsers.length > 0) {
      const existingUsers = await db.prepare('SELECT id, email FROM users').all<{ id: string; email: string }>();
      const emailToId: Record<string, string> = {};
      for (const eu of (existingUsers.results || [])) {
        emailToId[eu.email.toLowerCase()] = eu.id;
      }
      userIdMapping = {};
      let hasMatchingEmail = false;
      for (const bu of backupUsers) {
        const buEmail = String(bu.email || '').toLowerCase();
        if (buEmail && emailToId[buEmail]) {
          userIdMapping[String(bu.id)] = emailToId[buEmail];
          hasMatchingEmail = true;
        }
      }
      // 不跳过 users 表，importToD1 中会跳过已存在邮箱的用户行
    }

    const { tablesImported, rowsImported, errors, affectedUserIds } = await importToD1(db, tables, userIdMapping);

    // 旧备份（Python / 旧 Web）会把 happened_at 以 `2026-12-30 13:56:00.819058` / `+00:00`
    // 原样写回，而 v13 schema 迁移不会重跑 —— 这里复用同一归一化，避免排序/日期边界再次错乱
    if (tablesImported > 0) {
      try {
        const hasProjection = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='read_tx_projection'`).first<{ name: string }>();
        if (hasProjection) {
          const { normalizeProjectionHappenedAt } = await import('../db/schema');
          await normalizeProjectionHappenedAt(db);
        }
      } catch (e) {
        errors.push(`happened_at normalization: ${(e as Error).message}`);
      }
    }

    const errMsg = errors.length > 0 ? ` (${errors.length} errors: ${errors.slice(0, 3).join('; ')})` : '';
    onProgress?.({ phase: 'importing', bytesTransferred: totalBytes, bytesTotal: totalBytes });

    const { uploaded: attachmentsUploaded, uploadedKeys } = await uploadAttachments(r2, attachments);
    // 对齐附件表行：把 storage_path 改写为实际上传的 R2 key（原版绝对路径 → beecount/ 格式）
    const remapped = await remapAttachmentStoragePaths(db, uploadedKeys);
    // 对齐头像：原版 avatar_file_id 是纯文件名，改写成 worker 的 R2 key 格式
    const remappedAvatars = await remapAvatarFileIds(db, uploadedKeys);

    onProgress?.({ phase: 'uploading', bytesTransferred: attachmentsUploaded, bytesTotal: attachments.size });

    // 有表导入失败（外键/唯一约束等）就是部分恢复，不能报成功：
    // 调用方会按 success 把 backup_restores 记成 done 并重建 sync_changes
    const success = errors.length === 0;
    onProgress?.({ phase: success ? 'done' : 'failed', bytesTransferred: 0, bytesTotal: 0, message: success ? undefined : `Restore incomplete${errMsg}` });

    return {
      success,
      message: success
        ? `Restored ${tablesImported} tables, ${rowsImported} rows, ${attachmentsUploaded} attachments, ${remapped} storage_path remapped, ${remappedAvatars} avatars remapped`
        : `Restore incomplete: ${tablesImported} tables, ${rowsImported} rows, ${attachmentsUploaded} attachments imported${errMsg}`,
      tablesImported,
      rowsImported,
      attachmentsUploaded,
      affectedUserIds,
    };
  } catch (err) {
    const message = (err as Error).message;
    onProgress?.({ phase: 'failed', bytesTransferred: 0, bytesTotal: 0, message });
    return {
      success: false,
      message,
      tablesImported: 0,
      rowsImported: 0,
      attachmentsUploaded: 0,
      affectedUserIds: [],
    };
  }
}
