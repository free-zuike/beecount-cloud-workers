/**
 * 全量/增量拉取与账本列表：GET /sync/full、/sync/pull、/sync/ledgers（含快照缓存）。
 */
import { Hono } from 'hono';
import { serverLogger } from '../../lib/logger';
import { healBrokenTxUpserts } from '../../lib/tx-heal';
import { recordSyncFailure, recordSyncRecovery } from '../../services/sync-health';
import {
  CODE_VERSION, convertBooleans, enrichTxPayloadsWithUserIds, nullOr, syncClientVersionCheck,
  type Bindings, type SyncDeviceVersionRow, type Variables,
} from './shared';
import { buildWinner, isoUtcOrOriginal, normalizeWinnerAccounts } from './winner';
import { httpError, validationError } from '../../lib/http-error';
import { requireAnyScopes } from '../../middleware/scope';
import { incMetric } from '../../lib/metrics';
import { toPydanticUtcIso, toPythonUtcIso } from '../../lib/datetime';

export const snapshotRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ===========================
// Snapshot Cache（与原版 snapshot_cache 对齐）
// ===========================

export interface CacheEntry { snapshot: unknown; changeId: number; ts: number }
export const snapshotCache = new Map<string, CacheEntry>();
export const CACHE_TTL_MS = 60_000; // 60 秒过期

export function snapshotCacheGet(ledgerId: string, changeId: number): unknown | null {
  const entry = snapshotCache.get(ledgerId);
  if (!entry) return null;
  if (entry.changeId !== changeId) { snapshotCache.delete(ledgerId); return null; }
  if (Date.now() - entry.ts > CACHE_TTL_MS) { snapshotCache.delete(ledgerId); return null; }
  return entry.snapshot;
}

export function snapshotCachePut(ledgerId: string, changeId: number, snapshot: unknown): void {
  snapshotCache.set(ledgerId, { snapshot, changeId, ts: Date.now() });
  // 防止内存泄漏：超过 100 个 entry 时清一半
  if (snapshotCache.size > 100) {
    const keys = [...snapshotCache.keys()];
    for (let i = 0; i < keys.length / 2; i++) snapshotCache.delete(keys[i]);
  }
}

// ---------------------------------------------------------------------------
// GET /sync/pull - 增量拉取：客户端按游标拉取服务端变更
// ---------------------------------------------------------------------------

