/**
 * 投影应用：user-global（category/account/tag/rate）与 ledger-scoped（transaction 等）变更落投影。
 * 写入统一收集到 PushApplyContext.batchCollector，由 push 流程按批执行。
 */
import { deleteFromStorage } from '../../lib/storage-adapter';
import { isAttachmentStillReferenced } from '../../lib/attachment-reference';
import { normalizeTransactionAccounts, type TxAccountColumns } from '../../lib/transaction-normalization';
import { serverLogger } from '../../lib/logger';
import { nullOr, asStr, safeJsonStringify, resolveTagsCsv, convertBooleans, nowUtc } from './shared';
import { attachmentLocalNames } from './winner';
import { resolveCategoryParentInMemory, type PushApplyContext } from './preload';

export async function applyUserChangeToProjection(
  db: D1Database,
  userId: string,
  change: {
    change_id: number;
    entity_type: string;
    entity_sync_id: string;
    action: string;
    payload: Record<string, unknown>;
  },
  r2?: R2Bucket,
  ctx?: PushApplyContext,
): Promise<void> {
  const { entity_type, entity_sync_id, action, payload } = change;
  const userGlobalMap = ctx?.userGlobal.get(entity_type);
  const categoryDict = ctx?.categories;
  const pushWrites = async (stmts: any[]) => {
    if (stmts.length === 0) return;
    if (ctx) ctx.batchCollector.push(...stmts);
    else await db.batch(stmts);
  };

  if (action === 'delete') {
    if (entity_type === 'category') {
      // 删除前收集图标信息（有预载字典时不查库）
      const catIcon = r2
        ? (categoryDict
            ? { icon_cloud_file_id: (categoryDict.get(entity_sync_id)?.icon_cloud_file_id ?? null) as string | null }
            : await db.prepare(
                'SELECT icon_cloud_file_id FROM user_category_projection WHERE sync_id = ? AND user_id = ?'
              ).bind(entity_sync_id, userId).first<{ icon_cloud_file_id: string | null }>())
        : null;
      const fileId = catIcon?.icon_cloud_file_id;
      categoryDict?.delete(entity_sync_id);

      // 删投影 + 紧凑化历史（同事务原子）
      await pushWrites([
        db.prepare('DELETE FROM user_category_projection WHERE sync_id = ? AND user_id = ?')
          .bind(entity_sync_id, userId),
        db.prepare(
          `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = ? AND entity_sync_id = ? AND action != 'delete'`
        ).bind(userId, entity_type, entity_sync_id),
      ]);

      // gc 孤立图标（best-effort，投影已删后才能检查引用）
      if (fileId) {
        try {
          const stillUsed = await db.prepare(
            'SELECT COUNT(*) as cnt FROM user_category_projection WHERE icon_cloud_file_id = ? AND user_id = ?'
          ).bind(fileId, userId).first<{ cnt: number }>();
          if (!stillUsed || stillUsed.cnt === 0) {
            const iconRow = await db.prepare(
              "SELECT storage_path FROM attachment_files WHERE id = ? AND attachment_kind = 'category_icon'"
            ).bind(fileId).first<{ storage_path: string }>();
            if (iconRow?.storage_path) {
              // 统一删除入口：覆盖 R2 + WebDAV/S3/B2/FTP/SFTP 所有远端 + 前缀/旧路径兼容
              await deleteFromStorage(db, { R2: r2 }, iconRow.storage_path.replace(/^beecount\//, ''));
            }
            await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fileId).run();
          }
        } catch {}
      }
    } else if (entity_type === 'account') {
      await pushWrites([
        db.prepare('DELETE FROM user_account_projection WHERE sync_id = ? AND user_id = ?')
          .bind(entity_sync_id, userId),
        db.prepare(
          `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = ? AND entity_sync_id = ? AND action != 'delete'`
        ).bind(userId, entity_type, entity_sync_id),
      ]);
    } else if (entity_type === 'tag') {
      await pushWrites([
        db.prepare('DELETE FROM user_tag_projection WHERE sync_id = ? AND user_id = ?')
          .bind(entity_sync_id, userId),
        db.prepare(
          `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = ? AND entity_sync_id = ? AND action != 'delete'`
        ).bind(userId, entity_type, entity_sync_id),
      ]);
    } else if (entity_type === 'exchange_rate_override') {
      await pushWrites([
        db.prepare('DELETE FROM user_exchange_rate_projection WHERE sync_id = ? AND user_id = ?')
          .bind(entity_sync_id, userId),
        db.prepare(
          `DELETE FROM sync_changes WHERE user_id = ? AND entity_type = ? AND entity_sync_id = ? AND action != 'delete'`
        ).bind(userId, entity_type, entity_sync_id),
      ]);
    }
    return;
  }

  if (entity_type === 'category') {
    // 先取现有行：父级解析用「合并后」的 kind（payload 缺键沿用现有，同上游 merged.kind），
    // payload 缺 parent 键的字段沿用现有行而非清空（对齐上游 merge_with_existing_user）
    const existingRow = (categoryDict
      ? (categoryDict.get(entity_sync_id) ?? null)
      : await db.prepare(
          'SELECT name, kind, level, sort_order, icon, icon_type, custom_icon_path, icon_cloud_file_id, icon_cloud_sha256, parent_name, parent_sync_id FROM user_category_projection WHERE sync_id = ? AND user_id = ?'
        ).bind(entity_sync_id, userId).first<{
      name: string | null; kind: string | null; level: number | null;
      sort_order: number | null; icon: string | null; icon_type: string | null;
      custom_icon_path: string | null; icon_cloud_file_id: string | null;
      icon_cloud_sha256: string | null; parent_name: string | null; parent_sync_id: string | null;
    }>()) as {
      name: string | null; kind: string | null; level: number | null;
      sort_order: number | null; icon: string | null; icon_type: string | null;
      custom_icon_path: string | null; icon_cloud_file_id: string | null;
      icon_cloud_sha256: string | null; parent_name: string | null; parent_sync_id: string | null;
    } | null;

    // APP 用 camelCase (parentName, parentSyncId)，原版用 snake_case (parent_name, parent_sync_id)。
    // 语义对齐上游 merge_with_existing_user → upsert_category：
    // - 键缺省或显式 null：沿用现有行（merge 对 None 值不覆盖）；
    // - 显式空串/空白：视为清空（_as_str 归一成 None）；
    // - 一级分类（合并后的 level=1）：强制清空父级引用。
    const pickField = (camel: string, snake: string): unknown =>
      (payload as any)[camel] !== undefined ? (payload as any)[camel] : (payload as any)[snake];
    const parentSyncIdRaw = pickField('parentSyncId', 'parent_sync_id');
    const parentNameRaw = pickField('parentName', 'parent_name');
    const hasParentSyncIdKey = parentSyncIdRaw !== undefined;
    const hasParentNameKey = parentNameRaw !== undefined;
    const mergedKind = (payload.kind as string | null | undefined) ?? existingRow?.kind ?? null;
    const isLevelOne = ((payload.level as number | null | undefined) ?? existingRow?.level ?? null) === 1;

    let parentSyncId: string | null;
    let parentName: string | null;
    if (isLevelOne) {
      // #157（对齐上游 merge_with_existing_user）：一级分类强制清空父级引用并落 NULL，旧客户端
      // 残留/误带的 parentName/parentSyncId 不会把根分类降级成子分类
      parentSyncId = null;
      parentName = null;
    } else {
      // 1) merge：非 null 值覆盖，null / 缺键沿用现有行
      parentSyncId = parentSyncIdRaw != null ? asStr(parentSyncIdRaw) : asStr(existingRow?.parent_sync_id);
      parentName = parentNameRaw != null ? asStr(parentNameRaw) : asStr(existingRow?.parent_name);
      // 2) 按名反查父级（对齐原版 0020/upsert_category）：必须唯一匹配「顶级无父」分类
      //    （同 kind、level=1、非自己、自身无父），歧义不猜。
      //    - merge 阶段：payload 不带 parentSyncId 键、带非空 parentName（旧客户端只靠名字
      //      挪动子分类）→ 唯一命中才覆盖现有 ID；
      //    - upsert 阶段：合并后 ID 为空而名字非空 → 再按名反查补 ID。
      //    两个阶段查的是同一个名字；无匹配/歧义时保留现有 ID（过期名不生效），不瞎挂。
      if (categoryDict) {
        // 整批共用一份分类字典（1 次预载），批内写入同步更新字典，可见性与逐条 SQL 一致
        const resolved = resolveCategoryParentInMemory(
          categoryDict, entity_sync_id, mergedKind, parentSyncId, parentName,
          hasParentSyncIdKey, hasParentNameKey,
        );
        parentSyncId = resolved.parentSyncId;
        parentName = resolved.parentName;
      } else {
        const lookupByName = !!parentName
          && ((!hasParentSyncIdKey && hasParentNameKey) || parentSyncId === null);
        if (lookupByName) {
          const parentRows = await db.prepare(
            `SELECT sync_id FROM user_category_projection
             WHERE user_id = ? AND name = ? AND kind = ?
               AND (level IS NULL OR level = 1) AND sync_id != ?
               AND parent_sync_id IS NULL AND parent_name IS NULL`
          ).bind(userId, parentName, mergedKind, entity_sync_id).all<{ sync_id: string }>();
          if (parentRows.results.length === 1) parentSyncId = parentRows.results[0].sync_id;
        }
        // 3) parentSyncId 存在时校验父（kind/level=1）并用父的实际 name 覆盖 parentName
        if (parentSyncId) {
          const parentRow = await db.prepare(
            `SELECT name FROM user_category_projection WHERE user_id = ? AND sync_id = ? AND kind = ? AND (level IS NULL OR level = 1)`
          ).bind(userId, parentSyncId, mergedKind).first<{ name: string | null }>();
          if (parentRow) parentName = parentRow.name;
        }
      }
    }
    const sortOrder = (payload as any).sortOrder ?? payload.sort_order ?? null;
    const iconType = (payload as any).iconType ?? payload.icon_type ?? null;
    const customIconPath = (payload as any).customIconPath ?? payload.custom_icon_path ?? null;
    const iconCloudFileId = (payload as any).iconCloudFileId ?? payload.icon_cloud_file_id ?? null;
    const iconCloudSha256 = (payload as any).iconCloudSha256 ?? payload.icon_cloud_sha256 ?? null;

    // 对齐原版：user-global category upsert 按 (user_id, sync_id) 主键无条件写入。
    // 默认分类的 syncId 是确定性 uuid v5（所有用户相同），跨用户「已有就跳过」会把
    // 新用户的默认分类当别人的数据丢弃 —— 原版无此检查（projection.py _upsert）。

    // Rename cascade + 投影 upsert 同事务原子写入
    const newName = (payload.name as string) ?? null;
    const stmts: any[] = [];
    if (newName && existingRow?.name && existingRow.name !== newName) {
      stmts.push(
        db.prepare('UPDATE read_tx_projection SET category_name = ?, category_kind = ? WHERE user_id = ? AND category_sync_id = ?')
          .bind(newName, payload.kind ?? existingRow.kind ?? null, userId, entity_sync_id),
      );
      // 对齐原版 rename_cascade_category：改名时子分类跟新父名/父ID；
      // 旧客户端遗留的 parent_sync_id=NULL + parent_name=旧名的孤儿子分类也回捞挂靠
      stmts.push(
        db.prepare(
          `UPDATE user_category_projection
           SET parent_name = ?, parent_sync_id = ?
           WHERE user_id = ? AND sync_id != ?
             AND (parent_sync_id = ? OR (parent_sync_id IS NULL AND parent_name = ? AND kind = ?))`
        ).bind(
          newName, entity_sync_id, userId, entity_sync_id,
          entity_sync_id, existingRow.name, payload.kind ?? existingRow.kind ?? null,
        ),
      );
    }

    const merged = {
      name: newName ?? existingRow?.name ?? null,
      kind: payload.kind ?? existingRow?.kind ?? null,
      level: payload.level ?? existingRow?.level ?? null,
      sort_order: sortOrder ?? existingRow?.sort_order ?? null,
      icon: payload.icon ?? existingRow?.icon ?? null,
      icon_type: iconType ?? existingRow?.icon_type ?? null,
      custom_icon_path: customIconPath ?? existingRow?.custom_icon_path ?? null,
      icon_cloud_file_id: iconCloudFileId ?? existingRow?.icon_cloud_file_id ?? null,
      icon_cloud_sha256: iconCloudSha256 ?? existingRow?.icon_cloud_sha256 ?? null,
      parent_name: parentName,
      parent_sync_id: parentSyncId,
    };

    if (categoryDict) {
      // 保持批内可见性：rename 级联同步到字典里的子分类，再写入本行合并结果
      if (newName && existingRow?.name && existingRow.name !== newName) {
        const cascadeKind = payload.kind ?? existingRow.kind ?? null;
        for (const row of categoryDict.values()) {
          if (row.sync_id === entity_sync_id) continue;
          if (row.parent_sync_id === entity_sync_id
            || ((row.parent_sync_id === null || row.parent_sync_id === undefined)
              && row.parent_name === existingRow.name && row.kind === cascadeKind)) {
            row.parent_name = newName;
            row.parent_sync_id = entity_sync_id;
          }
        }
      }
      categoryDict.set(entity_sync_id, {
        ...(existingRow ?? {}),
        sync_id: entity_sync_id,
        user_id: userId,
        ...merged,
        source_change_id: change.change_id ?? 0,
      });
    }

    if (existingRow) {
      // 动态 UPDATE，只更新提供的字段（父级两列除外：按上面的合并结果整列回写，
      // 对齐上游 upsert_category 的整行覆盖，含按名反查补出的 parentSyncId）
      const sets: string[] = [];
      const vals: unknown[] = [];
      if (payload.name !== undefined) { sets.push('name = ?'); vals.push(payload.name); }
      if (payload.kind !== undefined) { sets.push('kind = ?'); vals.push(payload.kind); }
      if (payload.level !== undefined) { sets.push('level = ?'); vals.push(payload.level); }
      if ((payload as any).sortOrder !== undefined) { sets.push('sort_order = ?'); vals.push(sortOrder); }
      if (payload.icon !== undefined) { sets.push('icon = ?'); vals.push(payload.icon); }
      if ((payload as any).iconType !== undefined) { sets.push('icon_type = ?'); vals.push(iconType); }
      if ((payload as any).customIconPath !== undefined) { sets.push('custom_icon_path = ?'); vals.push(customIconPath); }
      if ((payload as any).iconCloudFileId !== undefined) { sets.push('icon_cloud_file_id = ?'); vals.push(iconCloudFileId); }
      if ((payload as any).iconCloudSha256 !== undefined) { sets.push('icon_cloud_sha256 = ?'); vals.push(iconCloudSha256); }
      sets.push('parent_name = ?', 'parent_sync_id = ?');
      vals.push(parentName, parentSyncId);
      sets.push('source_change_id = ?');
      vals.push(change.change_id ?? 0);
      vals.push(entity_sync_id, userId);
      stmts.push(
        db.prepare(
          `UPDATE user_category_projection SET ${sets.join(', ')} WHERE sync_id = ? AND user_id = ?`
        ).bind(...vals),
      );
    } else {
      stmts.push(
        db.prepare(
          `INSERT OR REPLACE INTO user_category_projection
           (sync_id, user_id, name, kind, level, sort_order,
            icon, icon_type, custom_icon_path, icon_cloud_file_id, icon_cloud_sha256,
            parent_name, parent_sync_id, source_change_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          entity_sync_id, userId, merged.name, merged.kind,
          merged.level, merged.sort_order, merged.icon, merged.icon_type,
          merged.custom_icon_path, merged.icon_cloud_file_id, merged.icon_cloud_sha256,
          merged.parent_name, merged.parent_sync_id, change.change_id ?? 0,
        ),
      );
    }

    await pushWrites(stmts);
  } else if (entity_type === 'account') {
    // APP 用 camelCase，原版用 snake_case
    const accountType = (payload as any).accountType ?? payload.account_type ?? (payload as any).type ?? null;
    const initialBalance = (payload as any).initialBalance ?? payload.initial_balance ?? 0;
    const creditLimit = (payload as any).creditLimit ?? payload.credit_limit ?? null;
    const billingDay = (payload as any).billingDay ?? payload.billing_day ?? null;
    const paymentDueDay = (payload as any).paymentDueDay ?? payload.payment_due_day ?? null;
    const bankName = (payload as any).bankName ?? payload.bank_name ?? null;
    const cardLastFour = (payload as any).cardLastFour ?? payload.card_last_four ?? null;
    // #155：账单日归属偏好（值域防御：非法枚举落 NULL，对齐上游 _opt_billing_day_rule）
    const normalizeRule = (raw: unknown): string | null =>
      raw === 'next_cycle' || raw === 'current_cycle' ? raw : null;
    const billingDayRuleRaw = (payload as any).billingDayRule ?? payload.billing_day_rule;
    const billingDayRule = normalizeRule(billingDayRuleRaw);

    // 合并 rename 检查和现有行查询为一次 SELECT（有预载时直接取）
    const existingRow = (userGlobalMap
      ? (userGlobalMap.get(entity_sync_id) ?? null)
      : await db.prepare(
          'SELECT name, account_type, currency, initial_balance, note, credit_limit, billing_day, payment_due_day, billing_day_rule, bank_name, card_last_four, hidden FROM user_account_projection WHERE sync_id = ? AND user_id = ?'
        ).bind(entity_sync_id, userId).first<{
      name: string | null; account_type: string | null; currency: string | null;
      initial_balance: number | null; note: string | null; credit_limit: number | null;
      billing_day: number | null; payment_due_day: number | null; billing_day_rule: string | null;
      bank_name: string | null; card_last_four: string | null; hidden: number | null;
    }>()) as {
      name: string | null; account_type: string | null; currency: string | null;
      initial_balance: number | null; note: string | null; credit_limit: number | null;
      billing_day: number | null; payment_due_day: number | null; billing_day_rule: string | null;
      bank_name: string | null; card_last_four: string | null; hidden: number | null;
    } | null;

    // Rename cascade + 投影 upsert 同事务原子写入
    const newName = (payload.name as string) ?? null;
    const stmts2: any[] = [];
    if (newName && existingRow?.name && existingRow.name !== newName) {
      stmts2.push(
        db.prepare('UPDATE read_tx_projection SET account_name = ? WHERE user_id = ? AND account_sync_id = ?')
          .bind(newName, userId, entity_sync_id),
        db.prepare('UPDATE read_tx_projection SET from_account_name = ? WHERE user_id = ? AND from_account_sync_id = ?')
          .bind(newName, userId, entity_sync_id),
        db.prepare('UPDATE read_tx_projection SET to_account_name = ? WHERE user_id = ? AND to_account_sync_id = ?')
          .bind(newName, userId, entity_sync_id),
      );
    }

    const merged = {
      name: newName ?? existingRow?.name ?? null,
      account_type: accountType ?? existingRow?.account_type ?? null,
      currency: payload.currency ?? existingRow?.currency ?? null,
      initial_balance: initialBalance ?? existingRow?.initial_balance ?? 0,
      note: payload.note ?? existingRow?.note ?? null,
      credit_limit: creditLimit ?? existingRow?.credit_limit ?? null,
      billing_day: billingDay ?? existingRow?.billing_day ?? null,
      payment_due_day: paymentDueDay ?? existingRow?.payment_due_day ?? null,
      billing_day_rule: billingDayRuleRaw !== undefined ? billingDayRule : (existingRow?.billing_day_rule ?? null),
      bank_name: bankName ?? existingRow?.bank_name ?? null,
      card_last_four: cardLastFour ?? existingRow?.card_last_four ?? null,
      hidden: (payload as any).hidden ?? existingRow?.hidden ?? 0,
    };

    if (ctx) {
      if (ctx.accountNames && newName && existingRow?.name && existingRow.name !== newName) {
        ctx.accountNames.set(existingRow.name, (ctx.accountNames.get(existingRow.name) ?? []).filter((id) => id !== entity_sync_id));
        const newList = ctx.accountNames.get(newName) ?? [];
        if (!newList.includes(entity_sync_id)) newList.push(entity_sync_id);
        ctx.accountNames.set(newName, newList);
      }
      userGlobalMap?.set(entity_sync_id, {
        ...(existingRow ?? {}),
        sync_id: entity_sync_id,
        user_id: userId,
        ...merged,
        source_change_id: change.change_id ?? 0,
      });
    }

    if (existingRow) {
      // 动态 UPDATE，只更新提供的字段
      const sets: string[] = [];
      const vals: unknown[] = [];
      if (payload.name !== undefined) { sets.push('name = ?'); vals.push(payload.name); }
      if ((payload as any).accountType !== undefined || payload.account_type !== undefined || (payload as any).type !== undefined) { sets.push('account_type = ?'); vals.push(accountType); }
      if (payload.currency !== undefined) { sets.push('currency = ?'); vals.push(payload.currency); }
      if ((payload as any).initialBalance !== undefined || payload.initial_balance !== undefined) { sets.push('initial_balance = ?'); vals.push(initialBalance); }
      if (payload.note !== undefined) { sets.push('note = ?'); vals.push(payload.note); }
      if ((payload as any).creditLimit !== undefined || payload.credit_limit !== undefined) { sets.push('credit_limit = ?'); vals.push(creditLimit); }
      if ((payload as any).billingDay !== undefined || payload.billing_day !== undefined) { sets.push('billing_day = ?'); vals.push(billingDay); }
      if ((payload as any).paymentDueDay !== undefined || payload.payment_due_day !== undefined) { sets.push('payment_due_day = ?'); vals.push(paymentDueDay); }
      if ((payload as any).billingDayRule !== undefined || payload.billing_day_rule !== undefined) { sets.push('billing_day_rule = ?'); vals.push(billingDayRule); }
      if ((payload as any).bankName !== undefined || payload.bank_name !== undefined) { sets.push('bank_name = ?'); vals.push(bankName); }
      if ((payload as any).cardLastFour !== undefined || payload.card_last_four !== undefined) { sets.push('card_last_four = ?'); vals.push(cardLastFour); }
      if ((payload as any).hidden !== undefined) { sets.push('hidden = ?'); vals.push((payload as any).hidden ? 1 : 0); }
      sets.push('source_change_id = ?');
      vals.push(change.change_id ?? 0);
      vals.push(entity_sync_id, userId);
      stmts2.push(
        db.prepare(
          `UPDATE user_account_projection SET ${sets.join(', ')} WHERE sync_id = ? AND user_id = ?`
        ).bind(...vals),
      );
    } else {
      stmts2.push(
        db.prepare(
          `INSERT OR REPLACE INTO user_account_projection
           (sync_id, user_id, name, account_type, currency, initial_balance,
            note, credit_limit, billing_day, payment_due_day, billing_day_rule, bank_name, card_last_four, hidden, source_change_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          entity_sync_id, userId, merged.name, merged.account_type,
          merged.currency, merged.initial_balance, merged.note,
          merged.credit_limit, merged.billing_day,
          merged.payment_due_day, merged.billing_day_rule, merged.bank_name,
          merged.card_last_four, merged.hidden, change.change_id ?? 0,
        ),
      );
    }

    await pushWrites(stmts2);
  } else if (entity_type === 'tag') {
    // Rename cascade：标签改名时更新 read_tx_projection 的 tags_csv
    const newName = (payload.name as string) ?? null;
    if (newName) {
      const prevRow = (userGlobalMap
        ? (userGlobalMap.get(entity_sync_id) ?? null)
        : await db.prepare('SELECT name FROM user_tag_projection WHERE sync_id = ? AND user_id = ?')
            .bind(entity_sync_id, userId).first<{ name: string | null }>()) as { name: string | null } | null;
      const oldName = prevRow?.name;
      if (oldName && oldName !== newName) {
        // 对齐上游 rename_cascade_tag：两条查询取并集——
        // 1) tag_sync_ids_json 精确引用了该 tag sync_id (mobile/web 完整数据)
        // 2) tags_csv 包含旧名称但 tag_sync_ids_json 为空 (legacy/不完整数据,issue #5)
        const likePattern = `%"${entity_sync_id}"%`;
        const likeName = `%${oldName}%`;
        const txRows = await db.prepare(
          `SELECT ledger_id, sync_id, tags_csv FROM read_tx_projection
           WHERE user_id = ? AND tag_sync_ids_json LIKE ?`
        ).bind(userId, likePattern).all<{ ledger_id: string; sync_id: string; tags_csv: string | null }>();
        const nameOnlyRows = await db.prepare(
          `SELECT ledger_id, sync_id, tags_csv FROM read_tx_projection
           WHERE user_id = ? AND tags_csv LIKE ? AND tag_sync_ids_json IS NULL`
        ).bind(userId, likeName).all<{ ledger_id: string; sync_id: string; tags_csv: string | null }>();
        // 去重合并(理论上不重叠,防御性)
        const seen = new Set<string>();
        const allRows: Array<{ ledger_id: string; sync_id: string; tags_csv: string | null }> = [];
        for (const row of [...txRows.results, ...nameOnlyRows.results]) {
          const key = `${row.ledger_id}:${row.sync_id}`;
          if (!seen.has(key)) { seen.add(key); allRows.push(row); }
        }
        for (const tx of allRows) {
          if (!tx.tags_csv) continue;
          const parts = tx.tags_csv.split(',').map(p => p.trim());
          const replaced = parts.map(p => p === oldName ? newName : p);
          if (replaced.join(',') !== parts.join(',')) {
            await db.prepare('UPDATE read_tx_projection SET tags_csv = ? WHERE ledger_id = ? AND sync_id = ?')
              .bind(replaced.join(','), tx.ledger_id, tx.sync_id).run();
          }
        }
      }
    }

    // merge_with_existing
    const existingRow = (userGlobalMap
      ? (userGlobalMap.get(entity_sync_id) ?? null)
      : await db.prepare(
          'SELECT name, color FROM user_tag_projection WHERE sync_id = ? AND user_id = ?'
        ).bind(entity_sync_id, userId).first<{ name: string | null; color: string | null }>()) as { name: string | null; color: string | null } | null;

    const merged = {
      name: payload.name ?? existingRow?.name ?? null,
      color: payload.color ?? existingRow?.color ?? null,
    };

    if (ctx) {
      if (ctx.tagNames && typeof merged.name === 'string') ctx.tagNames.set(entity_sync_id, merged.name);
      userGlobalMap?.set(entity_sync_id, {
        ...(existingRow ?? {}),
        sync_id: entity_sync_id,
        user_id: userId,
        ...merged,
        source_change_id: change.change_id ?? 0,
      });
    }

    if (existingRow) {
      // 动态 UPDATE，只更新提供的字段
      const sets: string[] = [];
      const vals: unknown[] = [];
      if (payload.name !== undefined) { sets.push('name = ?'); vals.push(payload.name); }
      if (payload.color !== undefined) { sets.push('color = ?'); vals.push(payload.color); }
      sets.push('source_change_id = ?');
      vals.push(change.change_id ?? 0);
      vals.push(entity_sync_id, userId);
      await pushWrites([
        db.prepare(
          `UPDATE user_tag_projection SET ${sets.join(', ')} WHERE sync_id = ? AND user_id = ?`
        ).bind(...vals),
      ]);
    } else {
      await pushWrites([
        db.prepare(
          `INSERT OR REPLACE INTO user_tag_projection (sync_id, user_id, name, color, source_change_id)
           VALUES (?, ?, ?, ?, ?)`
        ).bind(entity_sync_id, userId, merged.name, merged.color, change.change_id ?? 0),
      ]);
    }
  } else if (entity_type === 'exchange_rate_override') {
    // delete 在函数顶部统一处理；这里只有 upsert。
    // 对齐原版 sync_applier：按主键 (user_id, sync_id) merge 后 upsert —— 同
    // sync_id 更新该行、不同 sync_id 同币对两行共存（App 端按币对收敛）。
    const payload = change.payload;
    const existingRow = await db.prepare(
      'SELECT base_currency, quote_currency, rate, updated_at FROM user_exchange_rate_projection WHERE user_id = ? AND sync_id = ?'
    ).bind(userId, entity_sync_id).first<{ base_currency: string | null; quote_currency: string | null; rate: string | null; updated_at: string | null }>();
    // merge 语义：payload 非 None 字段叠加，缺失字段从 existing 补齐（对齐 _merge_from_spec）
    const mergedBase = (payload as any).baseCurrency !== undefined && (payload as any).baseCurrency !== null
      ? String((payload as any).baseCurrency) : (existingRow?.base_currency ?? '');
    const mergedQuote = (payload as any).quoteCurrency !== undefined && (payload as any).quoteCurrency !== null
      ? String((payload as any).quoteCurrency) : (existingRow?.quote_currency ?? '');
    const mergedRate = (payload as any).rate !== undefined && (payload as any).rate !== null
      ? String((payload as any).rate) : (existingRow?.rate ?? '');
    const mergedUpdatedAt = (payload as any).updatedAt !== undefined && (payload as any).updatedAt !== null
      ? String((payload as any).updatedAt) : (existingRow?.updated_at ?? new Date().toISOString());
    // 对齐上游 projection.upsert_exchange_rate_override：缺字段直接跳过，币对大写归一
    const baseCurrency = mergedBase.toUpperCase();
    const quoteCurrency = mergedQuote.toUpperCase();
    if (!entity_sync_id || !baseCurrency || !quoteCurrency || mergedRate === '') return;
    if (existingRow) {
      await db.prepare('UPDATE user_exchange_rate_projection SET base_currency = ?, quote_currency = ?, rate = ?, updated_at = ?, source_change_id = ? WHERE user_id = ? AND sync_id = ?')
        .bind(baseCurrency, quoteCurrency, mergedRate, mergedUpdatedAt, change.change_id ?? 0, userId, entity_sync_id).run();
    } else {
      await db.prepare('INSERT INTO user_exchange_rate_projection (user_id, sync_id, base_currency, quote_currency, rate, updated_at, source_change_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(userId, entity_sync_id, baseCurrency, quoteCurrency, mergedRate, mergedUpdatedAt, change.change_id ?? 0).run();
    }
  }
}

// ---------------------------------------------------------------------------
// applyChangeToProjection - 应用单个变更到投影表
// ---------------------------------------------------------------------------

export async function applyChangeToProjection(
  db: D1Database,
  ledgerId: string,
  userId: string,
  change: {
    change_id: number;
    entity_type: string;
    entity_sync_id: string;
    action: string;
    payload: Record<string, unknown>;
    ledger_id: string;
  },
  r2?: R2Bucket,
  ctx?: PushApplyContext,
): Promise<void> {
  // 处理 ledger_snapshot delete - 删除整个账本
  if (change.entity_type === 'ledger_snapshot' && change.action === 'delete') {
    await db.batch([
      db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ?').bind(ledgerId),
      db.prepare('DELETE FROM read_budget_projection WHERE ledger_id = ?').bind(ledgerId),
      db.prepare('DELETE FROM ledgers WHERE id = ?').bind(ledgerId),
    ]);
    return;
  }

  // 处理 ledger / ledger_snapshot upsert - 创建或更新账本元数据
  if ((change.entity_type === 'ledger' || change.entity_type === 'ledger_snapshot') && change.action === 'upsert') {
    const payload = change.payload as Record<string, unknown>;
    const name = (payload.ledgerName ?? payload.ledger_name ?? payload.name ?? null) as string | null;
    const currency = (payload.currency ?? null) as string | null;
    // 对齐原版 test_ledger_month_start_day.py：仅 number 生效（bool 忽略）、clamp 1-28
    const rawMsd = payload.monthStartDay ?? payload.month_start_day ?? null;
    const monthStartDay = typeof rawMsd === 'number' && Number.isFinite(rawMsd)
      ? Math.min(Math.max(Math.trunc(rawMsd), 1), 28)
      : null;

    // 只要有任一字段就更新 ledgers 表
    if (name || currency || monthStartDay) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      if (name) { sets.push('name = ?'); vals.push(name); }
      if (currency) { sets.push('currency = ?'); vals.push(currency); }
      if (monthStartDay) { sets.push('month_start_day = ?'); vals.push(monthStartDay); }
      vals.push(ledgerId);
      await db.prepare(`UPDATE ledgers SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
    }
    return;
  }

  const INDIVIDUAL_ENTITY_TYPES = [
    'transaction',
    'account',
    'category',
    'tag',
    'budget',
    'ledger',
    'recurring_transaction',
    'attachment',
  ];

  if (!INDIVIDUAL_ENTITY_TYPES.includes(change.entity_type)) {
    return;
  }

  const payload = (change.payload ?? {}) as Record<string, unknown>;

  switch (change.entity_type) {
    case 'transaction': {
      if (change.action === 'delete') {
        // 删除前先收集附件 fileId（删投影后 attachments_json 就没了），
        // 再删投影，最后 gc 孤立附件 —— 对齐原版 sync_applier._delete_tx：
        // collect → delete tx → gc_orphan_attachments_for_ledger。
        // tombstone 的 sync_changes 已由 push 插入，这里只做投影副作用。
        const existingTxMap = ctx?.existingTx.get(ledgerId);
        const txRow = (existingTxMap
          ? (existingTxMap.get(change.entity_sync_id) ?? null)
          : await db.prepare(
              'SELECT attachments_json FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?'
            ).bind(ledgerId, change.entity_sync_id).first<{ attachments_json: string | null }>()) as { attachments_json: string | null } | null;

        const fileIdsToClean: string[] = [];
        const shaHashesToClean: string[] = [];
        if (txRow?.attachments_json) {
          try {
            const attachments = JSON.parse(txRow.attachments_json);
            if (Array.isArray(attachments)) {
              for (const att of attachments) {
                // Web 端用 cloudFileId，Flutter App 端用 fileName（sha_<sha256>.jpg）
                const fileId = att.cloudFileId || att.id || att.file_id;
                if (fileId && !fileIdsToClean.includes(fileId)) fileIdsToClean.push(fileId);
                // Flutter App 的 fileName 格式：sha_<sha256>.jpg
                const fn = att.fileName || att.file_name || '';
                if (typeof fn === 'string' && fn.startsWith('sha_') && fn.endsWith('.jpg')) {
                  const sha = fn.slice(4, -4); // 去掉 "sha_" 前缀和 ".jpg" 后缀
                  if (sha && !shaHashesToClean.includes(sha)) shaHashesToClean.push(sha);
                }
              }
            }
          } catch {}
        }

        // 删投影 + 紧凑化历史（同事务原子 / 有 collector 时并入本批写入）
        const deleteStmts = [
          db.prepare('DELETE FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?')
            .bind(ledgerId, change.entity_sync_id),
          db.prepare(
            `DELETE FROM sync_changes WHERE ledger_id = ? AND entity_type = 'transaction' AND entity_sync_id = ? AND action != 'delete'`
          ).bind(ledgerId, change.entity_sync_id),
        ];
        if (ctx) {
          ctx.batchCollector.push(...deleteStmts);
          ctx.existingTx.get(ledgerId)?.delete(change.entity_sync_id);
        } else {
          await db.batch(deleteStmts);
        }

        // gc 孤立附件（R2 无法事务化，做 best-effort）
        // （对齐原版 gc_orphan_attachments_for_ledger + _fileid_still_referenced_in_ledger）。
        // R2 删除是外部副作用，无法事务化，做 best-effort。
        for (const fileId of fileIdsToClean) {
          const attFile = await db.prepare(
            "SELECT storage_path, sha256 FROM attachment_files WHERE id = ? AND attachment_kind = 'transaction'"
          ).bind(fileId).first<{ storage_path: string; sha256: string | null }>();
          if (!attFile) continue;

          // 是否仍被本 ledger 下其他交易引用（共享附件保留）
          const stillReferenced = await isAttachmentStillReferenced({
            db,
            fileId,
            sha256: attFile.sha256,
            scope: { ledgerId },
          });
          if (stillReferenced) continue;

          if (attFile.storage_path) {
            // 统一删除入口：覆盖 R2 + WebDAV/S3/B2/FTP/SFTP 所有远端 + 前缀/旧路径兼容
            await deleteFromStorage(db, { R2: r2 }, attFile.storage_path.replace(/^beecount\//, ''));
          }
          await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fileId).run();
        }

        // 按 sha256 查找 Flutter App 端创建的附件（fileName 格式，无 cloudFileId）并清理
        for (const sha of shaHashesToClean) {
          const attFile = await db.prepare(
            "SELECT id, storage_path, sha256 FROM attachment_files WHERE sha256 = ? AND attachment_kind = 'transaction' LIMIT 1"
          ).bind(sha).first<{ id: string; storage_path: string; sha256: string | null }>();
          if (!attFile) continue;
          // 检查是否仍被其他交易引用（cloudFileId 主判据；该 sha 单行时 fileName 引用也计入，
          // 多行冗余时只按 cloudFileId 判定，残缺「仅 fileName」引用整组保留）
          const stillReferenced = await isAttachmentStillReferenced({
            db,
            fileId: attFile.id,
            sha256: attFile.sha256 ?? sha,
            scope: { ledgerId },
          });
          if (stillReferenced) continue;
          if (attFile.storage_path) {
            // 统一删除入口：覆盖 R2 + WebDAV/S3/B2/FTP/SFTP 所有远端 + 前缀/旧路径兼容
            await deleteFromStorage(db, { R2: r2 }, attFile.storage_path.replace(/^beecount\//, ''));
          }
          await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(attFile.id).run();
        }

        // 与原版 _compact_entity_upsert_events 对齐：清理 upsert 历史
        const compactStmt = db.prepare(
          `DELETE FROM sync_changes WHERE ledger_id = ? AND entity_type = 'transaction' AND entity_sync_id = ? AND action != 'delete'`
        ).bind(ledgerId, change.entity_sync_id);
        if (ctx) ctx.batchCollector.push(compactStmt);
        else await compactStmt.run();
      } else {
        const tagPayload = (payload.tags as string) ?? null;
        const tagIdsPayload = Array.isArray(payload.tagIds) ? payload.tagIds as string[] : null;
        const resolvedTagsCsv = await resolveTagsCsv(db, tagPayload, tagIdsPayload, ctx?.tagNames);

        // 合并已有行（与原版 _merge_from_spec 对齐；有预载时直接取）
        const existingTx = (ctx?.existingTx.get(ledgerId)
          ? (ctx.existingTx.get(ledgerId)!.get(change.entity_sync_id) ?? null)
          : await db.prepare(
          `SELECT tx_type, amount, happened_at, note, category_sync_id, category_name, category_kind,
           account_sync_id, account_name, from_account_sync_id, from_account_name,
           to_account_sync_id, to_account_name, tags_csv, tag_sync_ids_json, attachments_json,
           tx_index, created_by_user_id, last_edited_by_user_id,
           exclude_from_stats, exclude_from_budget, currency_code, native_amount,
           pending_attachment_gc_json, attachment_gc_after
           FROM read_tx_projection WHERE ledger_id = ? AND sync_id = ?`
        ).bind(ledgerId, change.entity_sync_id).first<Record<string, unknown>>()) as Record<string, unknown> | null;

        const txMerged = {
          tx_type: (payload as any).type ?? payload.tx_type ?? payload.txType ?? existingTx?.tx_type ?? 'expense',
          amount: (payload as any).amount ?? existingTx?.amount ?? 0,
          happened_at: (payload as any).happenedAt ?? payload.happened_at ?? existingTx?.happened_at ?? nowUtc(),
          note: nullOr((payload as any).note ?? existingTx?.note),
          category_sync_id: nullOr((payload as any).categoryId ?? existingTx?.category_sync_id),
          category_name: nullOr((payload as any).categoryName ?? existingTx?.category_name),
          category_kind: nullOr((payload as any).categoryKind ?? existingTx?.category_kind),
          account_sync_id: nullOr((payload as any).accountId ?? existingTx?.account_sync_id),
          account_name: nullOr((payload as any).accountName ?? existingTx?.account_name),
          from_account_sync_id: nullOr((payload as any).fromAccountId ?? existingTx?.from_account_sync_id),
          from_account_name: nullOr((payload as any).fromAccountName ?? existingTx?.from_account_name),
          to_account_sync_id: nullOr((payload as any).toAccountId ?? existingTx?.to_account_sync_id),
          to_account_name: nullOr((payload as any).toAccountName ?? existingTx?.to_account_name),
          tags_csv: resolvedTagsCsv ?? (existingTx?.tags_csv as string) ?? null,
          tag_sync_ids_json: (payload as any).tagIds ? safeJsonStringify((payload as any).tagIds) : (existingTx?.tag_sync_ids_json as string) ?? null,
          attachments_json: (payload as any).attachments ? safeJsonStringify((payload as any).attachments) : (existingTx?.attachments_json as string) ?? null,
          tx_index: (payload as any).txIndex ?? existingTx?.tx_index ?? 0,
          created_by_user_id: (payload as any).createdByUserId ?? existingTx?.created_by_user_id ?? userId,
          last_edited_by_user_id: (payload as any).updatedByUserId ?? existingTx?.last_edited_by_user_id ?? userId,
          exclude_from_stats: (payload as any).excludeFromStats ?? existingTx?.exclude_from_stats ?? 0,
          exclude_from_budget: (payload as any).excludeFromBudget ?? existingTx?.exclude_from_budget ?? 0,
          currency_code: (payload as any).currencyCode ?? existingTx?.currency_code ?? null,
          native_amount: (payload as any).nativeAmount ?? existingTx?.native_amount ?? null,
          pending_attachment_gc_json: null as string | null,
          attachment_gc_after: null as string | null,
        };

        // 与原版 _sync_native_amount_after_merge 对齐：amount 改变时联动 nativeAmount
        // - 同币种(native==amount,隐含汇率 1)→ native 跟随新 amount
        // - 外币(native != amount)→ 按隐含汇率等比缩放(保持记账时汇率)
        // - old_amount == 0 无法推汇率 → 退化 = 新 amount(1:1)
        // - amount 未变 → 保留旧折算(merge 已补,不动)
        if (existingTx && (payload as any).amount !== undefined && (payload as any).nativeAmount === undefined) {
          const oldAmount = Number(existingTx.amount ?? 0);
          const oldNative = Number(existingTx.native_amount ?? 0);
          const newAmount = Number(txMerged.amount);
          if (oldAmount !== 0 && newAmount !== oldAmount) {
            txMerged.native_amount = oldNative === oldAmount ? newAmount : oldNative / oldAmount * newAmount;
          }
        }

        // 与原版 transaction_normalization 对齐：按交易类型清空无效账户列，
        // 防 partial merge 恢复旧转账关联（新建与合并都经过）。
        normalizeTransactionAccounts(txMerged.tx_type as string, txMerged as TxAccountColumns);

        // #41 对齐上游：只带账户名不带 accountId 时，按用户级唯一同名补全 account_sync_id
        //（同名歧义/无此账户 → 保持 NULL）
        const resolveAccountIdByName = async (name: string | null | undefined): Promise<string | null | undefined> => {
          if (!name) return undefined;
          if (ctx?.accountNames) {
            const ids = ctx.accountNames.get(name) ?? [];
            return ids.length === 1 ? ids[0] : null;
          }
          const rows = await db.prepare(
            `SELECT sync_id FROM user_account_projection WHERE user_id = ? AND name = ? LIMIT 2`
          ).bind(userId, name).all<{ sync_id: string }>();
          return rows.results.length === 1 ? rows.results[0].sync_id : null;
        };
        if (!txMerged.account_sync_id && txMerged.account_name) {
          txMerged.account_sync_id = (await resolveAccountIdByName(txMerged.account_name as string)) ?? null;
        }
        if (!txMerged.from_account_sync_id && txMerged.from_account_name) {
          txMerged.from_account_sync_id = (await resolveAccountIdByName(txMerged.from_account_name as string)) ?? null;
        }
        if (!txMerged.to_account_sync_id && txMerged.to_account_name) {
          txMerged.to_account_sync_id = (await resolveAccountIdByName(txMerged.to_account_name as string)) ?? null;
        }

        // #150 延迟附件 GC（对齐上游 projection._upsert_tx + schedule_attachment_gc）：
        // known = 既有 pending 挂起 ∪ 旧附件条目 (cloudFileId → 本地文件名)；
        // removed = known − 新附件引用。上传中的草稿批次（存在无 cloudFileId 的条目，
        // 上传与 outbox 分批到达）→ 被移除的附件挂起 1 天再回收；完整批次 → 立即 GC。
        const knownHeld = new Map<string, Set<string>>();
        try {
          const prevPending = JSON.parse((existingTx?.pending_attachment_gc_json as string) || '{}') as Record<string, string[]>;
          if (prevPending && typeof prevPending === 'object') {
            for (const [fid, names] of Object.entries(prevPending)) {
              knownHeld.set(fid, new Set(Array.isArray(names) ? names : []));
            }
          }
        } catch { /* ignore */ }
        for (const [fid, names] of attachmentLocalNames((existingTx?.attachments_json as string) ?? null)) {
          const set = knownHeld.get(fid) ?? new Set<string>();
          for (const n of names) set.add(n);
          knownHeld.set(fid, set);
        }
        const newLocalNames = attachmentLocalNames(txMerged.attachments_json as string);
        const removedFids = [...knownHeld.keys()].filter(fid => !newLocalNames.has(fid));
        const incomingAttachments = Array.isArray((payload as any).attachments) ? (payload as any).attachments as Array<Record<string, unknown>> : [];
        const incompleteUpload = incomingAttachments.some(a => a && typeof a === 'object' && !a.cloudFileId);
        const holdFids = incompleteUpload ? removedFids : [];
        let attachmentGcAfter: string | null = null;
        if (holdFids.length > 0) {
          attachmentGcAfter = (existingTx?.attachment_gc_after as string) ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        }
        txMerged.pending_attachment_gc_json = holdFids.length > 0
          ? safeJsonStringify(Object.fromEntries(holdFids.slice().sort().map(fid => [fid, [...(knownHeld.get(fid) ?? [])].sort()])))
          : null;
        txMerged.attachment_gc_after = attachmentGcAfter;

        // 完整批次：被移除且未挂起的附件立即回收（对齐上游 commit 前 GC）
        if (!incompleteUpload) {
          for (const fileId of removedFids) {
            try {
              const attFile = await db.prepare(
                "SELECT storage_path, sha256 FROM attachment_files WHERE id = ? AND attachment_kind = 'transaction'"
              ).bind(fileId).first<{ storage_path: string | null; sha256: string | null }>();
              if (!attFile) continue;
              const stillReferenced = await isAttachmentStillReferenced({ db, fileId, sha256: attFile.sha256, scope: { userId } });
              if (stillReferenced) continue;
              if (attFile.storage_path) {
                await deleteFromStorage(db, { R2: r2 }, attFile.storage_path.replace(/^beecount\//, ''));
              }
              await db.prepare('DELETE FROM attachment_files WHERE id = ?').bind(fileId).run();
            } catch (gcErr) {
              serverLogger.info('src.routers.sync', '[SYNC] attachment gc skipped:', (gcErr as Error).message);
            }
          }
        }

        const txUpsertStmt = db
          .prepare(
            `INSERT OR REPLACE INTO read_tx_projection
             (ledger_id, sync_id, user_id, tx_type, amount, happened_at, note,
              category_sync_id, category_name, category_kind,
              account_sync_id, account_name,
              from_account_sync_id, from_account_name,
              to_account_sync_id, to_account_name,
              tags_csv, tag_sync_ids_json, attachments_json, tx_index,
              created_by_user_id, last_edited_by_user_id, source_change_id,
              currency_code, native_amount,
              exclude_from_stats, exclude_from_budget,
              pending_attachment_gc_json, attachment_gc_after)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            ledgerId,
            change.entity_sync_id,
            userId,
            txMerged.tx_type,
            txMerged.amount,
            txMerged.happened_at,
            txMerged.note,
            txMerged.category_sync_id,
            txMerged.category_name,
            txMerged.category_kind,
            txMerged.account_sync_id,
            txMerged.account_name,
            txMerged.from_account_sync_id,
            txMerged.from_account_name,
            txMerged.to_account_sync_id,
            txMerged.to_account_name,
            txMerged.tags_csv,
            txMerged.tag_sync_ids_json,
            txMerged.attachments_json,
            txMerged.tx_index,
            txMerged.created_by_user_id,
            txMerged.last_edited_by_user_id,
            change.change_id,
            txMerged.currency_code,
            txMerged.native_amount,
            txMerged.exclude_from_stats ? 1 : 0,
            txMerged.exclude_from_budget ? 1 : 0,
            txMerged.pending_attachment_gc_json,
            txMerged.attachment_gc_after,
          );
        if (ctx) {
          ctx.batchCollector.push(txUpsertStmt);
          // 批内可见性：同批同实体再变更时以本次合并结果为基线（等价逐条 SQL）
          ctx.existingTx.get(ledgerId)?.set(change.entity_sync_id, {
            ...txMerged,
            sync_id: change.entity_sync_id,
          });
        } else {
          await txUpsertStmt.run();
        }
      }
      break;
    }

    case 'account': {
      if (change.action === 'delete') {
        await db
          .prepare('DELETE FROM user_account_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .run();
      } else {
        // 只更新 payload 中提供的字段（与原版 exclude_unset 对齐），避免覆盖未传字段为 NULL
        const existing = await db
          .prepare('SELECT sync_id FROM user_account_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .first();
        
        // App 序列化为 camelCase（type/initialBalance/billingDay...），历史实现误读
        // snake_case 导致账户类型/余额/额度从未落库 —— 对齐上游 upsert_account 键名，
        // 同时保留 snake_case 兜底兼容。
        const ap = payload as Record<string, any>;
        const pick = (...keys: string[]): unknown => {
          for (const k of keys) if (ap[k] !== undefined) return ap[k];
          return undefined;
        };
        const normalizeRule = (raw: unknown): string | null =>
          raw === 'next_cycle' || raw === 'current_cycle' ? raw : null;
        const accountFields: Array<{ col: string; val: unknown }> = [];
        const vName = pick('name');
        if (vName !== undefined) accountFields.push({ col: 'name', val: vName });
        const vType = pick('account_type', 'type');
        if (vType !== undefined) accountFields.push({ col: 'account_type', val: vType });
        const vCurrency = pick('currency');
        if (vCurrency !== undefined) accountFields.push({ col: 'currency', val: vCurrency });
        const vInitial = pick('initial_balance', 'initialBalance');
        if (vInitial !== undefined) accountFields.push({ col: 'initial_balance', val: vInitial });
        const vNote = pick('note');
        if (vNote !== undefined) accountFields.push({ col: 'note', val: vNote });
        const vCredit = pick('credit_limit', 'creditLimit');
        if (vCredit !== undefined) accountFields.push({ col: 'credit_limit', val: vCredit });
        const vBillingDay = pick('billing_day', 'billingDay');
        if (vBillingDay !== undefined) accountFields.push({ col: 'billing_day', val: vBillingDay });
        const vDueDay = pick('payment_due_day', 'paymentDueDay');
        if (vDueDay !== undefined) accountFields.push({ col: 'payment_due_day', val: vDueDay });
        // #155：账单日归属偏好（值域防御：非法枚举落 NULL，对齐上游 _opt_billing_day_rule）
        const vRule = pick('billing_day_rule', 'billingDayRule');
        if (vRule !== undefined) {
          accountFields.push({ col: 'billing_day_rule', val: normalizeRule(vRule) });
        }
        const vBank = pick('bank_name', 'bankName');
        if (vBank !== undefined) accountFields.push({ col: 'bank_name', val: vBank });
        const vCard = pick('card_last_four', 'cardLastFour');
        if (vCard !== undefined) accountFields.push({ col: 'card_last_four', val: vCard });
        if ((payload as any).hidden !== undefined) accountFields.push({ col: 'hidden', val: (payload as any).hidden ? 1 : 0 });

        if (existing) {
          // UPDATE 只更新提供的字段
          if (accountFields.length > 0) {
            accountFields.push({ col: 'source_change_id', val: change.change_id });
            const sets = accountFields.map(f => `${f.col} = ?`).join(', ');
            const vals = accountFields.map(f => f.val);
            vals.push(userId, change.entity_sync_id);
            await db
              .prepare(`UPDATE user_account_projection SET ${sets} WHERE user_id = ? AND sync_id = ?`)
              .bind(...vals)
              .run();
          }
        } else {
          // INSERT 需要所有字段，用默认值填充
          await db
            .prepare(
              `INSERT INTO user_account_projection
               (sync_id, user_id, name, account_type, currency, initial_balance,
                note, credit_limit, billing_day, payment_due_day, billing_day_rule,
                bank_name, card_last_four, hidden, source_change_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              change.entity_sync_id,
              userId,
              pick('name') ?? null,
              pick('account_type', 'type') ?? null,
              pick('currency') ?? null,
              pick('initial_balance', 'initialBalance') ?? 0,
              pick('note') ?? null,
              pick('credit_limit', 'creditLimit') ?? null,
              pick('billing_day', 'billingDay') ?? null,
              pick('payment_due_day', 'paymentDueDay') ?? null,
              normalizeRule(pick('billing_day_rule', 'billingDayRule')),
              pick('bank_name', 'bankName') ?? null,
              pick('card_last_four', 'cardLastFour') ?? null,
              (payload as any).hidden ?? 0,
              change.change_id,
            )
            .run();
        }
      }
      break;
    }

    case 'category': {
      if (change.action === 'delete') {
        await db
          .prepare('DELETE FROM user_category_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .run();
      } else {
        const existing = await db
          .prepare('SELECT sync_id FROM user_category_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .first();

        if (existing) {
          await db
            .prepare(
              `UPDATE user_category_projection SET
               name = ?, kind = ?, level = ?, sort_order = ?,
               icon = ?, icon_type = ?, custom_icon_path = ?,
               icon_cloud_file_id = ?, icon_cloud_sha256 = ?,
               parent_name = ?, source_change_id = ?
               WHERE user_id = ? AND sync_id = ?`
            )
            .bind(
              payload.name ?? null,
              payload.kind ?? null,
              payload.level ?? null,
              payload.sort_order ?? null,
              payload.icon ?? null,
              payload.icon_type ?? null,
              payload.custom_icon_path ?? null,
              payload.icon_cloud_file_id ?? null,
              payload.icon_cloud_sha256 ?? null,
              payload.parent_name ?? null,
              change.change_id,
              userId,
              change.entity_sync_id,
            )
            .run();
        } else {
          await db
            .prepare(
              `INSERT INTO user_category_projection
               (sync_id, user_id, name, kind, level, sort_order,
                icon, icon_type, custom_icon_path, icon_cloud_file_id, icon_cloud_sha256,
                parent_name, source_change_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              change.entity_sync_id,
              userId,
              payload.name ?? null,
              payload.kind ?? null,
              payload.level ?? null,
              payload.sort_order ?? null,
              payload.icon ?? null,
              payload.icon_type ?? null,
              payload.custom_icon_path ?? null,
              payload.icon_cloud_file_id ?? null,
              payload.icon_cloud_sha256 ?? null,
              payload.parent_name ?? null,
              change.change_id,
            )
            .run();
        }
      }
      break;
    }

    case 'tag': {
      if (change.action === 'delete') {
        await db
          .prepare('DELETE FROM user_tag_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .run();
      } else {
        const existing = await db
          .prepare('SELECT sync_id FROM user_tag_projection WHERE user_id = ? AND sync_id = ?')
          .bind(userId, change.entity_sync_id)
          .first();

        if (existing) {
          await db
            .prepare(
              `UPDATE user_tag_projection SET
               name = ?, color = ?, source_change_id = ?
               WHERE user_id = ? AND sync_id = ?`
            )
            .bind(
              payload.name ?? null,
              payload.color ?? null,
              change.change_id,
              userId,
              change.entity_sync_id,
            )
            .run();
        } else {
          await db
            .prepare(
              `INSERT INTO user_tag_projection
               (sync_id, user_id, name, color, source_change_id)
               VALUES (?, ?, ?, ?, ?)`
            )
            .bind(
              change.entity_sync_id,
              userId,
              payload.name ?? null,
              payload.color ?? null,
              change.change_id,
            )
            .run();
        }
      }
      break;
    }

    case 'budget': {
      if (change.action === 'delete') {
        await db.batch([
          db.prepare('DELETE FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?')
            .bind(ledgerId, change.entity_sync_id),
          db.prepare(
            `DELETE FROM sync_changes WHERE ledger_id = ? AND entity_type = 'budget' AND entity_sync_id = ? AND action != 'delete'`
          ).bind(ledgerId, change.entity_sync_id),
        ]);
      } else {
        // 合并已有行（与原版 _merge_from_spec 对齐）
        const existing = await db.prepare(
          'SELECT budget_type, category_sync_id, amount, period, start_day, enabled FROM read_budget_projection WHERE ledger_id = ? AND sync_id = ?'
        ).bind(ledgerId, change.entity_sync_id).first<{ budget_type: string; category_sync_id: string | null; amount: number; period: string; start_day: number; enabled: number }>();

        const merged = {
          budget_type: (payload as any).type ?? existing?.budget_type ?? 'total',
          category_sync_id: nullOr((payload as any).categoryId ?? existing?.category_sync_id),
          amount: (payload as any).amount ?? existing?.amount ?? 0,
          period: (payload as any).period ?? existing?.period ?? 'monthly',
          start_day: (payload as any).startDay ?? existing?.start_day ?? 1,
          enabled: (payload as any).enabled ?? (existing ? existing.enabled === 1 : true),
        };

        await db
          .prepare(
            `INSERT OR REPLACE INTO read_budget_projection
             (ledger_id, sync_id, user_id, budget_type, category_sync_id, amount,
              period, start_day, enabled, source_change_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            ledgerId,
            change.entity_sync_id,
            userId,
            merged.budget_type,
            merged.category_sync_id,
            merged.amount,
            merged.period,
            merged.start_day,
            merged.enabled ? 1 : 0,
            change.change_id,
          )
          .run();
      }
      break;
    }

    case 'attachment': {
      if (change.action === 'delete') {
        await db
          .prepare('DELETE FROM attachment_files WHERE id = ?')
          .bind(change.entity_sync_id)
          .run();
      }
      break;
    }
  }
}
