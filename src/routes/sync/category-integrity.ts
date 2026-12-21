/**
 * 分类同步完整性校验与合并（对齐上游 src/sync_applier.py issue #126 / TNT merged #171）。
 *
 * 校验在 sync/push 的幂等回放、删除冲突、LWW 与 legacy replay 判定之后、写入
 * SyncChange 之前执行；apply 侧复用同一套 merge + validate 兜底。
 */
import { ensureMaterialCategoryIcon } from '../../services/category_icon';

export type CategoryProjectionRow = {
  sync_id: string;
  user_id?: string;
  name: string | null;
  kind: string | null;
  level: number | null;
  sort_order: number | null;
  icon: string | null;
  icon_type: string | null;
  custom_icon_path: string | null;
  icon_cloud_file_id: string | null;
  icon_cloud_sha256: string | null;
  parent_name: string | null;
  parent_sync_id: string | null;
  source_change_id?: number | null;
};

const VALID_CATEGORY_KINDS = new Set(['expense', 'income', 'transfer']);

export class CategoryIntegrityError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'CategoryIntegrityError';
    this.reason = reason;
  }
}

/** 预载当前用户的全部分类投影行，供批内合并/父级/子分类校验模拟数据库可见性。 */
export async function loadCategoryState(
  db: D1Database,
  userId: string,
): Promise<Map<string, CategoryProjectionRow>> {
  const state = new Map<string, CategoryProjectionRow>();
  const rows = await db
    .prepare('SELECT * FROM user_category_projection WHERE user_id = ?')
    .bind(userId)
    .all<CategoryProjectionRow>();
  for (const row of rows.results ?? []) state.set(row.sync_id, row);
  return state;
}

/** 对齐上游 merge_with_existing_user：补齐缺失字段，并支持老客户端仅带 parentName 的挪动。 */
export function mergeCategoryWithExisting(
  payload: Record<string, unknown>,
  existingRow: CategoryProjectionRow | null,
  state: Map<string, CategoryProjectionRow>,
  syncId: string,
): Record<string, unknown> {
  if (!existingRow) return { ...payload };
  const merged: Record<string, unknown> = {
    syncId: existingRow.sync_id,
    name: existingRow.name,
    kind: existingRow.kind,
    level: existingRow.level,
    sortOrder: existingRow.sort_order,
    icon: existingRow.icon,
    iconType: existingRow.icon_type,
    customIconPath: existingRow.custom_icon_path,
    iconCloudFileId: existingRow.icon_cloud_file_id,
    iconCloudSha256: existingRow.icon_cloud_sha256,
    parentName: existingRow.parent_name,
    parentSyncId: existingRow.parent_sync_id,
  };
  // 对齐 _merge_from_spec：payload 中非 None 的字段覆盖现有值（None 不覆盖）。
  for (const [key, value] of Object.entries(payload)) {
    if (value !== null && value !== undefined) merged[key] = value;
  }
  if (merged.level === 1) {
    merged.parentSyncId = '';
    merged.parentName = '';
  } else if (!('parentSyncId' in payload) && 'parentName' in payload) {
    const parentName = String(payload.parentName ?? '').trim();
    if (parentName) {
      const mergedKind = (merged.kind as string | null | undefined) ?? null;
      const parents = [...state.values()].filter((row) =>
        row.sync_id !== syncId
        && row.name === parentName
        && (row.kind ?? null) === mergedKind
        && (row.level ?? 1) === 1,
      );
      if (parents.length === 1) merged.parentSyncId = parents[0].sync_id;
    } else if (payload.parentName !== null && payload.parentName !== undefined && merged.level === 1) {
      merged.parentSyncId = '';
    }
  }
  return merged;
}

/** Python int() 语义的 level 解析（None/"" -> 1；bool 拒绝；浮点截断；数字字符串可解析）。 */
function parseLevel(levelRaw: unknown): number {
  if (levelRaw === null || levelRaw === undefined || levelRaw === '') return 1;
  if (typeof levelRaw === 'boolean') throw new CategoryIntegrityError('invalid_category_level');
  let level: number;
  if (typeof levelRaw === 'number') {
    if (!Number.isFinite(levelRaw)) throw new CategoryIntegrityError('invalid_category_level');
    level = Math.trunc(levelRaw);
  } else if (typeof levelRaw === 'string') {
    const text = levelRaw.trim();
    if (!/^[+-]?\d+$/.test(text)) throw new CategoryIntegrityError('invalid_category_level');
    level = parseInt(text, 10);
  } else {
    throw new CategoryIntegrityError('invalid_category_level');
  }
  if (level !== 1 && level !== 2) throw new CategoryIntegrityError('invalid_category_level');
  return level;
}

function nullableStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text : null;
}

