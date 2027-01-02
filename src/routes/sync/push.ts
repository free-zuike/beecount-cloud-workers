/**
 * POST /sync/push：增量推送（LWW 冲突解决 + 逐项回执 + 批处理 + 投影应用）。
 */
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { serverLogger } from '../../lib/logger';
import { insertAuditLog } from '../../lib/audit';
import { healBrokenTxUpserts } from '../../lib/tx-heal';
import { recordSyncFailure, recordSyncRecovery } from '../../services/sync-health';
import { checkMobilePush } from '../../services/recurring-handoff';
import {
  CODE_VERSION, chunkArray, convertBooleans, isUserGlobalType, nullOr, nowUtc, safeJsonStringify,
  syncClientVersionCheck, toUtcDate,
  type Bindings, type LatestChangeRow, type SyncChangeOutWinner, type SyncDeviceVersionRow, type Variables,
} from './shared';
import {
  buildWinner, mergeLedgerProjectionRow, mergeUserProjectionRow, normalizeWinnerAccounts,
  type WinnerLedgerRef,
} from './winner';
import { preloadPushApplyContext } from './preload';
import { applyChangeToProjection, applyUserChangeToProjection } from './apply';
import { toPydanticUtcIso, toPythonUtcIso } from '../../lib/datetime';
import {
  CategoryIntegrityError,
  categoryRowFromMerged,
  loadCategoryState,
  mergeCategoryWithExisting,
  validateCategoryUpsertPayload,
} from './category-integrity';
import { ensureMaterialCategoryIcon } from '../../services/category_icon';
import { httpError, httpErrorPayload, validationError } from '../../lib/http-error';
import { requireAnyScopes } from '../../middleware/scope';
import { apiValidator } from '../../lib/api-validator';
import { pydanticDatetimeSchema } from '../../lib/pydantic-validation';
import { incMetric } from '../../lib/metrics';
import { getRequestId } from '../../lib/request-id';
import { acquireSyncWriterLock } from '../../lib/sync-writer-lock';

export const pushRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ===========================
// Schema 定义
// ===========================

export const SyncPushRequestSchema = z.object({
  // #150：请求逐项写入回执（对齐上游 SyncPushRequest.return_results）
  return_results: z.boolean().optional(),
  device_id: z.string(),
  changes: z.array(
    z.object({
      // #150：操作回执协议（对齐上游 SyncChangeIn）。老客户端不发这些字段。
      operation_id: z.string().min(1).max(64).optional().nullable(),
      restore_after_change_id: z.number().int().positive().optional().nullable(),
      changed_fields: z.array(z.string()).optional().nullable(),
      ledger_id: z.string().optional().nullable(),
      entity_type: z.string(),
      entity_sync_id: z.string(),
      action: z.enum(['upsert', 'delete']),
      payload: z.record(z.any()),
      updated_at: pydanticDatetimeSchema(),
      scope: z.string().optional().nullable(),
    })
  ),
});

/** #150：逐项写入回执（对齐上游 SyncPushItemResult）。 */
export type SyncPushItemResult = {
  status: 'accepted' | 'conflict' | 'rejected';
  change_id: number | null;
  reason: string | null;
  winner: SyncChangeOutWinner | null;
};

/** #150：winner — 实体当前最新变更（payload 从投影物化补全，对齐上游 SyncChangeOut）。 */
/** #150：预载的最新变更完整行（existingChangeMap 值类型）。 */
export type SyncPushResponse = {
  accepted: number;
  rejected: number;
  conflict_count: number;
  conflict_samples: Array<Record<string, unknown>>;
  server_cursor: number;
  server_timestamp: string;
  projection_errors?: Array<{ change_id: number; entity_type: string; entity_sync_id: string; error: string }>;
  results?: SyncPushItemResult[] | null;
};


// ---------------------------------------------------------------------------
// POST /sync/push - 增量推送：客户端推送变更到服务端
// ---------------------------------------------------------------------------

