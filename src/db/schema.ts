/**
 * schema 结构版本（对齐原版 Alembic 思路：版本匹配即跳过全部 DDL）。
 * 每次变更下方 DDL（新建表/加列/索引/迁移）时必须递增，
 * 否则已初始化的库不会重放 DDL。
 */
export const SCHEMA_VERSION = 13;
// 迁移失败后的重试退避：避免每次冷启动重跑全量 DDL + 数据复制，
// 把 D1 免费版每日 10 万行写入配额瞬间烧光（曾经 1 小时烧穿）。
const MIGRATION_RETRY_BACKOFF_MS = 30 * 60 * 1000;

/**
 * 把 read_tx_projection.happened_at 归一化为固定 3 位毫秒 UTC Z 文本（v13）。
 * 幂等（已规范的行被 GLOB 过滤），按 rowid 分块避免单条 UPDATE 过大；
 * 返回改写行数。schema 迁移与备份恢复（restore-service）共用：
 * 恢复旧备份会把 Python/旧 Web 格式（`2026-12-30 13:56:00.819058` / `+00:00`）原样写回。
 */
export async function normalizeProjectionHappenedAt(db: D1Database, chunkSize = 5000): Promise<number> {
  let total = 0;
  for (let i = 0; i < 100000; i++) {
    const r = await db.prepare(
      `UPDATE read_tx_projection
       SET happened_at = strftime('%Y-%m-%dT%H:%M:%fZ', happened_at)
       WHERE rowid IN (
         SELECT rowid FROM read_tx_projection
         WHERE happened_at IS NOT NULL
           AND strftime('%Y-%m-%dT%H:%M:%fZ', happened_at) IS NOT NULL
           AND happened_at NOT GLOB '????-??-??T??:??:??.???Z'
         LIMIT ?)`
    ).bind(chunkSize).run();
    const changes = Number(r.meta?.changes ?? 0);
    total += changes;
    if (changes < chunkSize) break;
  }
  return total;
}