snapshotRouter.get('/pull', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read'], []);
  if (denied) return denied;
  incMetric('beecount_sync_pull_requests_total');
  const userId = c.get('userId');
  const db = c.env.DB;
  
  const parsePullInt = (name: string, def: number, min: number, max?: number): number | Response => {
    const raw = c.req.query(name);
    if (raw === undefined) return def;
    const trimmed = String(raw).trim();
    if (!/^[+-]?\d+$/.test(trimmed)) {
      return validationError(c, [{
        type: 'int_parsing', loc: ['query', name],
        msg: 'Input should be a valid integer, unable to parse string as an integer',
        input: raw,
      }]);
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return validationError(c, [{
        type: 'int_parsing', loc: ['query', name],
        msg: 'Input should be a valid integer, unable to parse string as an integer',
        input: raw,
      }]);
    }
    if (parsed < min) {
      return validationError(c, [{
        type: 'greater_than_equal', loc: ['query', name],
        msg: `Input should be greater than or equal to ${min}`, input: String(parsed),
      }]);
    }
    if (max !== undefined && parsed > max) {
      return validationError(c, [{
        type: 'less_than_equal', loc: ['query', name],
        msg: `Input should be less than or equal to ${max}`, input: String(parsed),
      }]);
    }
    return parsed;
  };
  const sinceParsed = parsePullInt('since', 0, 0);
  if (sinceParsed instanceof Response) return sinceParsed;
  const limitParsed = parsePullInt('limit', 1000, 1, 5000);
  if (limitParsed instanceof Response) return limitParsed;
  const since = sinceParsed;
  const limit = limitParsed;
  const rawDeviceId = c.req.query('device_id');
  const restoreDeviceId = c.req.query('restore_device_id');

  // #124（上游 e2a1ed4）：设备重建本地库时用 restore_device_id（可跨分页续传）。
  // 冷恢复（since=0 或 restore_device_id）必须包含本设备自己的历史 —— 普通增量
  // 拉取才依赖 WS 过滤自身变更。
  if (restoreDeviceId != null && rawDeviceId != null) {
    return httpError(c, 400, 'Supply only one device identifier');
  }
  const restoring = since === 0 || restoreDeviceId != null;
  const deviceId = restoreDeviceId ?? rawDeviceId;

  serverLogger.info('src.routers.sync', '[SYNC] /sync/pull since:', since, 'limit:', limit, 'device_id:', deviceId, 'restoring:', restoring);

  try {
// 设备验证 + heartbeat
    let deviceVersionRow: SyncDeviceVersionRow | null = null;
    if (deviceId) {
      const device = await db
        .prepare('SELECT id, app_version, platform FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
        .bind(deviceId, userId)
        .first<SyncDeviceVersionRow>();
      if (!device) {
        incMetric('beecount_sync_pull_failed_total');
        return httpError(c, 401, 'Invalid device');
      }
      await db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ? AND user_id = ?')
        .bind(new Date().toISOString(), deviceId, userId).run();
      deviceVersionRow = device;
    }

    // #151：App 版本兼容门控（无 device_id 时仅按 header 校验）
    const versionBlocked = await syncClientVersionCheck(c, deviceVersionRow);
    if (versionBlocked) return versionBlocked;

    // 获取用户可访问的所有账本 ID（严格 LedgerMember）— 与原版 list_accessible_ledgers 对齐
    const accessibleLedgerRows = await db.prepare(
      'SELECT ledger_id AS id FROM ledger_members WHERE user_id = ?'
    ).bind(userId).all<{ id: string }>();
    const accessibleLedgerIds = accessibleLedgerRows.results.map(r => r.id);

    // 自愈：修复补写缺字段的坏交易变更（payload 缺 amount 的 transaction upsert）。
    // 设备端覆盖式应用坏变更会把 amount/日期清成默认值（#B5 事故）；此处补写完整
    // payload 变更，设备端正常同步即覆盖恢复，无需任何手动操作。幂等：补写后该
    // 实体的最新 upsert 已完整，不再命中。
    try {
      const healed = await healBrokenTxUpserts(db, accessibleLedgerIds);
      if (healed > 0) {
        serverLogger.info('src.routers.sync', `[SYNC] /sync/pull healed ${healed} broken tx changes (B5 compensation)`);
      }
    } catch (err) {
      serverLogger.error('src.routers.sync', '[SYNC] /sync/pull healBrokenTxUpserts error (non-fatal):', err);
    }

    let query = `
      SELECT c.change_id, c.entity_type, c.entity_sync_id, c.action, c.payload_json, c.updated_at, c.updated_by_device_id, c.scope, l.external_id as ledger_id
      FROM sync_changes c
      LEFT JOIN ledgers l ON c.ledger_id = l.id
      WHERE `;
    let params: (string | number)[];
    if (accessibleLedgerIds.length > 0) {
      query += `(
        (c.scope = 'user' AND c.user_id = ? AND c.change_id > ?)
        OR (c.scope = 'ledger' AND c.ledger_id IN (${accessibleLedgerIds.map(() => '?').join(',')}) AND c.change_id > ?)
      )`;
      params = [userId, since, ...accessibleLedgerIds, since];
    } else {
      query += `(c.scope = 'user' AND c.user_id = ? AND c.change_id > ?)`;
      params = [userId, since];
    }

    // 与原版对齐：普通增量拉取过滤设备自身变更（依赖 WS 推送获取实时更新）；
    // 冷恢复/重建（restoring）必须返回本设备历史（上游 e2a1ed4 / #124）。
    // SQLite 三值逻辑：NULL != ? 结果为 NULL（视为 false），会把
    // updated_by_device_id IS NULL 的变更（web 端/恢复/导入创建）误过滤掉，
    // 导致 app 拉不到这些交易。必须显式放行 NULL。
    if (deviceId && !restoring) {
      query += ' AND (c.updated_by_device_id IS NULL OR c.updated_by_device_id != ?)';
      params.push(deviceId);
    }
    
    query += ' ORDER BY c.change_id ASC LIMIT ?';
    params.push(limit + 1);

    const changes = await db
      .prepare(query)
      .bind(...params)
      .all<{
        change_id: number;
        entity_type: string;
        entity_sync_id: string;
        action: string;
        payload_json: string;
        updated_at: string;
        ledger_id: string | null;
        updated_by_device_id: string | null;
        scope: string | null;
      }>();

    const allResults = changes.results;
    const hasMore = allResults.length > limit;
    const limitedResults = hasMore ? allResults.slice(0, limit) : allResults;

    let serverCursor = since;
    for (const r of limitedResults) {
      serverCursor = Math.max(serverCursor, r.change_id);
    }

    // 补全 transaction payload 中缺失的 createdByUserId/updatedByUserId（与原版对齐）
    try {
      await enrichTxPayloadsWithUserIds(db, limitedResults);
    } catch (err) {
      serverLogger.error('src.routers.sync', '[SYNC] /sync/pull enrichTxPayloads error (non-fatal):', err);
    }

    const resultTypeCounts: Record<string, number> = {};
    for (const r of limitedResults) {
      resultTypeCounts[r.entity_type] = (resultTypeCounts[r.entity_type] || 0) + 1;
    }
    serverLogger.info('src.routers.sync', '[SYNC] /sync/pull returning:', limitedResults.length, 'changes, has_more:', hasMore, 'by_type:', JSON.stringify(resultTypeCounts));

    // 写回 SyncCursor（per-device per-ledger 游标持久化）
    if (deviceId && limitedResults.length > 0) {
      const perLedgerCursor: Record<string, number> = {};
      for (const r of limitedResults) {
        const lid = r.ledger_id ?? '__user_global__';
        perLedgerCursor[lid] = Math.max(perLedgerCursor[lid] ?? 0, r.change_id);
      }
      const now = new Date().toISOString();
      for (const [ledgerExtId, lastCursor] of Object.entries(perLedgerCursor)) {
        await db.prepare(`INSERT INTO sync_cursors (user_id, device_id, ledger_external_id, last_cursor, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, device_id, ledger_external_id) DO UPDATE SET last_cursor = MAX(sync_cursors.last_cursor, excluded.last_cursor), updated_at = excluded.updated_at`)
          .bind(userId, deviceId, ledgerExtId, lastCursor, now).run();
      }
    }

    // 对齐上游 1.10.x sync_health：任一次成功拉取即清零该设备 pull 方向的连续失败
    if (deviceId) await recordSyncRecovery(db, deviceId, 'pull');

    return c.json({
      changes: limitedResults.map(c => {
        let payload: Record<string, unknown> = {};
        if (c.payload_json) {
          try {
            payload = JSON.parse(c.payload_json);
            convertBooleans(payload);
          } catch (err) {
            serverLogger.error('src.routers.sync', '[SYNC] /sync/pull JSON.parse error for change_id:', c.change_id, 'entity_type:', c.entity_type, 'error:', err);
            payload = {};
          }
        }
        return {
          change_id: c.change_id,
          ledger_id: c.scope === 'user' ? '__user_global__' : (c.ledger_id ?? ''),
          entity_type: c.entity_type,
          entity_sync_id: c.entity_sync_id,
          action: c.action,
          payload,
          updated_at: toPydanticUtcIso(c.updated_at) ?? c.updated_at,
          updated_by_device_id: c.updated_by_device_id ?? null,
          scope: c.scope || 'ledger',
        };
      }),
      server_cursor: serverCursor,
      has_more: hasMore,
    });
  } catch (error) {
    serverLogger.error('src.routers.sync', '[SYNC] /sync/pull error - BEGIN ====================================');
    serverLogger.error('src.routers.sync', '[SYNC] error:', error);
    if (error instanceof Error) {
      serverLogger.error('src.routers.sync', '[SYNC] Error message:', error.message);
      serverLogger.error('src.routers.sync', '[SYNC] Error stack:', error.stack);
    }
    serverLogger.error('src.routers.sync', '[SYNC] /sync/pull error - END ======================================');
    return httpError(c, 500, 'Internal server error');
  }
});