pushRouter.post('/push', apiValidator('json', SyncPushRequestSchema), async (c) => {
  // 上游 sync/push.py: require_scopes(SCOPE_APP_WRITE)
  const denied = requireAnyScopes(c, ['app_write'], []);
  if (denied) return denied;
  serverLogger.info('src.routers.sync', `[SYNC] ===== ${CODE_VERSION} START =====`);
  incMetric('beecount_sync_push_requests_total');
  const userId = c.get('userId');
  const db = c.env.DB;
  // 对齐上游 lock_sync_writer：串行化并发 push 的「读最新版本 → LWW 判定 → 写 sync_changes/投影」。
  // 不加锁时两设备并发推同一实体都会读到旧最新版本、双双 accepted，旧时间戳可能后写覆盖新值。
  const releaseSyncWriterLock = await acquireSyncWriterLock(
    (c.env as { BEECOUNT_DO?: DurableObjectNamespace }).BEECOUNT_DO,
  );
  try {
    try {
    serverLogger.info('src.routers.sync', '[SYNC] /sync/push started');
    serverLogger.info('src.routers.sync', '[SYNC] userId:', userId);
    const req = c.req.valid('json');
    const entityCounts: Record<string, number> = {};
    for (const ch of (req.changes || [])) {
      entityCounts[ch.entity_type] = (entityCounts[ch.entity_type] || 0) + 1;
    }
    serverLogger.info('src.routers.sync', '[SYNC] changes count:', req.changes?.length, 'by_type:', JSON.stringify(entityCounts));
    
    // 调试：打印第一条变更的字段名
    if (req.changes && req.changes.length > 0) {
      const first = req.changes[0];
      serverLogger.info('src.routers.sync', '[SYNC] first change keys:', Object.keys(first));
      serverLogger.info('src.routers.sync', '[SYNC] first change payload type:', typeof first.payload, 'is_null:', first.payload === null);
      serverLogger.info('src.routers.sync', '[SYNC] first change entity_sync_id:', first.entity_sync_id, 'type:', typeof first.entity_sync_id);
      serverLogger.info('src.routers.sync', '[SYNC] first change action:', first.action, 'type:', typeof first.action);
      serverLogger.info('src.routers.sync', '[SYNC] first change ledger_id:', first.ledger_id, 'type:', typeof first.ledger_id);
    }
    
    const serverNow = nowUtc();
    const serverTimestampPydantic = toPydanticUtcIso(serverNow) as string;
    const serverTimestampIso = toPythonUtcIso(serverNow) as string;

    // 处理 device_id - 如果未提供，尝试从 header 获取或使用默认值
    const deviceId = req.device_id || c.req.header('X-Device-ID') || 'unknown';
    serverLogger.info('src.routers.sync', '[SYNC] deviceId:', deviceId);

    // 验证设备有效性（设备必须属于当前用户且未被撤销）
    const device = await db
      .prepare(
        `SELECT id, app_version, platform FROM devices
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`
      )
      .bind(deviceId, userId)
      .first<SyncDeviceVersionRow>();

    serverLogger.info('src.routers.sync', '[SYNC] device check result:', device);

    if (!device) {
      incMetric('beecount_sync_push_failed_total');
    return httpError(c, 401, 'Invalid device');
    }

    // 更新设备最后活跃时间
    await db
      .prepare(
        `UPDATE devices SET last_seen_at = ?, last_ip = ?
         WHERE id = ?`
      )
      .bind(serverNow, c.req.header('CF-Connecting-IP') ?? null, deviceId)
      .run();

    // #151：App 版本兼容门控（低于 MIN_APP_VERSION 的 App → 426）
    const versionBlocked = await syncClientVersionCheck(c, device);
    if (versionBlocked) return versionBlocked;

    let accepted = 0;
    let rejected = 0;
    let conflictCount = 0;
    const conflictSamples: Array<Record<string, unknown>> = [];
    let maxCursor = 0;
    const touchedLedgers: Record<string, string> = {};
    let touchedUserGlobal = false;
    const pendingSharedResourceEvents: Array<Record<string, unknown>> = [];
    const projectionErrors: Array<{ change_id: number; entity_type: string; entity_sync_id: string; error: string }> = [];

    const changes = req.changes;
    
    // 空变更快速返回
    if (changes.length === 0) {
      const maxRow = await db
        .prepare(`SELECT MAX(change_id) as max_id FROM sync_changes WHERE user_id = ?`)
        .bind(userId)
        .first<{ max_id: number | null }>();
      maxCursor = maxRow?.max_id ?? 0;
      
      return c.json({
        results: req.return_results === true ? [] : null,
        accepted: 0,
        rejected: 0,
        conflict_count: 0,
        conflict_samples: [],
        server_cursor: maxCursor,
        server_timestamp: serverTimestampPydantic,
      });
    }


    // ====================== 优化1：批量预加载账本 ======================
    // user-global 类型(account/category/tag/exchange_rate_override)即使误带
    // ledger_id 也不应触发账本自动创建(对齐原版 push.py 路径分流)
    const USER_GLOBAL_TYPES_FOR_FILTER = ['category', 'account', 'tag', 'exchange_rate_override'];
    const ledgerExternalIds = [...new Set(changes.filter(c => c.ledger_id && !USER_GLOBAL_TYPES_FOR_FILTER.includes(c.entity_type)).map(c => c.ledger_id as string))];
    serverLogger.info('src.routers.sync', '[SYNC] ledgerExternalIds:', ledgerExternalIds);
    const ledgerMap: Record<string, { id: string; user_id: string; external_id: string }> = {};
    
    if (ledgerExternalIds.length > 0) {
      const ledgerPlaceholders = ledgerExternalIds.map(() => '?').join(',');
      serverLogger.info('src.routers.sync', '[SYNC] Querying ledgers with placeholders:', ledgerPlaceholders);
      const existingLedgers = await db
        .prepare(
          `SELECT l.id, l.user_id, l.external_id FROM ledgers l
           JOIN ledger_members lm ON l.id = lm.ledger_id
           WHERE lm.user_id = ? AND l.external_id IN (${ledgerPlaceholders})`
        )
        .bind(userId, ...ledgerExternalIds)
        .all<{ id: string; user_id: string; external_id: string }>();
      
      serverLogger.info('src.routers.sync', '[SYNC] existingLedgers found:', existingLedgers.results.length);
      for (const ledger of existingLedgers.results) {
        ledgerMap[ledger.external_id] = ledger;
      }
      
      // 创建不存在的账本（批量）
      for (const externalId of ledgerExternalIds) {
        if (!ledgerMap[externalId]) {
          const existing = await db.prepare('SELECT id, user_id FROM ledgers WHERE user_id = ? AND external_id = ?').bind(userId, externalId).first<{ id: string; user_id: string }>();
          if (existing) {
            ledgerMap[externalId] = { id: existing.id, user_id: existing.user_id, external_id: externalId };
            continue;
          }
          // 从 sync changes 中查找账本名称（如果本次 push 包含 ledger upsert）
          let ledgerName: string | null = null;
          const ledgerChange = changes.find(c => c.ledger_id === externalId && (c.entity_type === 'ledger' || c.entity_type === 'ledger_snapshot') && c.action === 'upsert');
          if (ledgerChange?.payload) {
            const p = ledgerChange.payload as Record<string, unknown>;
            ledgerName = (p.ledgerName ?? p.ledger_name ?? p.name ?? null) as string | null;
          }
          // 对齐原版 Python：name 可为 NULL，后续 ledger upsert 会更新
          serverLogger.info('src.routers.sync', '[SYNC] Creating new ledger:', externalId, 'name:', ledgerName);
          const newLedgerId = randomUUID();
          await db
            .prepare(
              `INSERT INTO ledgers (id, user_id, external_id, name, currency, created_at)
               VALUES (?, ?, ?, ?, 'CNY', ?)`
            )
            .bind(newLedgerId, userId, externalId, ledgerName, serverNow)
            .run();
          // 与原版对齐：自动创建 owner 成员记录
          await db
            .prepare(
              `INSERT INTO ledger_members (ledger_id, user_id, role, joined_at)
               VALUES (?, ?, 'owner', ?)`
            )
            .bind(newLedgerId, userId, serverNow)
            .run();
          ledgerMap[externalId] = { id: newLedgerId, user_id: userId, external_id: externalId };
        }
      }
    }
    serverLogger.info('src.routers.sync', '[SYNC] ledgerMap keys:', Object.keys(ledgerMap));

    // #148（上游 check_mobile_push）：含云端周期规则/交接的账本，旧客户端（无
    // X-BeeCount-Recurring: cloud-v1）推财务数据 → 426；带 localRecurringOrigin
    // 的交易与云端已同步/已删除发生冲突 → 409。整批不确认，避免旧客户端误判。
    try {
      await checkMobilePush(
        db,
        [...new Set(Object.values(ledgerMap).map(l => l.id))],
        changes,
        c.req.header('X-BeeCount-Recurring'),
      );
    } catch (gateErr) {
      const gateStatus = (gateErr as { status?: number }).status;
      if (gateStatus) {
        // 对齐原版：check_mobile_push 的 HTTPException(426/409/422, message) 走统一 envelope
        // （426 已加入状态映射 → APP_UPGRADE_REQUIRED，与原版 #151 后的行为一致）
        return httpError(c, gateStatus as 409, (gateErr as Error).message);
      }
      // 未迁移的旧库/测试夹具缺 mcp_state_records 等表：降级为不拦截
      // （与 retirement 预载同策略，不影响其余推送逻辑）
      const gateMessage = (gateErr as Error).message ?? '';
      if (/no such table|no such column/i.test(gateMessage)) {
        serverLogger.info('src.routers.sync', '[SYNC] mobile push gate skipped (table missing?):', gateMessage);
      } else {
        throw gateErr;
      }
    }

    // ====================== 预载「已跨账本移动」的源交易（对齐上游 1.10.x push.py） ======================
    // 被移动走的交易在原账本留下 retirement 标记：任何迟到的 upsert 都不能让它复活。
    // 未迁移到 v6 的库（含测试夹具）缺这张表：降级为不拦截，不影响其余推送逻辑。
    const retiredTxKeys = new Set<string>();
    try {
      const txSyncIds = [...new Set(
        changes.filter(c => c.entity_type === 'transaction' && c.entity_sync_id).map(c => c.entity_sync_id as string)
      )];
      const internalLedgerIds = [...new Set(Object.values(ledgerMap).map(l => l.id))];
      if (txSyncIds.length > 0 && internalLedgerIds.length > 0) {
        const ledgerPlaceholders = internalLedgerIds.map(() => '?').join(',');
        for (let i = 0; i < txSyncIds.length; i += 500) {
          const idChunk = txSyncIds.slice(i, i + 500);
          const idPlaceholders = idChunk.map(() => '?').join(',');
          const rows = await db
            .prepare(
              `SELECT ledger_id, sync_id FROM transaction_move_retirements
               WHERE ledger_id IN (${ledgerPlaceholders}) AND sync_id IN (${idPlaceholders})`
            )
            .bind(...internalLedgerIds, ...idChunk)
            .all<{ ledger_id: string; sync_id: string }>();
          for (const row of rows.results ?? []) retiredTxKeys.add(`${row.ledger_id}:${row.sync_id}`);
        }
      }
    } catch (error) {
      serverLogger.info('src.routers.sync', '[SYNC] retirement preload skipped (table missing?):', (error as Error).message);
    }

    // ====================== 优化2：批量获取现有变更（分更小的批次） ======================
    // #150：预载含 action/payload_json/scope/user_id（逐项回执的 winner 需要完整行）
    const existingChangeMap = new Map<string, LatestChangeRow>();

    if (changes.length > 0) {
      // 准备有效的变更查询参数
      const validChangeEntries = changes
        .map(c => ({
          ledgerId: c.ledger_id ? ledgerMap[c.ledger_id]?.id : undefined,
          entity_type: c.entity_type,
          entity_sync_id: c.entity_sync_id,
        }))
        .filter(c => c.ledgerId !== undefined && c.entity_sync_id) as Array<{
          ledgerId: string;
          entity_type: string;
          entity_sync_id: string;
        }>;

      // 分成更小的批次（每批 30 个，每批 90 个变量，远低于 SQLite 限制）
      const batches = chunkArray(validChangeEntries, 30);
      serverLogger.info('src.routers.sync', '[SYNC] Split valid entries into', batches.length, 'batches');

      for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
        const batch = batches[batchIdx];
        if (batch.length === 0) continue;

        let query = `SELECT ledger_id, entity_type, entity_sync_id, change_id, updated_at, updated_by_device_id, action, payload_json, scope, user_id FROM sync_changes WHERE (`;
        const params: (string | number)[] = [];

        for (let i = 0; i < batch.length; i++) {
          if (i > 0) query += ' OR ';
          const entry = batch[i];
          query += `(ledger_id = ? AND entity_type = ? AND entity_sync_id = ?)`;
          params.push(entry.ledgerId, entry.entity_type, entry.entity_sync_id);
        }
        // ORDER BY 保证 map 覆盖后留下的是最新 change_id（winner 语义依赖）
        query += ') ORDER BY change_id ASC';

        serverLogger.info('src.routers.sync', '[SYNC] Querying batch', batchIdx + 1, '/', batches.length, 'with', params.length, 'params');
        const existingChanges = await db
          .prepare(query)
          .bind(...params)
          .all<LatestChangeRow>();

        serverLogger.info('src.routers.sync', '[SYNC] Batch', batchIdx + 1, 'found', existingChanges.results.length, 'changes');
        for (const change of existingChanges.results) {
          const key = `${change.ledger_id}:${change.entity_type}:${change.entity_sync_id}`;
          existingChangeMap.set(key, change);
        }
      }
    }
    serverLogger.info('src.routers.sync', '[SYNC] existingChangeMap size:', existingChangeMap.size);

    // 补充查询 user-global 变更（category/account/tag 不依附 ledger）
    const USER_GLOBAL_LEDGER_SENTINEL = '__user_global__';
const USER_GLOBAL_TYPES = ['category', 'account', 'tag', 'exchange_rate_override'];
    const userGlobalEntries = changes
      .filter(c => USER_GLOBAL_TYPES.includes(c.entity_type))
      .map(c => ({ entity_type: c.entity_type, entity_sync_id: c.entity_sync_id }));

    for (let i = 0; i < userGlobalEntries.length; i += 30) {
      const batch = userGlobalEntries.slice(i, i + 30);
      if (batch.length === 0) continue;
      let q = `SELECT entity_type, entity_sync_id, change_id, updated_at, updated_by_device_id, action, payload_json, scope, user_id FROM sync_changes WHERE scope = 'user' AND user_id = ? AND (`;
      const p: (string | number)[] = [userId];
      for (let j = 0; j < batch.length; j++) {
        if (j > 0) q += ' OR ';
        q += `(entity_type = ? AND entity_sync_id = ?)`;
        p.push(batch[j].entity_type, batch[j].entity_sync_id);
      }
      q += ') ORDER BY change_id ASC';
      const rows = await db.prepare(q).bind(...p).all<LatestChangeRow>();
      for (const r of rows.results) {
        const key = `user:${userId}:${r.entity_type}:${r.entity_sync_id}`;
        existingChangeMap.set(key, r);
      }
    }
    serverLogger.info('src.routers.sync', '[SYNC] existingChangeMap size after user-global:', existingChangeMap.size);

    // ====================== 优化3：批量写入变更（分小批次避免 CPU 超时） ======================
    const conflictList: typeof conflictSamples = [];
    // 每批处理 25 个变更：批越大，预载/批写入的固定开销越少（100 条积压 ≈ 4 批）。
    // D1 单请求 50 次查询的预算下，100 笔交易/分类的一次 push 可控制在 ~30 次调用。
    const BATCH_INSERT_SIZE = 25;

    // #150：逐项写入回执（对齐上游 push.py results）。每条 change 一个回执，
    // 初始 rejected，被接受/冲突时升级 —— 与上游 receipt 语义一致。
    const returnResults = req.return_results === true;
    const itemReceipts: SyncPushItemResult[] = changes.map(() => ({
      status: 'rejected',
      change_id: null,
      reason: null,
      winner: null,
    }));
    // winner 依赖投影应用后的物化状态 → accepted+changed_fields 延迟到批次
    // 投影应用后构建（重放/冲突 winner 在扫描时即时构建，读旧物化状态）
    const pendingAcceptedWinners: Array<{ idx: number; row: LatestChangeRow; ledger: WinnerLedgerRef }> = [];
    // operation_id → 持久回执 INSERT（需拿到 change_id 后执行）
    const receiptStmts: any[] = [];

    // 批量预加载 member role（避免每条变更都查一次 ledger_members）
    const memberRoleMap = new Map<string, string>();
    const uniqueLedgerIds = [...new Set(changes.filter(c => c.ledger_id).map(c => ledgerMap[c.ledger_id as string]?.id).filter(Boolean))];
    if (uniqueLedgerIds.length > 0) {
      const placeholders = uniqueLedgerIds.map(() => '?').join(',');
      const memberRows = await db.prepare(
        `SELECT ledger_id, role FROM ledger_members WHERE user_id = ? AND ledger_id IN (${placeholders})`
      ).bind(userId, ...uniqueLedgerIds).all<{ ledger_id: string; role: string }>();
      for (const r of memberRows.results) {
        memberRoleMap.set(r.ledger_id, r.role);
      }
    }

    // #171：分类校验/合并需要看到当前投影 + 本批已接受的分类变更；一次性预载内存状态。
    const categoryState = changes.some(c => c.entity_type === 'category')
      ? await loadCategoryState(db, userId)
      : null;

    const processedChanges: Array<{
      change: typeof changes[0];
      ledgerRow: typeof ledgerMap[string] | null;
      newChangeId: number;
      storedPayloadJson: string;
    }> = [];

    // 冲突审计日志收集器：批量执行替代逐条 INSERT，避免超 api_limit
    const conflictAuditStmts: any[] = [];

    for (let startIdx = 0; startIdx < changes.length; startIdx += BATCH_INSERT_SIZE) {
      const batchChanges = changes.slice(startIdx, startIdx + BATCH_INSERT_SIZE);
      serverLogger.info('src.routers.sync', '[SYNC] Processing insertion batch', Math.floor(startIdx / BATCH_INSERT_SIZE) + 1, 'with', batchChanges.length, 'changes');
      
      // 打印前3条变更的详情（调试用）
      if (startIdx === 0) {
        for (const ch of batchChanges.slice(0, 3)) {
          serverLogger.info('src.routers.sync', '[SYNC] sample change:', JSON.stringify({
            entity_type: ch.entity_type,
            ledger_id: ch.ledger_id,
            entity_sync_id: ch.entity_sync_id,
            action: ch.action,
            updated_at: ch.updated_at,
          }));
        }
      }
      
      const insertPromises: Array<{
        stmt: any;
        change: typeof changes[0];
        ledgerRow: typeof ledgerMap[string] | null;
        lwwKey: string;
        lwwTs: string;
        lwwDevice: string;
        changeIdx: number;
        scopeValue: string;
        changeUserIdVal: string;
        storedPayloadJson: string;
        winnerLedgerRef: WinnerLedgerRef;
      }> = [];

      // #150：单批扫描分两阶段 —— 阶段1 处理普通变更（批量插入 + 投影应用），
      // 阶段2 处理 changed_fields patch 变更（此时 map/投影已包含同批普通变更，
      // 对齐上游逐条 flush 语义：patch 基线必须包含同批先前变更的效果）。
      const processScanBatch = async (patchPhase: boolean): Promise<void> => {
      // createdByUserId 注入预载：一批 transaction 只查一次（替代逐条 SELECT）
      const txCreatedBy = new Map<string, string | null>();
      {
        const byLedger = new Map<string, string[]>();
        for (const c of batchChanges) {
          if (c.entity_type !== 'transaction') continue;
          const row = ledgerMap[c.ledger_id as string];
          if (!row?.id) continue;
          const list = byLedger.get(row.id) ?? [];
          list.push(c.entity_sync_id);
          byLedger.set(row.id, list);
        }
        for (const [lid, ids] of byLedger) {
          const unique = [...new Set(ids)];
          for (let i = 0; i < unique.length; i += 80) {
            const chunk = unique.slice(i, i + 80);
            const ph = chunk.map(() => '?').join(',');
            const rows = await db.prepare(
              `SELECT sync_id, created_by_user_id FROM read_tx_projection WHERE ledger_id = ? AND sync_id IN (${ph})`
            ).bind(lid, ...chunk).all<{ sync_id: string; created_by_user_id: string | null }>();
            for (const r of rows.results) txCreatedBy.set(`${lid}:${r.sync_id}`, r.created_by_user_id);
          }
        }
      }
      for (let bi = 0; bi < batchChanges.length; bi++) {
        const change = batchChanges[bi];
        const changeIdx = startIdx + bi;
        // 对齐原版：附件不写 sync_changes（App 不识别 attachment 实体类型，
        // 附件信息通过交易 payload 的 attachments 字段同步）
        if (change.entity_type === 'attachment') {
          continue;
        }
        const hasPatchFields = !!(change.changed_fields && change.changed_fields.length > 0);
        if (hasPatchFields !== patchPhase) {
          continue;
        }
        // user-global 实体：category/account/tag/exchange_rate_override 按类型
        // 无条件走 user-scope（对齐原版 push.py:49，老客户端误填 ledger_id 也忽略）
        const USER_GLOBAL_LEDGER_SENTINEL = '__user_global__';
const USER_GLOBAL_TYPES = ['category', 'account', 'tag', 'exchange_rate_override'];
        const isUserGlobal = USER_GLOBAL_TYPES.includes(change.entity_type);

        const changeUpdatedAt = toUtcDate(change.updated_at);
        const maxAllowed = new Date(new Date(serverNow).getTime() + 5000);
        const clampedUpdatedAt = changeUpdatedAt > maxAllowed ? maxAllowed : changeUpdatedAt;

        let key: string;
        let scope = 'ledger';
        let ledgerRowId: string | null = null;

        if (isUserGlobal) {
          // user-global LWW key: (user_id, scope='user', entity_type, entity_sync_id)
          key = `user:${userId}:${change.entity_type}:${change.entity_sync_id}`;
          scope = 'user';
        } else {
          // #150：ledger-scoped 必须带 ledger_id（对齐上游 missing_ledger）
          if (!change.ledger_id) {
            rejected++;
            itemReceipts[changeIdx].reason = 'missing_ledger';
            continue;
          }
          const ledgerRow = ledgerMap[change.ledger_id as string];
          if (!ledgerRow) {
            serverLogger.info('src.routers.sync', '[SYNC] SKIPPED - ledger not found for', change.entity_type, 'ledger_id:', change.ledger_id);
            continue;
          }
          // Editor 只能推 transaction/budget；ledger/ledger_snapshot 只有 owner 能推（与原版对齐）
          const callerRole = memberRoleMap.get(ledgerRow.id) ?? (ledgerRow.user_id === userId ? 'owner' : null);
          if (callerRole !== 'owner' && (change.entity_type === 'ledger' || change.entity_type === 'ledger_snapshot')) {
            rejected++;
            itemReceipts[changeIdx].reason = 'ledger_owner_required';
            continue;
          }
          ledgerRowId = ledgerRow.id;
          key = `${ledgerRow.id}:${change.entity_type}:${change.entity_sync_id}`;
        }

        const latestChange = existingChangeMap.get(key);
        const winnerLedgerRef: WinnerLedgerRef = isUserGlobal
          ? null
          : { id: ledgerRowId as string, external_id: ledgerMap[change.ledger_id as string]?.external_id ?? (change.ledger_id as string) };

        // #150：操作回执重放（对齐上游 previous 分支）——先于 retirement/LWW 判定
        let previousReceipt: { change_id: number; ledger_id: string | null; entity_type: string; entity_sync_id: string; action: string } | null = null;
        if (change.operation_id) {
          previousReceipt = await db
            .prepare(
              `SELECT change_id, ledger_id, entity_type, entity_sync_id, action
               FROM sync_operation_receipts WHERE device_id = ? AND operation_id = ?`
            )
            .bind(deviceId, change.operation_id)
            .first<{ change_id: number; ledger_id: string | null; entity_type: string; entity_sync_id: string; action: string }>();
          if (previousReceipt) {
            const identityMatches =
              previousReceipt.entity_type === change.entity_type
              && previousReceipt.entity_sync_id === change.entity_sync_id
              && previousReceipt.action === change.action
              && (previousReceipt.ledger_id ?? null) === (isUserGlobal ? null : ledgerRowId);
            if (!identityMatches) {
              // 重放不能换个身份复用同一 operation_id
              rejected++;
              itemReceipts[changeIdx].reason = 'operation_identity_mismatch';
              continue;
            }
            accepted++;
            itemReceipts[changeIdx].status = 'accepted';
            itemReceipts[changeIdx].change_id = previousReceipt.change_id;
            if (returnResults && latestChange
                && (previousReceipt.change_id !== latestChange.change_id || (change.changed_fields && change.changed_fields.length > 0))) {
              itemReceipts[changeIdx].winner = await buildWinner(db, latestChange, winnerLedgerRef);
            }
            continue;
          }
        }

        // #150：已被跨账本移动走（retirement）的源交易，迟到的 upsert 永久拒绝，
        // 否则旧设备会把已移动的交易在原账本「复活」。（对齐上游 transaction_moved）
        if (!isUserGlobal && change.entity_type === 'transaction' && ledgerRowId
            && retiredTxKeys.has(`${ledgerRowId}:${change.entity_sync_id}`)) {
          rejected++;
          conflictCount++;
          if (conflictSamples.length < 20) {
            conflictSamples.push({
              reason: 'transaction_moved',
              ledgerId: change.ledger_id,
              entityType: 'transaction',
              entitySyncId: change.entity_sync_id,
            });
          }
          itemReceipts[changeIdx].status = 'conflict';
          itemReceipts[changeIdx].reason = 'transaction_moved';
          if (latestChange && latestChange.action === 'delete') {
            itemReceipts[changeIdx].change_id = latestChange.change_id;
            if (returnResults) {
              itemReceipts[changeIdx].winner = await buildWinner(db, latestChange, winnerLedgerRef);
            }
          }
          continue;
        }

        const incomingTuple = { ts: clampedUpdatedAt.getTime(), deviceId };
        let existingTuple: { ts: number; deviceId: string; changeId: number } | null = null;

        if (latestChange) {
          existingTuple = {
            ts: new Date(latestChange.updated_at).getTime(),
            deviceId: latestChange.updated_by_device_id ?? '',
            changeId: latestChange.change_id,
          };
        }

        // #150：显式恢复必须指认用户真正看到的墓碑（对齐上游 restore_version_mismatch）
        if (change.restore_after_change_id != null
            && (!latestChange || latestChange.action !== 'delete'
                || latestChange.change_id !== change.restore_after_change_id || change.action !== 'upsert')) {
          rejected++;
          itemReceipts[changeIdx].reason = 'restore_version_mismatch';
          if (latestChange) {
            itemReceipts[changeIdx].change_id = latestChange.change_id;
            if (returnResults) {
              itemReceipts[changeIdx].winner = await buildWinner(db, latestChange, winnerLedgerRef);
            }
          }
          continue;
        }

        // #150：删除态保护 —— 对已删除实体的迟到 upsert 一律冲突（对齐上游
        // entity_deleted / restore_deleted_transaction），即使是更新的时间戳也不能复活。
        let conflictReason: string | null = null;
        if (latestChange && latestChange.action === 'delete' && change.action === 'upsert'
            && ['transaction', 'category', 'tag', 'account', 'budget'].includes(change.entity_type)) {
          if (change.entity_type === 'transaction' && (change.payload as Record<string, unknown> | null)?.restoredSnapshot === true) {
            conflictReason = 'restore_deleted_transaction';
          } else if (change.restore_after_change_id == null) {
            conflictReason = 'entity_deleted';
          }
        }
        // LWW：已有变更更新（或同秒且服务端设备字典序更大）→ 冲突拒绝
        if (!conflictReason && existingTuple
            && (existingTuple.ts > incomingTuple.ts
                || (existingTuple.ts === incomingTuple.ts && (existingTuple.deviceId ?? '') > (deviceId ?? '')))) {
          conflictReason = 'lww_rejected_older_change';
        }

        if (conflictReason) {
          rejected++;
          conflictCount++;
          serverLogger.info('src.routers.sync', '[SYNC] REJECTED - conflict:', change.entity_type, change.entity_sync_id, 'reason:', conflictReason, 'server_ts:', existingTuple?.ts, 'incoming_ts:', incomingTuple.ts);
          const conflictSample = {
            reason: conflictReason,
            ledgerId: change.ledger_id,
            entityType: change.entity_type,
            entitySyncId: change.entity_sync_id,
            existingChangeId: existingTuple?.changeId ?? latestChange?.change_id ?? null,
          };
          if (conflictList.length < 20) {
            conflictList.push(conflictSample);
          }
          // 原版对齐：冲突写审计日志（收集到 batch 数组，避免逐条 INSERT 超 api_limit）
          const auditDetails = {
            ...conflictSample,
            incomingUpdatedAt: clampedUpdatedAt.toISOString(),
            existingUpdatedAt: existingTuple ? new Date(existingTuple.ts).toISOString() : null,
            incomingDeviceId: deviceId,
            existingDeviceId: existingTuple?.deviceId ?? null,
          };
          conflictAuditStmts.push(
            db.prepare(
              `INSERT INTO audit_logs (user_id, ledger_id, action, metadata_json)
               VALUES (?, ?, 'sync_conflict', ?)`
            ).bind(
              userId, isUserGlobal ? null : (ledgerRowId ?? null),
              safeJsonStringify(auditDetails),
            ),
          );
          itemReceipts[changeIdx].status = 'conflict';
          itemReceipts[changeIdx].reason = conflictReason;
          if (latestChange) {
            itemReceipts[changeIdx].change_id = latestChange.change_id;
            if (returnResults) {
              itemReceipts[changeIdx].winner = await buildWinner(db, latestChange, winnerLedgerRef);
            }
          }
          continue;
        }

        // 时间戳相同且同设备 → 幂等重放（仅老协议变更；新协议带 operation_id /
        // changed_fields / restore_after_change_id 的变更必须走完整落库路径）
        const isIdempotentReplayCandidate = !change.operation_id && !change.changed_fields && change.restore_after_change_id == null;
        if (isIdempotentReplayCandidate && existingTuple
            && existingTuple.ts === incomingTuple.ts && (existingTuple.deviceId ?? '') === (deviceId ?? '')) {
          // 幂等重放 → 接受
          accepted++;
          itemReceipts[changeIdx].status = 'accepted';
          itemReceipts[changeIdx].change_id = existingTuple.changeId;
          continue;
        }

        // #150：changed_fields → 先从投影合并出「完整事件」再落库（对齐上游
        // push.py:413）。新客户端同时发全量行，服务端把 patch 按 changed_fields
        // 叠加到物化基线上，存量增量读者收到与全量读取一致的状态。
        let payloadForStorage = change.payload;
        if (change.changed_fields && change.changed_fields.length > 0 && latestChange
            && latestChange.action !== 'delete' && change.action !== 'delete'
            && (change.entity_type === 'transaction' || change.entity_type === 'ledger')
            && !isUserGlobal && ledgerRowId) {
          const payloadObj = (typeof change.payload === 'object' && change.payload !== null ? change.payload : {}) as Record<string, unknown>;
          const patch: Record<string, unknown> = {};
          for (const k of change.changed_fields) {
            if (k in payloadObj) patch[k] = payloadObj[k];
          }
          if (change.entity_type === 'transaction') {
            payloadForStorage = (await mergeLedgerProjectionRow(db, 'transaction', ledgerRowId, change.entity_sync_id, patch)) ?? patch;
          } else {
            const latestWinner = await buildWinner(db, latestChange, winnerLedgerRef);
            payloadForStorage = { ...latestWinner.payload, ...patch };
          }
        }

        // 注入 createdByUserId / updatedByUserId（与原版 §7 对齐）
        if (change.entity_type === 'transaction' && typeof payloadForStorage === 'object' && payloadForStorage !== null) {
          const p = { ...payloadForStorage } as Record<string, unknown>;
          if (!p.updatedByUserId) p.updatedByUserId = userId;
          if (!p.createdByUserId) {
            p.createdByUserId = txCreatedBy.get(`${ledgerRowId}:${change.entity_sync_id}`) || userId;
          }
          payloadForStorage = p;
        }

        // #171/#175：分类 upsert 校验 + 规范化回写 + Material 默认图标兜底；
        // 位置必须在幂等回放 / 删除冲突 / LWW / legacy replay 全部判定之后、
        // 写 SyncChange 之前，保持冲突与幂等回执契约。
        if (change.entity_type === 'category') {
          const state = categoryState ?? new Map();
          if (change.action === 'upsert') {
            const rawPayload = (typeof payloadForStorage === 'object' && payloadForStorage !== null
              ? { ...(payloadForStorage as Record<string, unknown>) }
              : {}) as Record<string, unknown>;
            const existingCategoryRow = state.get(change.entity_sync_id) ?? null;
            const mergedCategory = mergeCategoryWithExisting(
              rawPayload, existingCategoryRow, state, change.entity_sync_id,
            );
            try {
              const validatedCategory = validateCategoryUpsertPayload(
                state, userId, change.entity_sync_id, mergedCategory,
              );
              const normalizedCategory = ensureMaterialCategoryIcon(validatedCategory);
              const updatedPayload: Record<string, unknown> = { ...rawPayload };
              if ('name' in updatedPayload) updatedPayload.name = validatedCategory.name;
              if ('kind' in updatedPayload) updatedPayload.kind = validatedCategory.kind;
              if ('parentSyncId' in updatedPayload || 'parentName' in updatedPayload) {
                if (validatedCategory.parentSyncId !== null && validatedCategory.parentSyncId !== undefined) {
                  updatedPayload.parentSyncId = validatedCategory.parentSyncId;
                }
                if (validatedCategory.parentName !== null && validatedCategory.parentName !== undefined) {
                  updatedPayload.parentName = validatedCategory.parentName;
                }
              }
              if (normalizedCategory !== validatedCategory) {
                updatedPayload.icon = normalizedCategory.icon;
              }
              change.payload = updatedPayload;
              payloadForStorage = updatedPayload;
              state.set(
                change.entity_sync_id,
                categoryRowFromMerged(validatedCategory, change.entity_sync_id, userId),
              );
            } catch (err) {
              if (err instanceof CategoryIntegrityError) {
                serverLogger.warn(
                  'src.routers.sync',
                  '[SYNC] REJECTED - invalid category:', change.entity_sync_id, err.reason,
                );
                rejected++;
                itemReceipts[changeIdx].reason = err.reason;
                continue;
              }
              throw err;
            }
          } else if (change.action === 'delete') {
            state.delete(change.entity_sync_id);
          }
        }

        const storedPayloadJson = safeJsonStringify(payloadForStorage ?? {});

        // 添加到批量插入 — ledger-scoped 使用 ledger owner 的 user_id（与原版对齐）
        const changeUserId = isUserGlobal ? userId : (ledgerMap[change.ledger_id as string]?.user_id ?? userId);
        const bindParams = [
            changeUserId,
            isUserGlobal ? null : (ledgerRowId ?? null),
            change.entity_type ?? '',
            change.entity_sync_id ?? '',
            change.action ?? 'upsert',
            storedPayloadJson,
            clampedUpdatedAt.toISOString(),
            deviceId ?? null,
            userId,
            scope ?? 'ledger',
        ];
        // 检查是否有 undefined 值
        for (let i = 0; i < bindParams.length; i++) {
          if (bindParams[i] === undefined) {
            serverLogger.error('src.routers.sync', '[SYNC] UNDEFINED at bind index', i, 'for change:', change.entity_type, change.entity_sync_id);
          }
        }
        insertPromises.push({
          stmt: db.prepare(
            `INSERT INTO sync_changes
             (user_id, ledger_id, entity_type, entity_sync_id, action, payload_json, updated_at, updated_by_device_id, updated_by_user_id, scope)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(...bindParams),
          change,
          ledgerRow: isUserGlobal ? null : { id: ledgerRowId as string, user_id: changeUserId, external_id: ledgerMap[change.ledger_id as string]?.external_id ?? '' },
          lwwKey: key,
          lwwTs: clampedUpdatedAt.toISOString(),
          lwwDevice: deviceId ?? null,
          changeIdx,
          scopeValue: scope,
          changeUserIdVal: changeUserId,
          storedPayloadJson,
          winnerLedgerRef,
        });

        if (!isUserGlobal && ledgerRowId) {
          touchedLedgers[ledgerMap[change.ledger_id as string]?.external_id ?? (change.ledger_id as string)] = ledgerRowId;
        }

        // 追踪 user-global 变更（与原版对齐：push 后广播 __user_global__ 通道）
        if (isUserGlobal) {
          touchedUserGlobal = true;
          // 共享账本 fan-out：仅对 category/account/tag 推 shared_resource_change（与原版对齐）
          if (['category', 'account', 'tag'].includes(change.entity_type)) {
            pendingSharedResourceEvents.push({
              resource_type: change.entity_type,
              action: change.action,
              sync_id: change.entity_sync_id,
              payload: change.payload || { sync_id: change.entity_sync_id },
            });
          }
        }
      }
      };

      // 阶段1：普通变更扫描（changed_fields patch 变更延后到阶段2）
      await processScanBatch(false);

      // 执行插入 + 地图/回执/投影更新（阶段1、阶段2 共用）
      const flushInsertPromises = async (): Promise<void> => {
      if (insertPromises.length === 0) {
        // 全部变更都是冲突时没有 insertPromises，但冲突审计仍需落库
        for (let i = 0; i < conflictAuditStmts.length; i += 100) {
          await db.batch(conflictAuditStmts.slice(i, i + 100));
        }
        conflictAuditStmts.length = 0;
        return;
      }

      {
        const stmts = insertPromises.map(p => p.stmt);
        const allResults: { meta: { last_row_id: number } }[] = [];
        for (let i = 0; i < stmts.length; i += 100) {
          const chunk = stmts.slice(i, i + 100);
          const res = await db.batch(chunk);
          allResults.push(...res);
        }
        accepted += allResults.length;
        
        // 记录处理的变更以便后续应用投影
        for (let i = 0; i < insertPromises.length; i++) {
          const { change, ledgerRow, lwwKey, lwwTs, lwwDevice, changeIdx, scopeValue, changeUserIdVal, storedPayloadJson, winnerLedgerRef } = insertPromises[i];
          const changeId = allResults[i].meta.last_row_id as number;
          maxCursor = Math.max(maxCursor, changeId);
          processedChanges.push({ change, ledgerRow, newChangeId: changeId, storedPayloadJson });
          // 更新冲突 map：同批内后续重复实体按幂等跳过（对齐原版 flush 语义）
          if (lwwKey) {
            existingChangeMap.set(lwwKey, {
              change_id: changeId,
              updated_at: lwwTs,
              updated_by_device_id: lwwDevice,
              action: change.action,
              payload_json: storedPayloadJson,
              scope: scopeValue,
              user_id: changeUserIdVal,
              ledger_id: scopeValue === 'user' ? null : (ledgerRow?.id ?? null),
              entity_type: change.entity_type,
              entity_sync_id: change.entity_sync_id,
            });
          }
          // #150：accepted 逐项回执 + 操作回执持久化
          itemReceipts[changeIdx].status = 'accepted';
          itemReceipts[changeIdx].change_id = changeId;
          if (change.operation_id) {
            receiptStmts.push(db.prepare(
              `INSERT INTO sync_operation_receipts (device_id, operation_id, change_id, ledger_id, entity_type, entity_sync_id, action)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(deviceId, change.operation_id, changeId, scopeValue === 'user' ? null : (ledgerRow?.id ?? null), change.entity_type, change.entity_sync_id, change.action));
          }
          if (change.changed_fields && change.changed_fields.length > 0) {
            pendingAcceptedWinners.push({
              idx: changeIdx,
              row: {
                change_id: changeId,
                updated_at: lwwTs,
                updated_by_device_id: lwwDevice,
                action: change.action,
                payload_json: storedPayloadJson,
                scope: scopeValue,
                user_id: changeUserIdVal,
                ledger_id: scopeValue === 'user' ? null : (ledgerRow?.id ?? null),
                entity_type: change.entity_type,
                entity_sync_id: change.entity_sync_id,
              },
              ledger: winnerLedgerRef,
            });
          }
        }

        // 立即应用这一批次的投影更新（收集写入语句后分块 db.batch 执行，减少 D1 调用数）
        // #150：投影应用使用「存储 payload」（changed_fields 已合并为完整事件，
        // 对齐上游 apply_change_to_projection(change=row_change)）
        // 查询预算：先按批预载现有行/字典（1 次/类），应用阶段只收集写入，末尾统一 batch。
        const applyEntries = processedChanges.map(({ change, ledgerRow, storedPayloadJson }) => {
          let payload: Record<string, unknown> = (change.payload && typeof change.payload === 'object' ? change.payload : {}) as Record<string, unknown>;
          try { payload = JSON.parse(storedPayloadJson) as Record<string, unknown>; } catch { /* 保底用原始 payload */ }
          return {
            change: { entity_type: change.entity_type, entity_sync_id: change.entity_sync_id, action: change.action, payload },
            ledgerId: (ledgerRow?.id ?? null) as string | null,
          };
        });
        const applyCtx = await preloadPushApplyContext(db, userId, applyEntries);
        const batchCollector = applyCtx.batchCollector;
        for (let applyIdx = 0; applyIdx < processedChanges.length; applyIdx++) {
          const { change, ledgerRow, newChangeId } = processedChanges[applyIdx];
          const appliedPayload = applyEntries[applyIdx].change.payload;
          if (isUserGlobalType(change.entity_type)) {
              await applyUserChangeToProjection(db, userId, {
                change_id: newChangeId,
                entity_type: change.entity_type,
                entity_sync_id: change.entity_sync_id,
                action: change.action,
                payload: appliedPayload,
              }, c.env.R2, applyCtx);
            } else if (ledgerRow) {
              await applyChangeToProjection(db, ledgerRow.id, ledgerRow.user_id ?? userId, {
                change_id: newChangeId,
                entity_type: change.entity_type,
                entity_sync_id: change.entity_sync_id,
                action: change.action,
                payload: appliedPayload,
                ledger_id: ledgerRow.id,
              }, c.env.R2, applyCtx);
            }
        }
        // 批量执行投影写入语句（100 条/批，1 批 = 1 次 D1 API 请求）
        for (let i = 0; i < batchCollector.length; i += 100) {
          await db.batch(batchCollector.slice(i, i + 100));
        }
        // 投影落库后再执行附件 GC（同批多笔交易共享附件/先删后引用等场景）
        for (const after of applyCtx.afterFlush) {
          try {
            await after();
          } catch (gcErr) {
            serverLogger.warn('src.routers.sync', '[SYNC] deferred attachment gc failed:', gcErr instanceof Error ? gcErr.message : String(gcErr));
          }
        }
        applyCtx.afterFlush.length = 0;
        // 批量执行冲突审计 INSERT（100 条/批，避免逐条 INSERT 超 api_limit）
        for (let i = 0; i < conflictAuditStmts.length; i += 100) {
          await db.batch(conflictAuditStmts.slice(i, i + 100));
        }
        conflictAuditStmts.length = 0;
        // #150：操作回执 INSERT（与投影同批执行）
        for (let i = 0; i < receiptStmts.length; i += 100) {
          await db.batch(receiptStmts.slice(i, i + 100));
        }
        receiptStmts.length = 0;
        processedChanges.length = 0; // 清空已处理的列表
        insertPromises.length = 0; // 两阶段共用：flush 后必须清空，防止阶段2 重复执行阶段1 语句
      }
      // #150：accepted winner 在本批投影应用后构建（merge 读取最新物化行）
      for (const wr of pendingAcceptedWinners) {
        itemReceipts[wr.idx].winner = await buildWinner(db, wr.row, wr.ledger);
      }
      pendingAcceptedWinners.length = 0;
      };

      // 阶段1 flush：普通变更落库 + 投影应用 + 回执
      await flushInsertPromises();

      // 阶段2：changed_fields patch 变更 —— 此时 map/投影已包含同批普通变更
      await processScanBatch(true);
      await flushInsertPromises();
    }

    // 合并冲突样本
    conflictSamples.push(...conflictList);

    // 如果没有任何变更被接受，计算最大游标
    if (maxCursor === 0) {
      const maxRow = await db
        .prepare(`SELECT MAX(change_id) as max_id FROM sync_changes WHERE user_id = ?`)
        .bind(userId)
        .first<{ max_id: number | null }>();
      maxCursor = maxRow?.max_id ?? 0;
    }

    // 对齐上游 1.10.x sync_health：非移动冲突的拒绝计入连续失败；有接受即清零。
    // （全部拒绝都来自 transaction_moved 时不计数 —— 那是终态，不是故障。）
    if (rejected > conflictCount) {
      await recordSyncFailure(db, deviceId, 'push', 'changes_rejected');
    } else if (accepted > 0) {
      await recordSyncRecovery(db, deviceId, 'push');
    }

    const response: SyncPushResponse = {
      // 对齐上游 SyncPushResponse.response_model：results 字段始终输出（未请求时 null）
      results: returnResults ? itemReceipts : null,
      accepted,
      rejected,
      conflict_count: conflictCount,
      conflict_samples: conflictSamples,
      server_cursor: maxCursor,
      server_timestamp: serverTimestampPydantic,
      ...(projectionErrors.length > 0 ? { projection_errors: projectionErrors } : {}),
    };

    serverLogger.info('src.routers.sync', '[SYNC] /sync/push result - accepted:', accepted, 'rejected:', rejected, 'conflicts:', conflictCount, 'server_cursor:', maxCursor, 'projection_errors:', projectionErrors.length);
    serverLogger.info('src.routers.sync', `[SYNC] ===== ${CODE_VERSION} SUCCESS =====`);

    await insertAuditLog({
      db, userId, action: 'sync_push', entityType: 'sync',
      details: { accepted, rejected, conflict_count: conflictCount, device_id: deviceId },
    });

    // #150：WS 帧中转落库（对齐上游 ws_relay：跨实例按提交顺序可重放的短生命周期
    // 帧流；DO 仍是即时投递路径，这里只做持久化 + cron 剪枝，供重连补发/排查）。
    // 先收集参数、flush 时才 prepare —— 老库缺表时构造期不会抛错。
    const relayFrames: Array<{ uid: string; payload: string }> = [];
    const recordRelayFrame = (uid: string, message: unknown) => {
      relayFrames.push({ uid, payload: JSON.stringify(message) });
    };

    // WS 广播给所有受影响账本的成员（通过 Durable Object）
    if (Object.keys(touchedLedgers).length > 0) {
      try {
        const { getWsManager } = await import('../../lib/ws-manager');
        for (const [extId, internalId] of Object.entries(touchedLedgers)) {
          const members = await db.prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ?')
            .bind(internalId).all<{ user_id: string }>();
          const memberIds = new Set([userId, ...members.results.map(m => m.user_id)]);
          for (const uid of memberIds) {
            const frame = {
              type: 'sync_change',
              ledgerId: extId,
              serverCursor: maxCursor,
              serverTimestamp: serverTimestampIso,
            };
            recordRelayFrame(uid, frame);
            try {
              const doId = c.env.BEECOUNT_DO.idFromName(`ws-${uid}`);
              const doStub = c.env.BEECOUNT_DO.get(doId);
              await doStub.fetch(new Request(`https://dummy/broadcast`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message: JSON.stringify(frame) }),
              }));
            } catch {}
          }
        }
      } catch (e) {
        serverLogger.info('src.routers.sync', '[SYNC] DO broadcast failed (non-fatal):', e);
      }
    }

    // 广播给所有受影响账本的成员（与原版 broadcast_to_ledger 对齐）
    if (Object.keys(touchedLedgers).length > 0) {
      try {
        const { getWsManager } = await import('../../lib/ws-manager');
        for (const [extId, internalId] of Object.entries(touchedLedgers)) {
          const members = await db.prepare('SELECT user_id FROM ledger_members WHERE ledger_id = ?')
            .bind(internalId).all<{ user_id: string }>();
          const memberIds = new Set([userId, ...members.results.map(m => m.user_id)]);
          for (const uid of memberIds) {
            await getWsManager().broadcastToUser(uid, {
              type: 'sync_change',
              ledgerId: extId,
              serverCursor: maxCursor,
              serverTimestamp: serverTimestampIso,
            });
          }
        }
      } catch {}
    }

    // 与原版对齐：user-global 变更广播 __user_global__ 通道
    if (touchedUserGlobal) {
      const userGlobalPayload = {
        type: 'sync_change',
        ledgerId: '__user_global__',
        serverCursor: maxCursor,
        serverTimestamp: serverTimestampIso,
      };
      recordRelayFrame(userId, userGlobalPayload);
      try {
        const doId = c.env.BEECOUNT_DO.idFromName(`ws-${userId}`);
        const doStub = c.env.BEECOUNT_DO.get(doId);
        await doStub.fetch(new Request(`https://dummy/broadcast`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: JSON.stringify(userGlobalPayload) }),
        }));
      } catch {}
      try {
        const { getWsManager } = await import('../../lib/ws-manager');
        await getWsManager().broadcastToUser(userId, userGlobalPayload);
      } catch {}
    }

    // 与原版对齐：共享账本 fan-out — 对 caller 作为 owner 的所有共享账本，
    // 推 shared_resource_change 给非 owner member
    if (pendingSharedResourceEvents.length > 0) {
      try {
        // 查找 caller 作为 owner 且有多个 member 的共享账本
        const sharedLedgers = await db.prepare(
          `SELECT l.id, l.external_id
           FROM ledgers l
           JOIN ledger_members lm ON lm.ledger_id = l.id
           WHERE l.user_id = ?
           GROUP BY l.id, l.external_id
           HAVING COUNT(lm.user_id) > 1`
        ).bind(userId).all<{ id: string; external_id: string }>();

        for (const sl of sharedLedgers.results) {
          // 查找该账本的所有 member
          const members = await db.prepare(
            `SELECT user_id, role FROM ledger_members WHERE ledger_id = ?`
          ).bind(sl.id).all<{ user_id: string; role: string }>();

          for (const member of members.results) {
            if (member.role === 'owner') continue;
            // 给每个非 owner member 广播 shared_resource_change
            for (const ev of pendingSharedResourceEvents) {
              // #150：延迟帧在投递时解析（对齐上游 relay.publish shared_owner 路径）——
              // 同批后续变更可能已再次改写实体，帧内容取当前投影行；
              // 实体已被删除 → 投递 delete 墓碑（payload 只带 syncId）。
              const currentRow = await mergeUserProjectionRow(db, userId, ev.resource_type as string, ev.sync_id as string);
              const deliveredAction = currentRow ? ev.action : 'delete';
              let deliveredPayload = currentRow ?? { syncId: ev.sync_id };
              if (ev.resource_type === 'account' && deliveredAction !== 'delete'
                && deliveredPayload && typeof deliveredPayload === 'object') {
                deliveredPayload = { ...deliveredPayload, syncId: ev.sync_id, initialBalance: 0.0 };
              }
              const msg = {
                type: 'shared_resource_change',
                ledgerId: sl.external_id,
                resourceType: ev.resource_type,
                action: deliveredAction,
                payload: deliveredPayload,
              };
              recordRelayFrame(member.user_id, msg);
              try {
                const doId = c.env.BEECOUNT_DO.idFromName(`ws-${member.user_id}`);
                const doStub = c.env.BEECOUNT_DO.get(doId);
                await doStub.fetch(new Request(`https://dummy/broadcast`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ message: JSON.stringify(msg) }),
                }));
              } catch {}
              try {
                const { getWsManager } = await import('../../lib/ws-manager');
                await getWsManager().broadcastToUser(member.user_id, msg);
              } catch {}
            }
          }
        }
      } catch (e) {
        serverLogger.info('src.routers.sync', '[SYNC] shared_resource fan-out failed (non-fatal):', e);
      }
    }

    // #150：帧持久化（ws_relay_frames 表缺失时静默降级 —— 未迁移的旧库不影响主流程）
    if (relayFrames.length > 0) {
      try {
        for (let i = 0; i < relayFrames.length; i += 100) {
          const chunk = relayFrames.slice(i, i + 100);
          await db.batch(chunk.map(f =>
            db.prepare('INSERT INTO ws_relay_frames (user_id, payload, created_at) VALUES (?, ?, ?)')
              .bind(f.uid, f.payload, serverNow),
          ));
        }
      } catch (e) {
        serverLogger.info('src.routers.sync', '[SYNC] relay frames persist skipped (non-fatal):', (e as Error).message);
      }
    }

    return c.json(response);
  } catch (error: any) {
    // Zod 验证错误返回详细信息
    if (error?.name === 'ZodError' || error?.issues) {
      serverLogger.error('src.routers.sync', '[SYNC] /sync/push validation error:', JSON.stringify(error.issues || error));
      // 对齐原版 RequestValidationError → 422 验证 envelope
      return validationError(c, (error.issues ?? []).map((i: { code: string; path: (string | number | symbol)[]; message: string }) => ({
        type: i.code,
        loc: ['body', ...i.path.map(String)],
        msg: i.message,
      })));
    }
    serverLogger.error('src.routers.sync', '[SYNC] /sync/push error - BEGIN ====================================');
    serverLogger.error('src.routers.sync', '[SYNC] error:', error);
    serverLogger.error('src.routers.sync', '[SYNC] typeof error:', typeof error);
    try {
      serverLogger.error('src.routers.sync', '[SYNC] stringified error:', JSON.stringify(error));
    } catch (e) {
      serverLogger.error('src.routers.sync', '[SYNC] JSON.stringify failed');
    }
    const errMessage = error instanceof Error
      ? error.message
      : (typeof error === 'string' ? error : JSON.stringify(error)?.slice(0, 500) ?? 'Unknown error');
    const errStack = error instanceof Error ? (error.stack ?? '') : '';
    serverLogger.error('src.routers.sync', '[SYNC] Error message:', errMessage);
    if (errStack) serverLogger.error('src.routers.sync', '[SYNC] Error stack:', errStack);
    // 诊断：500 异常摘要落库（失败不阻塞响应），便于直接查 D1 定位
    try {
      await db.prepare(
        `INSERT INTO audit_logs (user_id, action, metadata_json)
         VALUES (?, 'sync_push_error', ?)`
      ).bind(
        userId,
        JSON.stringify({ level: 'ERROR', logger: 'sync.diag', details: { message: errMessage, stack: errStack.slice(0, 2000), ts: new Date().toISOString() } }),
      ).run();
    } catch (diagErr) {
      serverLogger.error('src.routers.sync', '[SYNC] sync.diag insert failed:', diagErr);
    }
    serverLogger.error('src.routers.sync', '[SYNC] /sync/push error - END ======================================');
    serverLogger.info('src.routers.sync', `[SYNC] ===== ${CODE_VERSION} ERROR =====`);
    
    // 响应体带上真实错误摘要（app debugPrint 会打出来，便于定位）；
    // envelope message 对齐原版 500，detail 顶层字段承载摘要（覆盖默认 detail=message）
    return c.json({
      ...httpErrorPayload(500, 'Internal server error', getRequestId(c)),
      detail: errMessage.slice(0, 300),
    }, 500);
  }
  } finally {
    await releaseSyncWriterLock();
  }
});