export async function initializeDatabase(db: D1Database): Promise<void> {
  try {
    console.log('[INIT] Checking and creating database tables...');

    // 版本已匹配 → 跳过全部 DDL（原版 alembic upgrade head 只跑一次；
    // worker 冷启动不再重复执行 40+ 条 CREATE/ALTER，省 D1 行读取）。
    try {
      const meta = await db.prepare(
        `SELECT key, value FROM app_metadata WHERE key IN ('schema_version', 'happened_at_normalize_pending')`
      ).all<{ key: string; value: string }>();
      const version = meta.results?.find(r => r.key === 'schema_version')?.value;
      if (version === String(SCHEMA_VERSION)) {
        console.log('[INIT] Schema already at version', SCHEMA_VERSION, '— skipped');
        // v13 数据归一化上次失败 → 在快路径里重试（幂等、分块），成功后清标记
        if (meta.results?.some(r => r.key === 'happened_at_normalize_pending')) {
          try {
            await normalizeProjectionHappenedAt(db);
            await db.prepare(`DELETE FROM app_metadata WHERE key = 'happened_at_normalize_pending'`).run();
            console.log('[INIT] v13 happened_at normalization retry succeeded');
          } catch (err) {
            console.warn('[INIT] v13 happened_at normalization retry failed:', (err as Error).message);
          }
        }
        return;
      }
    } catch { /* app_metadata 表尚未创建（首次初始化），继续走完整 DDL */ }

    // 迁移失败退避：上次迁移失败距今 < 30 分钟则本次冷启动跳过 DDL，
    // 防止反复重跑全量 DDL + 数据复制烧光 D1 写入配额（free tier 每天 10 万行）。
    try {
      const errMeta = await db.prepare(
        `SELECT value FROM app_metadata WHERE key = 'schema_migration_error'`
      ).first<{ value: string }>();
      if (errMeta?.value) {
        const lastFail = new Date(errMeta.value).getTime();
        if (Date.now() - lastFail < MIGRATION_RETRY_BACKOFF_MS) {
          const retryAt = new Date(lastFail + MIGRATION_RETRY_BACKOFF_MS).toISOString();
          console.log('[INIT] Migration failed recently, backing off until', retryAt);
          throw new Error(`Schema migration retry backoff active until ${retryAt}`);
        }
      }
    } catch (err) {
      // A missing app_metadata table is expected on first boot. A deliberate
      // backoff error, however, must stop request handling rather than serving
      // against a partially migrated schema.
      if (err instanceof Error && err.message.startsWith('Schema migration retry backoff active')) throw err;
    }

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS app_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        is_admin BOOLEAN DEFAULT 0 NOT NULL,
        is_enabled BOOLEAN DEFAULT 1 NOT NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        totp_secret_encrypted TEXT,
        totp_enabled BOOLEAN DEFAULT 0 NOT NULL,
        totp_enabled_at TEXT
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_users_is_admin ON users(is_admin)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_users_is_enabled ON users(is_enabled)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS recovery_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_recovery_codes_user_id ON recovery_codes(user_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS user_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        display_name TEXT,
        avatar_file_id TEXT,
        avatar_version INTEGER DEFAULT 0 NOT NULL,
        income_is_red BOOLEAN DEFAULT 1,
        theme_primary_color TEXT,
        appearance_json TEXT,
        ai_config_json TEXT,
        primary_currency TEXT,
        github_community_json TEXT,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_user_profiles_user_id ON user_profiles(user_id)').run();

    // 为已有表添加 primary_currency 列（如果不存在）
    try {
      await db.prepare("ALTER TABLE user_profiles ADD COLUMN primary_currency TEXT").run();
    } catch { /* 列已存在则忽略 */ }

    // v12（上游 alembic 0031）：GitHub 社区荣誉 JSON blob（含只读 token/档案/偏好）
    try {
      await db.prepare("ALTER TABLE user_profiles ADD COLUMN github_community_json TEXT").run();
    } catch { /* 列已存在则忽略 */ }

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON refresh_tokens(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_refresh_tokens_device_id ON refresh_tokens(device_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_refresh_tokens_token_hash ON refresh_tokens(token_hash)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS personal_access_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        prefix TEXT NOT NULL,
        scopes_json TEXT DEFAULT '[]' NOT NULL,
        expires_at TEXT,
        last_used_at TEXT,
        last_used_ip TEXT,
        revoked_at TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_pats_user_id ON personal_access_tokens(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_pats_token_hash ON personal_access_tokens(token_hash)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_pats_prefix ON personal_access_tokens(prefix)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_pat_user_active ON personal_access_tokens(user_id, revoked_at)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS mcp_call_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        pat_id TEXT REFERENCES personal_access_tokens(id) ON DELETE SET NULL,
        pat_prefix TEXT,
        pat_name TEXT,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        args_summary TEXT,
        duration_ms INTEGER DEFAULT 0 NOT NULL,
        client_ip TEXT,
        called_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_call_user_time ON mcp_call_logs(user_id, called_at DESC)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_call_logs_user_id ON mcp_call_logs(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_call_logs_pat_id ON mcp_call_logs(pat_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_call_logs_tool_name ON mcp_call_logs(tool_name)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_call_logs_status ON mcp_call_logs(status)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_call_logs_called_at ON mcp_call_logs(called_at)').run();

    // ── #133 MCP 工作流（对齐原版 alembic 0021_mcp_workflows）──
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS mcp_write_operations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        request_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        results_json TEXT NOT NULL,
        error_json TEXT,
        lease_id TEXT,
        lease_until TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        CONSTRAINT uq_mcp_operation_key UNIQUE (user_id, request_key)
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_write_ops_user ON mcp_write_operations(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_write_ops_ledger ON mcp_write_operations(ledger_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS mcp_state_records (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL,
        data_json TEXT NOT NULL,
        next_due_at TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_state_user ON mcp_state_records(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_state_ledger ON mcp_state_records(ledger_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_state_kind ON mcp_state_records(kind)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_state_status ON mcp_state_records(status)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_state_due ON mcp_state_records(next_due_at)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS mcp_source_references (
        id TEXT PRIMARY KEY,
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        tx_sync_id TEXT NOT NULL,
        source_system TEXT NOT NULL,
        source_id TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        CONSTRAINT uq_mcp_source_identity UNIQUE (ledger_id, source_system, source_id)
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_src_ledger ON mcp_source_references(ledger_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_mcp_src_tx ON mcp_source_references(tx_sync_id)').run();


    await db.prepare(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        ledger_id TEXT REFERENCES ledgers(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    // For existing databases, add missing columns before creating indexes
    const safeAddColumn = async (table: string, column: string, def: string) => {
      try { await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`).run(); } catch { /* exists */ }
    };

    // read_tx_projection: add exclude columns
    await safeAddColumn('read_tx_projection', 'exclude_from_stats', 'BOOLEAN DEFAULT 0');
    // v9（#155 / 上游 alembic 0028）：user_account_projection 账单日归属偏好
    await safeAddColumn('user_account_projection', 'billing_day_rule', 'TEXT');
    await safeAddColumn('read_tx_projection', 'exclude_from_budget', 'BOOLEAN DEFAULT 0');

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_audit_logs_user_time ON audit_logs(user_id, created_at DESC)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)').run();
    // 注：idx_audit_logs_entity(entity_type, entity_id) 曾建于 audit_logs，
    // v3 迁移已删除该表 entity_type/entity_id 列（见下方迁移 DROP INDEX），
    // 全新库再执行会 no such column 导致整个初始化中断——已移除。
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_audit_logs_ledger ON audit_logs(ledger_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON audit_logs(user_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT DEFAULT 'Unknown Device' NOT NULL,
        platform TEXT DEFAULT 'unknown' NOT NULL,
        app_version TEXT,
        os_version TEXT,
        device_model TEXT,
        last_ip TEXT,
        last_seen_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        revoked_at TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_devices_user_id ON devices(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_devices_last_seen_at ON devices(last_seen_at)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_devices_revoked_at ON devices(revoked_at)').run();

    // v6：上游 alembic/0024 — 认证设备的同步失败连续计数（每个方向一条）。
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS device_sync_failures (
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        direction TEXT NOT NULL,
        incident_id TEXT NOT NULL,
        failure_count INTEGER NOT NULL,
        reason TEXT NOT NULL,
        first_failed_at TEXT NOT NULL,
        last_failed_at TEXT NOT NULL,
        PRIMARY KEY (device_id, direction)
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS ledgers (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        name TEXT,
        currency TEXT DEFAULT 'CNY' NOT NULL,
        month_start_day INTEGER DEFAULT 1 NOT NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        UNIQUE(user_id, external_id)
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledgers_user_id ON ledgers(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledgers_external_id ON ledgers(external_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS ledger_members (
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT DEFAULT 'editor' NOT NULL,
        invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        joined_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        PRIMARY KEY (ledger_id, user_id)
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledger_members_ledger_id ON ledger_members(ledger_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledger_members_user_id ON ledger_members(user_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS ledger_invites (
        code TEXT PRIMARY KEY,
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_role TEXT DEFAULT 'editor' NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS sync_changes (
        change_id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ledger_id TEXT REFERENCES ledgers(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL,
        entity_sync_id TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_device_id TEXT,
        updated_by_user_id TEXT,
        scope TEXT DEFAULT 'ledger' NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_user_cursor ON sync_changes(user_id, change_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_ledger_cursor ON sync_changes(ledger_id, change_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_entity_latest ON sync_changes(ledger_id, entity_type, entity_sync_id, change_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_entity_sync ON sync_changes(entity_type, entity_sync_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_user_id ON sync_changes(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_ledger_id ON sync_changes(ledger_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_entity_type ON sync_changes(entity_type)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_action ON sync_changes(action)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_scope ON sync_changes(scope)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_user_scope ON sync_changes(user_id, scope, change_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_entity_sync_id ON sync_changes(entity_sync_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_updated_at ON sync_changes(updated_at)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_updated_by_device_id ON sync_changes(updated_by_device_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_changes_updated_by_user_id ON sync_changes(updated_by_user_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS sync_cursors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        ledger_external_id TEXT NOT NULL,
        last_cursor INTEGER DEFAULT 0 NOT NULL,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        UNIQUE(user_id, device_id, ledger_external_id)
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_cursors_user_id ON sync_cursors(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_cursors_device_id ON sync_cursors(device_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_cursors_ledger_external_id ON sync_cursors(ledger_external_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS sync_push_idempotency (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        expires_at TEXT NOT NULL,
        UNIQUE(user_id, device_id, idempotency_key)
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_push_idempotency_user_id ON sync_push_idempotency(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_push_idempotency_expires_at ON sync_push_idempotency(expires_at)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_push_idempotency_device_id ON sync_push_idempotency(device_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_push_idempotency_idempotency_key ON sync_push_idempotency(idempotency_key)').run();

    // v7：上游 alembic/0025 — 逐项写入的持久回执（设备 + 操作 ID 幂等，
    // 保留原始标识符，即使账本/事件随后被删除或压缩）。
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS sync_operation_receipts (
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL,
        change_id INTEGER NOT NULL,
        ledger_id TEXT,
        entity_type TEXT NOT NULL,
        entity_sync_id TEXT NOT NULL,
        action TEXT NOT NULL,
        PRIMARY KEY (device_id, operation_id)
      )
    `).run();

    // v7：上游 alembic/0026 — 跨进程用户寻址的短生命周期 WS 帧中转。
    // （Workers 架构下实时投递由 BEECOUNT_DO 原生完成，该表仅保留协议
    //   数据面；我们的实现不写入，也不轮询。）
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS ws_relay_frames (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS ix_ws_relay_frames_created_at ON ws_relay_frames(created_at)').run();

    // v6：上游 alembic/0022 — 跨账本移动的幂等回执与源身份退休标记。
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS transaction_move_receipts (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        PRIMARY KEY (user_id, operation_id)
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS transaction_move_retirements (
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        sync_id TEXT NOT NULL,
        PRIMARY KEY (ledger_id, sync_id)
      )
    `).run();

    // v6：上游 alembic/0023 — 个人通知已读回执。
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS user_notification_reads (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        notification_id TEXT NOT NULL,
        PRIMARY KEY (user_id, notification_id)
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS backup_snapshots (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        snapshot_json TEXT NOT NULL,
        note TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_snapshots_user_id ON backup_snapshots(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_snapshots_ledger_id ON backup_snapshots(ledger_id)').run();

    // 备份产物（对齐原版 BackupArtifact）：upload-db / upload-snapshot 各写一条，
    // 列表 /admin/backups/artifacts 读这张表（kind=db|snapshot、checksum、文件名等）。
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS backup_artifacts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        file_name TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        content_type TEXT,
        checksum_sha256 TEXT NOT NULL,
        size_bytes INTEGER DEFAULT 0 NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_artifacts_user_id ON backup_artifacts(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_artifacts_ledger_created ON backup_artifacts(ledger_id, created_at)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_artifacts_kind ON backup_artifacts(kind)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_artifacts_checksum_sha256 ON backup_artifacts(checksum_sha256)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_artifacts_created_at ON backup_artifacts(created_at)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_artifacts_ledger_id ON backup_artifacts(ledger_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS backup_remotes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        backend_type TEXT NOT NULL,
        config_summary TEXT,
        encrypted BOOLEAN DEFAULT 0 NOT NULL,
        last_test_at TEXT,
        last_test_ok BOOLEAN,
        last_test_error TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        UNIQUE(user_id, name)
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_remotes_backend_type ON backup_remotes(backend_type)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS backup_schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        cron_expr TEXT NOT NULL,
        retention_days INTEGER DEFAULT 30 NOT NULL,
        include_attachments BOOLEAN DEFAULT 1 NOT NULL,
        enabled BOOLEAN DEFAULT 1 NOT NULL,
        next_run_at TEXT,
        last_run_at TEXT,
        last_run_status TEXT,
        cron_effective_at TEXT,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_schedules_user_id ON backup_schedules(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_schedules_enabled ON backup_schedules(enabled)').run();

    // v6：上游 alembic/0024 — cron 生效边界（通知中心判断「过期待备份」用）。
    await safeAddColumn('backup_schedules', 'cron_effective_at', 'TEXT');

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS backup_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        schedule_id INTEGER REFERENCES backup_schedules(id) ON DELETE SET NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending',
        error_message TEXT,
        log_text TEXT,
        bytes_total INTEGER,
        backup_filename TEXT,
        started_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        finished_at TEXT
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_runs_schedule_id ON backup_runs(schedule_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_runs_status ON backup_runs(status)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_runs_started_at ON backup_runs(started_at DESC)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS backup_run_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES backup_runs(id) ON DELETE CASCADE,
        remote_id INTEGER NOT NULL REFERENCES backup_remotes(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending',
        started_at TEXT,
        finished_at TEXT,
        bytes_transferred INTEGER,
        error_message TEXT
      )
    `).run();

    // schedule ↔ remote 多对多（对齐原版 BackupScheduleRemote）：一个 schedule
    // 可 fan-out 推到多个 remote，按 sort_order 排序。
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS backup_schedule_remotes (
        schedule_id INTEGER NOT NULL REFERENCES backup_schedules(id) ON DELETE CASCADE,
        remote_id INTEGER NOT NULL REFERENCES backup_remotes(id) ON DELETE RESTRICT,
        sort_order INTEGER DEFAULT 0 NOT NULL,
        PRIMARY KEY (schedule_id, remote_id)
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_schedule_remotes_remote ON backup_schedule_remotes(remote_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS backup_restores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        run_id INTEGER REFERENCES backup_runs(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'preparing',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        finished_at TEXT,
        extracted_path TEXT,
        error_message TEXT
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_restores_user_id ON backup_restores(user_id)').run();

    // 为已存在的数据库添加缺失列
    for (const col of ['finished_at', 'extracted_path', 'error_message']) {
      try {
        await db.prepare(`ALTER TABLE backup_restores ADD COLUMN ${col} TEXT`).run();
      } catch { /* 列已存在 */ }
    }

    // v11（上游 alembic 0030）：年度邀请每个账户一行，跨 App/Web 原子共享
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS annual_reminders (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        muted BOOLEAN NOT NULL DEFAULT 0,
        shown_year INTEGER NOT NULL DEFAULT 0,
        shown_at INTEGER NOT NULL DEFAULT 0,
        viewed_year INTEGER NOT NULL DEFAULT 0,
        hidden_year INTEGER NOT NULL DEFAULT 0
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS attachment_files (
        id TEXT PRIMARY KEY,
        ledger_id TEXT REFERENCES ledgers(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER DEFAULT 0 NOT NULL,
        mime_type TEXT,
        file_name TEXT,
        storage_path TEXT NOT NULL,
        attachment_kind TEXT DEFAULT 'transaction' NOT NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS idx_attachment_files_sha256 ON attachment_files(sha256)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_attachment_files_ledger_created ON attachment_files(ledger_id, created_at)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_attachment_files_user_id ON attachment_files(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_attachment_files_created_at ON attachment_files(created_at)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_attachment_files_ledger_id ON attachment_files(ledger_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS read_tx_projection (
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        sync_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        tx_type TEXT NOT NULL,
        amount REAL DEFAULT 0.0 NOT NULL,
        happened_at TEXT NOT NULL,
        note TEXT,
        category_sync_id TEXT,
        category_name TEXT,
        category_kind TEXT,
        account_sync_id TEXT,
        account_name TEXT,
        from_account_sync_id TEXT,
        from_account_name TEXT,
        to_account_sync_id TEXT,
        to_account_name TEXT,
        tags_csv TEXT,
        tag_sync_ids_json TEXT,
        attachments_json TEXT,
        -- v7（上游 alembic/0027）：设备仍在分批上传的交易，被移除的附件 id
        -- 先挂起（附 1 天宽限期），等 manifest 补全后再判定是否真正孤立。
        pending_attachment_gc_json TEXT,
        attachment_gc_after TEXT,
        tx_index INTEGER DEFAULT 0 NOT NULL,
        created_by_user_id TEXT,
        last_edited_by_user_id TEXT,
        source_change_id INTEGER DEFAULT 0 NOT NULL,
        exclude_from_stats BOOLEAN DEFAULT 0 NOT NULL,
        exclude_from_budget BOOLEAN DEFAULT 0 NOT NULL,
        PRIMARY KEY (ledger_id, sync_id)
      )
    `).run();

    // Migrate: add last_edited_by_user_id to existing read_tx_projection
    await safeAddColumn('read_tx_projection', 'last_edited_by_user_id', 'TEXT');
    // Migrate: add currency_code/native_amount for multi-currency (0018)
    await safeAddColumn('read_tx_projection', 'currency_code', 'TEXT');
    await safeAddColumn('read_tx_projection', 'native_amount', 'REAL');
    // v7（上游 alembic/0027）：挂起的附件 GC 候选与到期时间
    await safeAddColumn('read_tx_projection', 'pending_attachment_gc_json', 'TEXT');
    await safeAddColumn('read_tx_projection', 'attachment_gc_after', 'TEXT');
    await db.prepare('CREATE INDEX IF NOT EXISTS ix_read_tx_projection_attachment_gc_after ON read_tx_projection(attachment_gc_after)').run();

    await db.prepare('CREATE INDEX IF NOT EXISTS ix_read_tx_ledger_time ON read_tx_projection(ledger_id, happened_at DESC, tx_index DESC)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS ix_read_tx_ledger_category ON read_tx_projection(ledger_id, category_sync_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS ix_read_tx_ledger_account ON read_tx_projection(ledger_id, account_sync_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS ix_read_tx_user_time ON read_tx_projection(user_id, happened_at DESC)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_read_tx_user_id ON read_tx_projection(user_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS user_account_projection (
        sync_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT,
        account_type TEXT,
        currency TEXT,
        initial_balance REAL,
        note TEXT,
        credit_limit REAL,
        billing_day INTEGER,
        payment_due_day INTEGER,
        bank_name TEXT,
        card_last_four TEXT,
        hidden INTEGER NOT NULL DEFAULT 0,
        -- v10（#180 / 上游 alembic 0029）：不计入总资产(BeeCount #651)
        exclude_from_total INTEGER NOT NULL DEFAULT 0,
        -- v9（#155 / 上游 alembic 0028）：信用卡账单日当天消费归属偏好
        -- 'next_cycle' | 'current_cycle' | NULL（未设置时 Web 端回退 next_cycle）
        billing_day_rule TEXT,
        source_change_id INTEGER DEFAULT 0 NOT NULL,
        PRIMARY KEY (user_id, sync_id)
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS user_category_projection (
        sync_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT,
        kind TEXT,
        level INTEGER,
        sort_order INTEGER,
        icon TEXT,
        icon_type TEXT,
        custom_icon_path TEXT,
        icon_cloud_file_id TEXT,
        icon_cloud_sha256 TEXT,
        parent_name TEXT,
        parent_sync_id TEXT,
        source_change_id INTEGER DEFAULT 0 NOT NULL,
        PRIMARY KEY (user_id, sync_id)
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS ix_user_cat_kind ON user_category_projection(user_id, kind)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS user_tag_projection (
        sync_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT,
        color TEXT,
        source_change_id INTEGER DEFAULT 0 NOT NULL,
        PRIMARY KEY (user_id, sync_id)
      )
    `).run();

    // ---- 迁移：老合并表 read_*_projection → user_*_projection（对齐原版 0010）----
    // 老库(0010 之前结构)里 projection 挂在 ledger_id 上；新表按 (user_id, sync_id)
    // 主键去重。同 key 取 source_change_id 最大(全局递增)的版本，杜绝重复行。
    // 幂等：仅当新表无该行时插入；旧表 migrate 后 drop。
    const migAccount = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).bind('read_account_projection').first<{ name: string }>();
    if (migAccount) {
      await db.prepare(
        `INSERT OR IGNORE INTO user_account_projection (sync_id, user_id, name, account_type, currency, initial_balance, note, credit_limit, billing_day, payment_due_day, bank_name, card_last_four, hidden, source_change_id)
         SELECT p.sync_id, p.user_id, p.name, p.account_type, p.currency, p.initial_balance,
                p.note, p.credit_limit, p.billing_day, p.payment_due_day, p.bank_name, p.card_last_four,
                COALESCE(p.hidden, 0), p.source_change_id
         FROM read_account_projection p
         INNER JOIN (
           SELECT user_id, sync_id, MAX(source_change_id) AS max_src
           FROM read_account_projection GROUP BY user_id, sync_id
         ) latest
         ON latest.user_id = p.user_id AND latest.sync_id = p.sync_id AND latest.max_src = p.source_change_id`
      ).run();
    }
    const migCategory = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).bind('read_category_projection').first<{ name: string }>();
    if (migCategory) {
      await db.prepare(
        `INSERT OR IGNORE INTO user_category_projection (sync_id, user_id, name, kind, level, sort_order, icon, icon_type, custom_icon_path, icon_cloud_file_id, icon_cloud_sha256, parent_name, parent_sync_id, source_change_id)
         SELECT p.sync_id, p.user_id, p.name, p.kind, p.level, p.sort_order,
                p.icon, p.icon_type, p.custom_icon_path, p.icon_cloud_file_id, p.icon_cloud_sha256,
                p.parent_name, p.parent_sync_id, p.source_change_id
         FROM read_category_projection p
         INNER JOIN (
           SELECT user_id, sync_id, MAX(source_change_id) AS max_src
           FROM read_category_projection GROUP BY user_id, sync_id
         ) latest
         ON latest.user_id = p.user_id AND latest.sync_id = p.sync_id AND latest.max_src = p.source_change_id`
      ).run();
    }
    const migTag = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).bind('read_tag_projection').first<{ name: string }>();
    if (migTag) {
      await db.prepare(
        `INSERT OR IGNORE INTO user_tag_projection (sync_id, user_id, name, color, source_change_id)
         SELECT p.sync_id, p.user_id, p.name, p.color, p.source_change_id
         FROM read_tag_projection p
         INNER JOIN (
           SELECT user_id, sync_id, MAX(source_change_id) AS max_src
           FROM read_tag_projection GROUP BY user_id, sync_id
         ) latest
         ON latest.user_id = p.user_id AND latest.sync_id = p.sync_id AND latest.max_src = p.source_change_id`
      ).run();
    }
    for (const oldTbl of ['read_account_projection', 'read_category_projection', 'read_tag_projection']) {
      const hasOld = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).bind(oldTbl).first<{ name: string }>();
      if (hasOld) {
        // 迁移 INSERT（上方已 await 完成）后旧表数据已全部搬入 user_*，直接删
        await db.prepare(`DROP TABLE IF EXISTS ${oldTbl}`).run();
      }
    }

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS read_budget_projection (
        ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
        sync_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        budget_type TEXT,
        category_sync_id TEXT,
        amount REAL,
        period TEXT,
        start_day INTEGER,
        enabled BOOLEAN DEFAULT 1 NOT NULL,
        source_change_id INTEGER DEFAULT 0 NOT NULL,
        PRIMARY KEY (ledger_id, sync_id)
      )
    `).run();

    await db.prepare('CREATE INDEX IF NOT EXISTS ix_read_budget_ledger_cat ON read_budget_projection(ledger_id, category_sync_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_read_budget_user_id ON read_budget_projection(user_id)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS system_settings (
        id TEXT PRIMARY KEY,
        timezone_offset INTEGER DEFAULT 0,
        cloud_config_json TEXT,
        setup_completed BOOLEAN DEFAULT 0 NOT NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    // 通用 key-value 配置表（S3 上传配置等，sys_config.ts 读取；对齐迁移 0003_add_settings_table.sql）
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_settings_key ON settings(key)').run();

    // 手动汇率覆盖投影（对齐原版 0016 user_exchange_rate_projection）：
    // 主键 (user_id, sync_id)，rate 存 decimal 字符串，source_change_id 记来源同步变更。
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS user_exchange_rate_projection (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sync_id TEXT NOT NULL,
        base_currency TEXT NOT NULL,
        quote_currency TEXT NOT NULL,
        rate TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        source_change_id INTEGER DEFAULT 0 NOT NULL,
        PRIMARY KEY (user_id, sync_id)
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS ix_user_rate_pair ON user_exchange_rate_projection(user_id, base_currency, quote_currency)').run();

    // 迁移（对齐原版 0016）：老表 exchange_rate_overrides → user_exchange_rate_projection。
    // 老表 UNIQUE(user_id, base_currency, quote_currency) 保证无重复币对；
    // 新表主键 (user_id, sync_id)，source_change_id 老数据无从追溯，置 0。
    const migRateOverride = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).bind('exchange_rate_overrides').first<{ name: string }>();
    if (migRateOverride) {
      await db.prepare(
        `INSERT OR IGNORE INTO user_exchange_rate_projection (user_id, sync_id, base_currency, quote_currency, rate, updated_at, source_change_id)
         SELECT user_id, sync_id, base_currency, quote_currency, rate, updated_at, 0
         FROM exchange_rate_overrides`
      ).run();
      await db.prepare(`DROP TABLE IF EXISTS exchange_rate_overrides`).run();
    }

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS exchange_rate_cache (
        base_currency TEXT PRIMARY KEY,
        rate_date TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'exchangerate-api.com',
        payload_json TEXT NOT NULL,
        fetched_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();

    // B2 截图记账临时图片缓存（对齐原版 image_cache.py，30 分钟 TTL）
    // Workers 无跨请求内存，用 D1 + R2 持久化；consume 时一次性删除。
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS ai_image_cache (
        image_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        r2_key TEXT NOT NULL,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ai_image_cache_user ON ai_image_cache(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ai_image_cache_created ON ai_image_cache(created_at)').run();

    // 迁移：user_account_projection 添加 hidden 列（用于隐藏/归档账户）
    try {
      await db.prepare("ALTER TABLE user_account_projection ADD COLUMN hidden INTEGER DEFAULT 0").run();
    } catch { /* 列已存在则忽略 */ }
    // 迁移：user_account_projection 添加 exclude_from_total 列（#180 / 上游 0029）
    try {
      await db.prepare("ALTER TABLE user_account_projection ADD COLUMN exclude_from_total INTEGER NOT NULL DEFAULT 0").run();
    } catch { /* 列已存在则忽略 */ }

    // 迁移：user_category_projection 添加 parent_sync_id 列（用于子分类展开）
    try {
      await db.prepare("ALTER TABLE user_category_projection ADD COLUMN parent_sync_id TEXT").run();
    } catch { /* 列已存在则忽略 */ }

    // ================= SCHEMA v3：对齐原版 Alembic 最终结构 =================
    // 1) backup_remotes 加 user_id（排最前：即使中途被打断也先消除备份 500；不重建表
    //    以免 backup_run_targets/backup_schedule_remotes 外键阻止 DROP 父表）
    // 2) 重建 ledger_members：复合主键 (ledger_id,user_id) + 补 invited_by（从 ledger_invites 回填邀请人）
    // 3) 重建 ledger_invites：code 改主键，去自增 id
    // 4) 老 backup_runs 的完整 R2 key 回填到 backup_artifacts.storage_path（删列后恢复仍可定位文件）
    // 5) 删冗余列：ledgers(role/is_shared/invite_code/invite_expires_at——可从成员/邀请派生)、
    //    refresh_tokens(client_type)、audit_logs(entity_type/entity_id/details_json/level/logger)、
    //    backup_schedules(remote_ids→M2M 表、timezone_offset→system_settings 时区)、
    //    backup_runs(ledger_id→artifacts.ledger_id、remote_id→run_targets.remote_id、backup_path→artifacts.storage_path)、
    //    backup_snapshots(kind/file_name/content_type/checksum/size→backup_artifacts 同名字段)
    const tableHasColumn = async (table: string, col: string) => {
      try { await db.prepare(`SELECT ${col} FROM ${table} LIMIT 1`).first(); return true; } catch { return false; }
    };
    const safeDropColumn = async (table: string, column: string) => {
      try { await db.prepare(`ALTER TABLE ${table} DROP COLUMN ${column}`).run(); } catch { /* 列不存在则忽略 */ }
    };

    // 1) backup_remotes 加 user_id（最关键，排最前：即使迁移中途被配额/异常打断，
    //    先完成的也是消除备份 500 的一步。不重建表：backup_run_targets/
    //    backup_schedule_remotes 外键引用它，DROP 父表会触发 FK 错误卡死迁移）。
    //    存量全局远端回填给管理员；列级对齐已满足（checker 只比列集合），
    //    UNIQUE(user_id, name) 约束由代码保证（单管理员 + 同名唯一校验）。
    if (!(await tableHasColumn('backup_remotes', 'user_id'))) {
      try { await db.prepare('ALTER TABLE backup_remotes ADD COLUMN user_id TEXT').run(); } catch { /* 已存在 */ }
      const admin = await db.prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY created_at LIMIT 1').first<{ id: string }>()
        ?? await db.prepare('SELECT id FROM users ORDER BY created_at LIMIT 1').first<{ id: string }>();
      if (admin?.id) {
        await db.prepare('UPDATE backup_remotes SET user_id = ? WHERE user_id IS NULL OR user_id = \'\'').bind(admin.id).run();
      }
    }

    // 2) ledger_members 重建（旧结构有自增 id 列才需要；IF NOT EXISTS 保证中途失败可重试）
    if (await tableHasColumn('ledger_members', 'id')) {
      await db.prepare(`
        CREATE TABLE IF NOT EXISTS ledger_members_new (
          ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT DEFAULT 'editor' NOT NULL,
          invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          joined_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
          PRIMARY KEY (ledger_id, user_id)
        )
      `).run();
      await db.prepare(
        `INSERT OR IGNORE INTO ledger_members_new (ledger_id, user_id, role, invited_by, joined_at)
         SELECT m.ledger_id, m.user_id, m.role,
                (SELECT i.invited_by FROM ledger_invites i
                  WHERE i.ledger_id = m.ledger_id AND i.used_by = m.user_id AND i.used_at IS NOT NULL
                  ORDER BY i.expires_at DESC LIMIT 1),
                m.joined_at
         FROM ledger_members m`
      ).run();
      await db.prepare('DROP TABLE ledger_members').run();
      await db.prepare('ALTER TABLE ledger_members_new RENAME TO ledger_members').run();
      await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledger_members_ledger_id ON ledger_members(ledger_id)').run();
      await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledger_members_user_id ON ledger_members(user_id)').run();
    }

    // 3) ledger_invites 重建（旧结构有 id 列才需要；IF NOT EXISTS 保证可重试）
    if (await tableHasColumn('ledger_invites', 'id')) {
      await db.prepare(`
        CREATE TABLE IF NOT EXISTS ledger_invites_new (
          code TEXT PRIMARY KEY,
          ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
          invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          target_role TEXT DEFAULT 'editor' NOT NULL,
          expires_at TEXT NOT NULL,
          used_at TEXT,
          used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
        )
      `).run();
      await db.prepare(
        `INSERT OR IGNORE INTO ledger_invites_new (code, ledger_id, invited_by, target_role, expires_at, used_at, used_by, created_at)
         SELECT code, ledger_id, invited_by, target_role, expires_at, used_at, used_by, created_at FROM ledger_invites`
      ).run();
      await db.prepare('DROP TABLE ledger_invites').run();
      await db.prepare('ALTER TABLE ledger_invites_new RENAME TO ledger_invites').run();
      await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledger_invites_code ON ledger_invites(code)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledger_invites_expires_at ON ledger_invites(expires_at)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ledger_invites_ledger_id ON ledger_invites(ledger_id)').run();
    }

    // 4) 老 backup_runs 的 R2 key 回填到 backup_artifacts（删 backup_path 前执行）
    if (await tableHasColumn('backup_runs', 'backup_path')) {
      await db.prepare(
        `INSERT OR IGNORE INTO backup_artifacts (id, user_id, ledger_id, kind, file_name, storage_path, content_type, checksum_sha256, size_bytes, metadata_json, created_at)
         SELECT 'run-' || run.id, run.user_id, COALESCE(run.ledger_id, ''), 'db', run.backup_filename, run.backup_path, NULL, '', COALESCE(run.bytes_total, 0), '{}', run.started_at
         FROM backup_runs run
         WHERE run.backup_path IS NOT NULL AND run.backup_path != ''
           AND NOT EXISTS (SELECT 1 FROM backup_artifacts a WHERE a.storage_path = run.backup_path)`
      ).run();
    }

    // 5) 删冗余列（先删依赖它们的索引）    try { await db.prepare('DROP INDEX IF EXISTS idx_ledgers_invite_code').run(); } catch {}
    await safeDropColumn('ledgers', 'role');
    await safeDropColumn('ledgers', 'is_shared');
    await safeDropColumn('ledgers', 'invite_code');
    await safeDropColumn('ledgers', 'invite_expires_at');
    await safeDropColumn('refresh_tokens', 'client_type');
    try { await db.prepare('DROP INDEX IF EXISTS idx_audit_logs_entity').run(); } catch {}
    await safeDropColumn('audit_logs', 'entity_type');
    await safeDropColumn('audit_logs', 'entity_id');
    await safeDropColumn('audit_logs', 'details_json');
    await safeDropColumn('audit_logs', 'level');
    await safeDropColumn('audit_logs', 'logger');
    await safeDropColumn('backup_schedules', 'remote_ids');
    await safeDropColumn('backup_schedules', 'timezone_offset');
    try { await db.prepare('DROP INDEX IF EXISTS idx_backup_runs_ledger_id').run(); } catch {}
    await safeDropColumn('backup_runs', 'ledger_id');
    await safeDropColumn('backup_runs', 'remote_id');
    await safeDropColumn('backup_runs', 'backup_path');
    await safeDropColumn('backup_snapshots', 'kind');
    await safeDropColumn('backup_snapshots', 'file_name');
    await safeDropColumn('backup_snapshots', 'content_type');
    await safeDropColumn('backup_snapshots', 'checksum');
    await safeDropColumn('backup_snapshots', 'size');

    // v4：0020 等价数据修复——回填可唯一解析的分类父级关联（幂等，上游 alembic/0020）。
    // 仅当「同名同 kind 顶级无父的父」恰好一个时才回填；歧义/删除的不猜。
    try {
      await db.prepare(
        `UPDATE user_category_projection
         SET parent_sync_id = (
           SELECT MIN(parent.sync_id) FROM user_category_projection parent
           WHERE parent.user_id = user_category_projection.user_id
             AND parent.kind = user_category_projection.kind
             AND parent.name = user_category_projection.parent_name
             AND parent.sync_id <> user_category_projection.sync_id
             AND COALESCE(parent.level, 1) = 1
             AND parent.parent_sync_id IS NULL AND parent.parent_name IS NULL
         )
         WHERE parent_sync_id IS NULL AND parent_name IS NOT NULL
           AND (SELECT COUNT(*) FROM user_category_projection parent
                WHERE parent.user_id = user_category_projection.user_id
                  AND parent.kind = user_category_projection.kind
                  AND parent.name = user_category_projection.parent_name
                  AND parent.sync_id <> user_category_projection.sync_id
                  AND COALESCE(parent.level, 1) = 1
                  AND parent.parent_sync_id IS NULL AND parent.parent_name IS NULL) = 1`
      ).run();
      await db.prepare(
        `UPDATE user_category_projection
         SET parent_name = (
           SELECT parent.name FROM user_category_projection parent
           WHERE parent.user_id = user_category_projection.user_id
             AND parent.kind = user_category_projection.kind
             AND parent.sync_id = user_category_projection.parent_sync_id
             AND parent.sync_id <> user_category_projection.sync_id
             AND COALESCE(parent.level, 1) = 1
         )
         WHERE parent_sync_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM user_category_projection parent
                       WHERE parent.user_id = user_category_projection.user_id
                         AND parent.kind = user_category_projection.kind
                         AND parent.sync_id = user_category_projection.parent_sync_id
                         AND parent.sync_id <> user_category_projection.sync_id
                         AND COALESCE(parent.level, 1) = 1)`
      ).run();
    } catch { /* 表结构异常时跳过数据修复，不影响初始化主流程 */ }

    // v6：0024 等价数据修复——回填 backup_schedules.cron_effective_at（幂等，上游 alembic/0024）。
    // updated_at 会被调度器/运行结果刷新，只有用户编辑才是旧 cron 表达式的安全历史边界；
    // 没有编辑审计记录时退回到 created_at。
    try {
      await db.prepare(
        `UPDATE backup_schedules
         SET cron_effective_at = COALESCE(
           (SELECT MAX(a.created_at) FROM audit_logs a
            WHERE a.user_id = backup_schedules.user_id
              AND a.action = 'backup_schedule_update'
              AND json_extract(a.metadata_json, '$.scheduleId') = backup_schedules.id),
           created_at
         )
         WHERE cron_effective_at IS NULL`
      ).run();
    } catch { /* 表结构异常时跳过数据修复，不影响初始化主流程 */ }

    // v13：统一 read_tx_projection.happened_at 为固定 3 位毫秒 UTC Z 文本，
    // 避免 App（.000Z）与 Web（+00:00 / 无小数）混存导致排序和日期边界比较错乱。
    // 失败时留 pending 标记（版本号照常推进），后续冷启动在快路径里重试，不阻塞请求。
    try {
      await normalizeProjectionHappenedAt(db);
    } catch (err) {
      console.warn('[INIT] v13 happened_at normalization failed, will retry on next cold start:', (err as Error).message);
      try {
        await db.prepare(
          `INSERT OR REPLACE INTO app_metadata (key, value, updated_at)
           VALUES ('happened_at_normalize_pending', '1', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
        ).run();
      } catch { /* 标记写不进去也只能放弃 */ }
    }

    // v8：旧 MCP 写入的周期规则行 revision 可能为 NULL/0（关闭/停用需要
    // expected_revision 比对，前端会带上列表返回的 revision）—— 幂等回填为 1。
    try {
      await db.prepare(
        'UPDATE mcp_state_records SET revision = 1 WHERE kind = \'recurring_rule\' AND (revision IS NULL OR revision < 1)'
      ).run();
    } catch { /* 表结构异常时跳过数据修复，不影响初始化主流程 */ }

    // 全部 DDL 完成后记录版本，后续冷启动直接短路
    await db.prepare(
      `INSERT OR REPLACE INTO app_metadata (key, value, updated_at)
       VALUES ('schema_version', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
    ).bind(String(SCHEMA_VERSION)).run();

    // 迁移成功 → 清除失败标记
    try { await db.prepare(`DELETE FROM app_metadata WHERE key = 'schema_migration_error'`).run(); } catch {}

    console.log('[INIT] Database tables created/verified successfully');

  } catch (error) {
    console.error('[INIT] Failed to initialize database:', error);
    // 记录失败时间（退避用），避免冷启动重跑烧配额
    try {
      await db.prepare(
        `INSERT OR REPLACE INTO app_metadata (key, value, updated_at)
         VALUES ('schema_migration_error', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
      ).bind(new Date().toISOString()).run();
    } catch { /* 标记失败不影响主流程 */ }
    throw error;
  }
}