// ---------------------------------------------------------------------------
// GET /sync/ledgers - 列出用户可访问的账本元信息
// ---------------------------------------------------------------------------

snapshotRouter.get('/ledgers', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;

  try {
    // 对齐上游 list_accessible_ledgers: via LedgerMember, order created_at desc
    const memberRows = await db
      .prepare('SELECT ledger_id FROM ledger_members WHERE user_id = ?')
      .bind(userId)
      .all<{ ledger_id: string }>();
    const memberIds = [...new Set(memberRows.results.map((m) => m.ledger_id))];
    let ledgers: Array<{ id: string; external_id: string; name: string; currency: string; created_at: string | null }> = [];
    if (memberIds.length > 0) {
      const ph = memberIds.map(() => '?').join(',');
      const ledgerRows = await db
        .prepare(
          `SELECT id, external_id, name, currency, created_at
           FROM ledgers WHERE id IN (${ph})`,
        )
        .bind(...memberIds)
        .all<{ id: string; external_id: string; name: string; currency: string; created_at: string | null }>();
      ledgers = ledgerRows.results.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
    }

    const result: Array<Record<string, unknown>> = [];

    for (const l of ledgers) {
      // 软删除检查：最后一个 ledger_snapshot delete tombstone
      const tombstone = await db
        .prepare(`SELECT action FROM sync_changes WHERE ledger_id = ? AND entity_type = 'ledger_snapshot' AND action = 'delete' ORDER BY change_id DESC LIMIT 1`)
        .bind(l.id)
        .first<{ action: string }>();
      if (tombstone?.action === 'delete') continue;

      // 检查是否有任何变更（空账本跳过，与原版对齐）
      const latestChangeId = await db
        .prepare('SELECT MAX(change_id) as max_id FROM sync_changes WHERE ledger_id = ?')
        .bind(l.id)
        .first<{ max_id: number | null }>();
      if (!latestChangeId?.max_id) continue;

      // 获取最新变更时间
      const latestUpdated = await db
        .prepare('SELECT updated_at FROM sync_changes WHERE ledger_id = ? ORDER BY change_id DESC LIMIT 1')
        .bind(l.id)
        .first<{ updated_at: string }>();

      const txCount = await db
        .prepare('SELECT COUNT(*) as cnt FROM read_tx_projection WHERE ledger_id = ?')
        .bind(l.id)
        .first<{ cnt: number }>();

      result.push({
        ledger_id: l.external_id,
        path: l.external_id,
        updated_at: toPydanticUtcIso(latestUpdated?.updated_at ?? new Date().toISOString()),
        size: 512 + (txCount?.cnt ?? 0) * 300,
        metadata: { source: 'lazy_rebuild' },
        role: 'owner',
      });
    }

    return c.json(result);
  } catch (error) {
    serverLogger.error('src.routers.sync', '[SYNC] /sync/ledgers error:', error);
    return httpError(c, 500, 'Internal server error');
  }
});

