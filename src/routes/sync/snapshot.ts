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
  const ledgerId = c.req.query('ledger_id');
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

  serverLogger.info('src.routers.sync', '[SYNC] /sync/pull since:', since, 'limit:', limit, 'ledger_id:', ledgerId, 'device_id:', deviceId, 'restoring:', restoring);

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

    // 获取用户可访问的所有账本 ID（自有 + 共享成员）— 与原版 list_accessible_ledgers 对齐
    const accessibleLedgerRows = await db.prepare(
      `SELECT l.id FROM ledgers l WHERE l.user_id = ?
       UNION
       SELECT lm.ledger_id FROM ledger_members lm WHERE lm.user_id = ?`
    ).bind(userId, userId).all<{ id: string }>();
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
      WHERE (
        (c.scope = 'user' AND c.user_id = ? AND c.change_id > ?)
        OR (c.scope = 'ledger' AND c.ledger_id IN (${accessibleLedgerIds.map(() => '?').join(',')}) AND c.change_id > ?)
      )
    `;

    const params: (string | number)[] = [userId, since, ...accessibleLedgerIds, since];
    
    if (ledgerId) {
      query += ' AND (l.external_id = ? OR c.scope = \'user\')';
      params.push(ledgerId);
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
        await db.prepare(`INSERT INTO sync_cursors (user_id, device_id, ledger_external_id, last_cursor, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, device_id, ledger_external_id) DO UPDATE SET last_cursor = ?, updated_at = ?`)
          .bind(userId, deviceId, ledgerExtId, lastCursor, now, lastCursor, now).run();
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
          updated_at: c.updated_at,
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
    // 查询用户可访问的所有账本（自有 + 共享成员）— 与原版 list_accessible_ledgers 对齐
    const ledgers = await db
      .prepare(`SELECT l.id, l.external_id, l.name, l.currency, l.created_at, 'owner' as role
                FROM ledgers l WHERE l.user_id = ?
                UNION
                SELECT l.id, l.external_id, l.name, l.currency, l.created_at, lm.role
                FROM ledgers l JOIN ledger_members lm ON l.id = lm.ledger_id
                WHERE lm.user_id = ?`)
      .bind(userId, userId)
      .all<{ id: string; external_id: string; name: string; currency: string; created_at: string; role: string }>();

    const result: Array<Record<string, unknown>> = [];

    for (const l of ledgers.results) {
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

      // 估算大小
      const txCount = await db
        .prepare('SELECT COUNT(*) as cnt FROM read_tx_projection WHERE ledger_id = ?')
        .bind(l.id)
        .first<{ cnt: number }>();

      result.push({
        ledger_id: l.external_id,
        path: l.external_id,
        updated_at: latestUpdated?.updated_at ?? new Date().toISOString(),
        size: 512 + (txCount?.cnt ?? 0) * 300,
        metadata: { source: 'lazy_rebuild' },
        role: l.role,
      });
    }

    return c.json(result);
  } catch (error) {
    serverLogger.error('src.routers.sync', '[SYNC] /sync/ledgers error:', error);
    return httpError(c, 500, 'Internal server error');
  }
});

// ---------------------------------------------------------------------------
// GET /sync/full - 全量同步：返回账本完整快照
// ---------------------------------------------------------------------------

snapshotRouter.get('/full', async (c) => {
  const denied = requireAnyScopes(c, ['app_write', 'web_read'], []);
  if (denied) return denied;
  const userId = c.get('userId');
  const db = c.env.DB;
  
  const ledgerId = c.req.query('ledger_id');
  if (!ledgerId) {
    // 对齐原版 ledger_id: str（必填 query）：缺失 → 422 验证 envelope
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
    // #7（对齐上游 full.py，1.11.0 已含）：latest_cursor 必须同时覆盖
    // 「当前用户可访问账本的 max change_id」与「当前用户的 user-scope max」。
    // 快照里含 user-global 账户/分类/标签，若游标只取单个账本，客户端拿到的
    // snapshot 可能比游标新，后续增量会重复重放甚至状态回退。
    const accessibleRows = await db
      .prepare(
        `SELECT l.id FROM ledgers l WHERE l.user_id = ?
         UNION
         SELECT lm.ledger_id FROM ledger_members lm WHERE lm.user_id = ?`,
      )
      .bind(userId, userId)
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
    const latestCursor = Math.max(accessibleLedgerCursor, userCursorRow?.max_id ?? 0);

    // 支持共享账本：先查 owner 的，再查通过 ledger_members 共享的
    let ledger = await db
      .prepare(`SELECT id, external_id, name, currency, month_start_day, user_id FROM ledgers WHERE user_id = ? AND external_id = ?`)
      .bind(userId, ledgerId)
      .first<{ id: string; external_id: string; name: string | null; currency: string; month_start_day: number; user_id: string }>();

    if (!ledger) {
      // 检查是否通过 ledger_members 共享
      const shared = await db
        .prepare(`SELECT l.id, l.external_id, l.name, l.currency, l.month_start_day, l.user_id
                  FROM ledgers l JOIN ledger_members lm ON l.id = lm.ledger_id
                  WHERE lm.user_id = ? AND l.external_id = ?`)
        .bind(userId, ledgerId)
        .first<{ id: string; external_id: string; name: string | null; currency: string; month_start_day: number; user_id: string }>();
      if (shared) ledger = shared;
    }

    if (!ledger) {
      return c.json({ ledger_id: ledgerId, snapshot: null, latest_cursor: latestCursor });
    }

    console.debug(`[SYNC] sync/full ledger found: id=${ledger.id}, external_id=${ledger.external_id}`);

    // 诊断：检查投影表中的 ledger_id 是否匹配
    const sampleTx = await db.prepare('SELECT ledger_id FROM read_tx_projection LIMIT 3').all<{ ledger_id: string }>();
    console.debug(`[SYNC] sync/full projection ledger_ids:`, JSON.stringify(sampleTx.results?.map(r => r.ledger_id)));
    console.debug(`[SYNC] sync/full looking for ledger.id:`, ledger.id);

    const tombstone = await db
      .prepare(`SELECT action FROM sync_changes WHERE ledger_id = ? AND entity_type = 'ledger_snapshot' AND action = 'delete' ORDER BY change_id DESC LIMIT 1`)
      .bind(ledger.id)
      .first<{ action: string }>();
    if (tombstone?.action === 'delete') {
      return c.json({ ledger_id: ledgerId, snapshot: null, latest_cursor: latestCursor });
    }

    // 检查账本是否有任何变更
    const ledgerChangeId = await db
      .prepare('SELECT MAX(change_id) as max_id FROM sync_changes WHERE ledger_id = ?')
      .bind(ledger.id)
      .first<{ max_id: number | null }>();

    // 检查投影表是否有数据——交易、预算、账户、分类、标签都要检查
    const hasProjectionsById = !!(await db.prepare('SELECT 1 FROM read_tx_projection WHERE ledger_id = ? LIMIT 1').bind(ledger.id).first()) ||
      !!(await db.prepare('SELECT 1 FROM read_budget_projection WHERE ledger_id = ? LIMIT 1').bind(ledger.id).first());
    const hasProjectionsByExtId = !!(await db.prepare('SELECT 1 FROM read_tx_projection WHERE ledger_id = ? LIMIT 1').bind(ledger.external_id).first()) ||
      !!(await db.prepare('SELECT 1 FROM read_budget_projection WHERE ledger_id = ? LIMIT 1').bind(ledger.external_id).first());
    const hasProjections = hasProjectionsById || hasProjectionsByExtId;
    // 用实际匹配的值查询
    const effectiveLedgerId = hasProjectionsById ? ledger.id : ledger.external_id;

    if (!ledgerChangeId?.max_id && !hasProjections) {
      return c.json({ ledger_id: ledgerId, snapshot: null, latest_cursor: latestCursor });
    }

    const [txs, accounts, categories, tags, budgets] = await Promise.all([
      db.prepare('SELECT * FROM read_tx_projection WHERE ledger_id = ?').bind(effectiveLedgerId).all(),
      db.prepare('SELECT * FROM user_account_projection WHERE user_id = ?').bind(userId).all(),
      db.prepare('SELECT * FROM user_category_projection WHERE user_id = ?').bind(userId).all(),
      db.prepare('SELECT * FROM user_tag_projection WHERE user_id = ?').bind(userId).all(),
      db.prepare('SELECT * FROM read_budget_projection WHERE ledger_id = ?').bind(effectiveLedgerId).all(),
    ]);
    console.log(`[SYNC] sync/full ledger=${ledger.id} ext=${ledger.external_id} effective=${effectiveLedgerId} txs=${txs.results.length} budgets=${budgets.results.length} userId=${userId}`);

    // 检查缓存（与原版 snapshot_cache 对齐）。分类/账户/标签等 user-global
    // 更新不推进 ledger change_id，缓存键跟踪 owner 全局版本（对齐上游 0758b41/full.py）
    const userChangeRow = await db
      .prepare("SELECT MAX(change_id) AS max_id FROM sync_changes WHERE scope = 'user' AND user_id = ?")
      .bind(ledger.user_id).first<{ max_id: number | null }>().catch(() => null);
    const cacheKey = Math.max(ledgerChangeId?.max_id ?? 0, userChangeRow?.max_id ?? 0);
    let snapshot = snapshotCacheGet(ledger.id, cacheKey) as Record<string, unknown> | null;
    if (!snapshot) {
      snapshot = {
        ledgerSyncId: ledger.external_id,
        ledgerName: ledger.name || ledger.external_id,
        currency: ledger.currency || 'CNY',
        monthStartDay: ledger.month_start_day || 1,
        count: txs.results.length,
        items: txs.results.map((r) => {
          const row = r as Record<string, unknown>;
          const item: Record<string, unknown> = {
            syncId: row.sync_id,
            type: row.tx_type,
            amount: row.amount,
            happenedAt: isoUtcOrOriginal(row.happened_at),
            // 对齐原版 07c4093：全量快照保留交易统计/预算标记，防止 apply 缺省重置
            excludeFromStats: Boolean(row.exclude_from_stats),
            excludeFromBudget: Boolean(row.exclude_from_budget),
          };
          if (row.note != null) item.note = row.note;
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
              const parsed = JSON.parse(row.tag_sync_ids_json as string);
              if (Array.isArray(parsed) && parsed.length > 0) item.tagIds = parsed;
            } catch { /* 忽略坏 JSON，与原版一致 */ }
          }
          if (row.attachments_json) {
            try {
              const parsed = JSON.parse(row.attachments_json as string);
              if (Array.isArray(parsed) && parsed.length > 0) item.attachments = parsed;
            } catch { /* 忽略坏 JSON，与原版一致 */ }
          }
          if (row.tx_index) item.txIndex = row.tx_index;
          if (row.created_by_user_id) item.createdByUserId = row.created_by_user_id;
          if (row.currency_code) item.currencyCode = row.currency_code;
          if (row.native_amount != null) item.nativeAmount = row.native_amount;
          return item;
        }),
        accounts: accounts.results.map(r => {
          const account = convertBooleans(r as Record<string, unknown>);
          const out: Record<string, unknown> = {
            ...account,
            syncId: account.sync_id,
            type: account.account_type,
            accountType: account.account_type,
            initialBalance: account.initial_balance,
            creditLimit: account.credit_limit,
            billingDay: account.billing_day,
            paymentDueDay: account.payment_due_day,
            bankName: account.bank_name,
            cardLastFour: account.card_last_four,
          };
          // #155：账单日归属偏好仅设置时下发（对齐 snapshot_builder 的 if not None）
          if (account.billing_day_rule) out.billingDayRule = account.billing_day_rule;
          return out;
        }),
        categories: categories.results.map((r) => {
          const row = convertBooleans(r as Record<string, unknown>);
          return {
            syncId: row.sync_id,
            name: row.name ?? '',
            kind: row.kind ?? null,
            level: row.level ?? null,
            sortOrder: row.sort_order ?? null,
            icon: row.icon ?? null,
            iconType: row.icon_type ?? null,
            customIconPath: row.custom_icon_path ?? null,
            iconCloudFileId: row.icon_cloud_file_id ?? null,
            iconCloudSha256: row.icon_cloud_sha256 ?? null,
            parentName: row.parent_name ?? null,
            parentSyncId: row.parent_sync_id ?? null,
          };
        }),
        tags: tags.results.map(r => convertBooleans(r as Record<string, unknown>)),
        budgets: budgets.results.map(r => convertBooleans(r as Record<string, unknown>)),
      };
      snapshotCachePut(ledger.id, cacheKey, snapshot);
    }

    return c.json({
      ledger_id: ledgerId,
      latest_cursor: latestCursor,
      snapshot: {
        change_id: ledgerChangeId?.max_id ?? 0,
        ledger_id: ledgerId,
        entity_type: 'ledger_snapshot',
        entity_sync_id: ledger.external_id,
        action: 'upsert',
        payload: { content: JSON.stringify(snapshot), metadata: { source: 'lazy_rebuild' } },
        updated_at: new Date().toISOString(),
        updated_by_device_id: null,
        scope: 'ledger',
      },
    });
  } catch (error) {
    serverLogger.error('src.routers.sync', '[SYNC] /sync/full error:', error);
    return httpError(c, 500, 'Internal server error');
  }
});