/** 对齐上游 validate_category_upsert_payload（TNT merged #171 版本）。 */
export function validateCategoryUpsertPayload(
  state: Map<string, CategoryProjectionRow>,
  userId: string,
  syncId: string,
  merged: Record<string, unknown>,
): Record<string, unknown> {
  void userId;
  const name = merged.name;
  if (typeof name !== 'string' || !name.trim()) {
    throw new CategoryIntegrityError('invalid_category_name');
  }
  const out: Record<string, unknown> = { ...merged, name: name.trim() };

  const kindRaw = out.kind;
  const kind = typeof kindRaw === 'string' ? kindRaw.trim() : '';
  if (!VALID_CATEGORY_KINDS.has(kind)) {
    throw new CategoryIntegrityError('invalid_category_kind');
  }
  out.kind = kind;

  const level = parseLevel(out.level);

  const parentSyncId = typeof out.parentSyncId === 'string' ? out.parentSyncId.trim() : '';
  const parentName = typeof out.parentName === 'string' ? out.parentName.trim() : '';

  const existingRow = state.get(syncId) ?? null;
  if (existingRow) {
    const hasChildren = [...state.values()].some((row) => {
      if (row.sync_id === syncId) return false;
      if (row.parent_sync_id === syncId) return true;
      if (!existingRow.name) return false;
      const childParentId = row.parent_sync_id;
      const parentIdIsNull = childParentId === null || childParentId === undefined
        || childParentId.trim() === '';
      return parentIdIsNull
        && row.parent_name === existingRow.name
        && (row.kind ?? null) === (existingRow.kind ?? null);
    });
    if (hasChildren && (
      level === 2
      || Boolean(parentSyncId)
      || Boolean(parentName)
      || (existingRow.kind !== null && existingRow.kind !== undefined && kind !== existingRow.kind)
    )) {
      throw new CategoryIntegrityError('invalid_category_parent');
    }
  }

  if (level === 1) {
    if (parentSyncId || parentName) {
      throw new CategoryIntegrityError('invalid_category_parent');
    }
    return out;
  }

  const isRootParent = (row: CategoryProjectionRow): boolean => (
    row.sync_id !== syncId
    && (row.kind ?? null) === kind
    && (row.level ?? 1) === 1
    && (row.parent_sync_id === null || row.parent_sync_id === undefined || row.parent_sync_id.trim() === '')
    && (row.parent_name === null || row.parent_name === undefined || row.parent_name.trim() === '')
  );

  let parent: CategoryProjectionRow | null = null;
  if (parentSyncId) {
    parent = [...state.values()].find((row) => isRootParent(row) && row.sync_id === parentSyncId) ?? null;
  } else if (parentName) {
    const parents = [...state.values()].filter((row) => isRootParent(row) && row.name === parentName);
    if (parents.length === 1) parent = parents[0];
    else if (parents.length > 1) return out;
  }

  if (!parent) throw new CategoryIntegrityError('invalid_category_parent');
  return { ...out, parentSyncId: parent.sync_id, parentName: parent.name };
}

/** 将校验/规范化后的 camelCase payload 转成投影行，用于更新批内可见的 categoryState。 */
export function categoryRowFromMerged(
  merged: Record<string, unknown>,
  syncId: string,
  userId: string,
): CategoryProjectionRow {
  const normalizedForIcon = ensureMaterialCategoryIcon(merged);
  let level: number | null = null;
  const levelRaw = merged.level;
  if (levelRaw !== null && levelRaw !== undefined && levelRaw !== '') {
    if (typeof levelRaw === 'number' && Number.isFinite(levelRaw)) level = Math.trunc(levelRaw);
    else if (typeof levelRaw === 'string' && /^[+-]?\d+$/.test(levelRaw.trim())) {
      level = parseInt(levelRaw.trim(), 10);
    }
  }
  const parsedSort = merged.sortOrder === null || merged.sortOrder === undefined
    ? null
    : Number(merged.sortOrder);
  return {
    sync_id: syncId,
    user_id: userId,
    name: nullableStr(normalizedForIcon.name),
    kind: nullableStr(normalizedForIcon.kind),
    level,
    sort_order: parsedSort !== null && Number.isFinite(parsedSort) ? Math.trunc(parsedSort) : null,
    icon: nullableStr(normalizedForIcon.icon),
    icon_type: nullableStr(normalizedForIcon.iconType),
    custom_icon_path: nullableStr(normalizedForIcon.customIconPath),
    icon_cloud_file_id: nullableStr(normalizedForIcon.iconCloudFileId),
    icon_cloud_sha256: nullableStr(normalizedForIcon.iconCloudSha256),
    parent_name: nullableStr(normalizedForIcon.parentName),
    parent_sync_id: nullableStr(normalizedForIcon.parentSyncId),
  };
}