// ---------------------------------------------------------------------------
// GET /sync/full - 全量同步：返回账本完整快照（对齐 snapshot_builder.build）
// ---------------------------------------------------------------------------

snapshotRouter.get('/full', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;

  const ledgerId = c.req.query('ledger_id');
  if (!ledgerId) {
    return validationError(c, [{
      type: 'missing',
      loc: ['query', 'ledger_id'],
      msg: 'Field required',
      input: null,
    }]);
  }

  // #151：App 版本兼容门控（全量快照同样拦截旧版 App；无设备上下文，仅按 header）
  const versionBlocked = await syncClientVersionCheck(c, null);
  if (versionBlocked) return versionBlocked;

  try {
    // latest_cursor 必须同时覆盖「当前用户可访问账本的 max change_id」与
    // 「当前用户的 user-scope max」（上游 full.py）。
    const accessibleRows = await db
      .prepare('SELECT ledger_id AS id FROM ledger_members WHERE user_id = ?')
      .bind(userId)
      .all<{ id: string }>();
    const accessibleIds = accessibleRows.results.map((r) => r.id);
    let accessibleLedgerCursor = 0;
    if (accessibleIds.length > 0) {
      const ph = accessibleIds.map(() => '?').join(',');
      const maxRow = await db
        .prepare(`SELECT MAX(change_id) AS max_id FROM sync_changes WHERE ledger_id IN (${ph})`)
        .bind(...accessibleIds)
        .first<{ max_id: number | null }>();
      accessibleLedgerCursor = maxRow?.max_id ?? 0;
    }
    const userCursorRow = await db
      .prepare("SELECT MAX(change_id) AS max_id FROM sync_changes WHERE scope = 'user' AND user_id = ?")
      .bind(userId)
      .first<{ max_id: number | null }>();
    const userCursor = userCursorRow?.max_id ?? 0;
    const latestCursor = Math.max(accessibleLedgerCursor, userCursor);

    const membershipRows = await db
      .prepare('SELECT ledger_id, role FROM ledger_members WHERE user_id = ?')
      .bind(userId)
      .all<{ ledger_id: string; role: string | null }>();
    const membershipRoles = new Map(membershipRows.results.map((m) => [m.ledger_id, m.role]));
    const candidateRows = await db
      .prepare(
        `SELECT id, external_id, name, currency, month_start_day, user_id
         FROM ledgers WHERE external_id = ?`,
      )
      .bind(ledgerId)
      .all<{
        id: string; external_id: string; name: string | null;
        currency: string; month_start_day: number; user_id: string;
      }>();
    const ledger = candidateRows.results.find((row) => membershipRoles.has(row.id)) ?? null;

    if (!ledger) {
      return c.json({ ledger_id: ledgerId, snapshot: null, latest_cursor: latestCursor });
    }
    const ledgerRole = membershipRoles.get(ledger.id) ?? null;

    // Tombstone 检查:若最后一次 ledger_snapshot 是 delete,返回 None
    const tombstone = await db
      .prepare(`SELECT action FROM sync_changes WHERE ledger_id = ? AND entity_type = 'ledger_snapshot' AND action = 'delete' ORDER BY change_id DESC LIMIT 1`)
      .bind(ledger.id)
      .first<{ action: string }>();
    if (tombstone?.action === 'delete') {
      return c.json({ ledger_id: ledgerId, snapshot: null, latest_cursor: latestCursor });
    }

    // Ledger 没任何 change → 空账本,返回 None
    const ledgerChangeIdRow = await db
      .prepare('SELECT MAX(change_id) as max_id FROM sync_changes WHERE ledger_id = ?')
      .bind(ledger.id)
      .first<{ max_id: number | null }>();
    const ledgerChangeId = ledgerChangeIdRow?.max_id ?? 0;
    if (ledgerChangeId === 0) {
      return c.json({ ledger_id: ledgerId, snapshot: null, latest_cursor: latestCursor });
    }

    // 分类等 user-global 更新不会推进 ledger change_id。缓存必须同时跟踪
    // owner 的全局版本;change_id 在全表单调递增,取 max 可覆盖任一侧的变更。
    let ownerCursor = userCursor;
    if (ledger.user_id !== userId) {
      const ownerRow = await db
        .prepare("SELECT MAX(change_id) AS max_id FROM sync_changes WHERE scope = 'user' AND user_id = ?")
        .bind(ledger.user_id)
        .first<{ max_id: number | null }>();
      ownerCursor = ownerRow?.max_id ?? 0;
    }
    const cacheKey = Math.max(ledgerChangeId, ownerCursor);
    let snapshot = snapshotCacheGet(ledger.id, cacheKey) as Record<string, unknown> | null;
    if (!snapshot) {
      const ownerId = ledger.user_id;
      const [txs, accounts, categories, tags, budgets] = await Promise.all([
        db.prepare(
          `SELECT sync_id, tx_type, amount, happened_at, note,
                  category_sync_id, category_name, category_kind,
                  account_sync_id, account_name,
                  from_account_sync_id, from_account_name,
                  to_account_sync_id, to_account_name,
                  tags_csv, tag_sync_ids_json, attachments_json,
                  tx_index, created_by_user_id,
                  currency_code, native_amount,
                  exclude_from_stats, exclude_from_budget
           FROM read_tx_projection
           WHERE ledger_id = ?
           ORDER BY happened_at DESC, tx_index DESC`,
        ).bind(ledger.id).all<Record<string, unknown>>(),
        db.prepare(
          `SELECT sync_id, name, account_type, currency, initial_balance, note,
                  credit_limit, billing_day, payment_due_day, billing_day_rule,
                  bank_name, card_last_four, hidden, exclude_from_total
           FROM user_account_projection WHERE user_id = ?`,
        ).bind(ownerId).all<Record<string, unknown>>(),
        db.prepare(
          `SELECT sync_id, name, kind, level, sort_order, icon, icon_type,
                  custom_icon_path, icon_cloud_file_id, icon_cloud_sha256,
                  parent_name, parent_sync_id
           FROM user_category_projection WHERE user_id = ?
           ORDER BY sort_order ASC, name ASC`,
        ).bind(ownerId).all<Record<string, unknown>>(),
        db.prepare(
          `SELECT sync_id, name, color
           FROM user_tag_projection WHERE user_id = ?
           ORDER BY name ASC`,
        ).bind(ownerId).all<Record<string, unknown>>(),
        db.prepare(
          `SELECT sync_id, budget_type, category_sync_id, amount, period, start_day, enabled
           FROM read_budget_projection WHERE ledger_id = ?`,
        ).bind(ledger.id).all<Record<string, unknown>>(),
      ]);

      const items = txs.results.map((row) => {
        const item: Record<string, unknown> = {
          syncId: row.sync_id,
          type: row.tx_type,
          amount: row.amount,
          happenedAt: toPythonUtcIso(row.happened_at as string) ?? row.happened_at,
          excludeFromStats: Boolean(row.exclude_from_stats),
          excludeFromBudget: Boolean(row.exclude_from_budget),
        };
        if (row.note !== null && row.note !== undefined) item.note = row.note;
        if (row.category_sync_id) item.categoryId = row.category_sync_id;
        if (row.category_name) item.categoryName = row.category_name;
        if (row.category_kind) item.categoryKind = row.category_kind;
        if (row.account_sync_id) item.accountId = row.account_sync_id;
        if (row.account_name) item.accountName = row.account_name;
        if (row.from_account_sync_id) item.fromAccountId = row.from_account_sync_id;
        if (row.from_account_name) item.fromAccountName = row.from_account_name;
        if (row.to_account_sync_id) item.toAccountId = row.to_account_sync_id;
        if (row.to_account_name) item.toAccountName = row.to_account_name;
        if (row.tags_csv) item.tags = row.tags_csv;
        if (row.tag_sync_ids_json) {
          try {
            const ids = JSON.parse(row.tag_sync_ids_json as string);
            if (Array.isArray(ids) && ids.length > 0) item.tagIds = ids;
          } catch { /* ignore */ }
        }
        if (row.attachments_json) {
          try {
            const atts = JSON.parse(row.attachments_json as string);
            if (Array.isArray(atts) && atts.length > 0) item.attachments = atts;
          } catch { /* ignore */ }
        }
        if (row.tx_index) item.txIndex = row.tx_index;
        if (row.created_by_user_id) item.createdByUserId = row.created_by_user_id;
        if (row.currency_code) item.currencyCode = row.currency_code;
        if (row.native_amount !== null && row.native_amount !== undefined) {
          item.nativeAmount = row.native_amount;
        }
        return item;
      });

      const accountItems = accounts.results.map((row) => {
        const acc: Record<string, unknown> = { syncId: row.sync_id, name: (row.name as string) || '' };
        if (row.account_type) acc.type = row.account_type;
        if (row.currency) acc.currency = row.currency;
        if (row.initial_balance !== null && row.initial_balance !== undefined) acc.initialBalance = row.initial_balance;
        if (row.note) acc.note = row.note;
        if (row.credit_limit !== null && row.credit_limit !== undefined) acc.creditLimit = row.credit_limit;
        if (row.billing_day !== null && row.billing_day !== undefined) acc.billingDay = row.billing_day;
        if (row.payment_due_day !== null && row.payment_due_day !== undefined) acc.paymentDueDay = row.payment_due_day;
        if (row.billing_day_rule !== null && row.billing_day_rule !== undefined) acc.billingDayRule = row.billing_day_rule;
        if (row.bank_name) acc.bankName = row.bank_name;
        if (row.card_last_four) acc.cardLastFour = row.card_last_four;
        acc.hidden = Boolean(row.hidden);
        acc.excludeFromTotal = Boolean(row.exclude_from_total);
        return acc;
      });

      const categoryItems = categories.results.map((row) => {
        const cat: Record<string, unknown> = { syncId: row.sync_id, name: (row.name as string) || '' };
        if (row.kind) cat.kind = row.kind;
        if (row.level !== null && row.level !== undefined) cat.level = row.level;
        if (row.sort_order !== null && row.sort_order !== undefined) cat.sortOrder = row.sort_order;
        if (row.icon) cat.icon = row.icon;
        if (row.icon_type) cat.iconType = row.icon_type;
        if (row.custom_icon_path) cat.customIconPath = row.custom_icon_path;
        if (row.icon_cloud_file_id) cat.iconCloudFileId = row.icon_cloud_file_id;
        if (row.icon_cloud_sha256) cat.iconCloudSha256 = row.icon_cloud_sha256;
        if (row.parent_name) cat.parentName = row.parent_name;
        if (row.parent_sync_id) cat.parentSyncId = row.parent_sync_id;
        return cat;
      });

      const tagItems = tags.results.map((row) => {
        const tag: Record<string, unknown> = { syncId: row.sync_id, name: (row.name as string) || '' };
        if (row.color) tag.color = row.color;
        return tag;
      });

      const budgetItems = budgets.results.map((row) => {
        const b: Record<string, unknown> = { syncId: row.sync_id, ledgerSyncId: ledger.external_id };
        if (row.budget_type) b.type = row.budget_type;
        if (row.category_sync_id) b.categoryId = row.category_sync_id;
        if (row.amount !== null && row.amount !== undefined) b.amount = row.amount;
        if (row.period) b.period = row.period;
        if (row.start_day !== null && row.start_day !== undefined) b.startDay = row.start_day;
        b.enabled = Boolean(row.enabled);
        return b;
      });

      snapshot = {
        ledgerSyncId: ledger.external_id,
        ledgerName: ledger.name || ledger.external_id,
        currency: ledger.currency || 'CNY',
        monthStartDay: ledger.month_start_day || 1,
        count: items.length,
        items,
        accounts: accountItems,
        categories: categoryItems,
        tags: tagItems,
        budgets: budgetItems,
      };
      snapshotCachePut(ledger.id, cacheKey, snapshot);
    }

    // 非 Owner 成员不得窥探 Owner 真实期初余额；浅拷贝外层与 accounts，绝不污染缓存
    let snapshotOut = snapshot;
    if (ledgerRole !== 'owner') {
      const cachedAccounts = Array.isArray((snapshot as Record<string, unknown>).accounts)
        ? (snapshot as Record<string, unknown>).accounts as unknown[]
        : [];
      snapshotOut = {
        ...(snapshot as Record<string, unknown>),
        accounts: cachedAccounts.map((acc) =>
          acc && typeof acc === 'object' && !Array.isArray(acc)
            ? { ...(acc as Record<string, unknown>), initialBalance: 0.0 }
            : acc
        ),
      };
    }

    return c.json({
      ledger_id: ledgerId,
      latest_cursor: latestCursor,
      snapshot: {
        change_id: ledgerChangeId,
        ledger_id: ledgerId,
        entity_type: 'ledger_snapshot',
        entity_sync_id: ledger.external_id,
        action: 'upsert',
        payload: { content: JSON.stringify(snapshotOut), metadata: { source: 'lazy_rebuild' } },
        updated_at: toPydanticUtcIso(new Date().toISOString()),
        updated_by_device_id: null,
        scope: 'ledger',
      },
    });
  } catch (error) {
    serverLogger.error('src.routers.sync', '[SYNC] /sync/full error:', error);
    return httpError(c, 500, 'Internal server error');
  }
});
