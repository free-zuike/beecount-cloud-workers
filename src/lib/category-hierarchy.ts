/**
 * Owner-scoped 分类层级工具（移植上游 src/routers/read/_category_hierarchy.py，#157）。
 *
 * 分类是 user-global 且归账本 owner 所有（共享账本里不是调用者）。所有读过滤
 * （include_children / direct_only）与一级分类（L1）汇总必须共用同一套逻辑，
 * 保证 transactions / CSV / 附件墙 / analytics / MCP 口径一致。
 */

export interface CategoryRow {
  sync_id: string | null;
  user_id?: string | null;
  name: string | null;
  kind: string | null;
  level: number | null;
  parent_name: string | null;
  parent_sync_id: string | null;
  sort_order?: number | null;
}

export interface OwnerCategoryHierarchy {
  rows: CategoryRow[];
  bySyncId: Map<string, CategoryRow>;
  byNameKind: Map<string, CategoryRow>;
  byName: Map<string, CategoryRow[]>;
  parentBySyncId: Map<string, CategoryRow>;
  childrenByParentSyncId: Map<string, CategoryRow[]>;
}

const nameKindKey = (name: string, kind: string): string => `${name}\u0000${kind}`;

export function buildOwnerHierarchy(rows: CategoryRow[]): OwnerCategoryHierarchy {
  const bySyncId = new Map<string, CategoryRow>();
  const byNameKind = new Map<string, CategoryRow>();
  const byName = new Map<string, CategoryRow[]>();
  const rootsByNameKind = new Map<string, CategoryRow[]>();

  for (const row of rows) {
    if (row.sync_id) bySyncId.set(row.sync_id, row);
    const name = (row.name ?? '').trim();
    const kind = (row.kind ?? '').trim();
    if (!name) continue;
    if (kind) {
      const key = nameKindKey(name, kind);
      if (!byNameKind.has(key)) byNameKind.set(key, row);
      if ((row.level || 1) === 1 && !(row.parent_sync_id ?? '').trim()) {
        const roots = rootsByNameKind.get(key) ?? [];
        roots.push(row);
        rootsByNameKind.set(key, roots);
      }
    }
    const list = byName.get(name) ?? [];
    list.push(row);
    byName.set(name, list);
  }

  const parentBySyncId = new Map<string, CategoryRow>();
  const childrenByParentSyncId = new Map<string, CategoryRow[]>();
  for (const row of rows) {
    if (!row.sync_id || row.level !== 2) continue;
    let parent: CategoryRow | null = null;
    const psid = (row.parent_sync_id ?? '').trim();
    if (psid && psid !== row.sync_id) {
      const candidate = bySyncId.get(psid);
      if (candidate && (candidate.level || 1) === 1 && candidate.kind === row.kind) {
        parent = candidate;
      }
    }
    if (!parent) {
      const pname = (row.parent_name ?? '').trim();
      const kind = (row.kind ?? '').trim();
      if (pname && kind) {
        const matches = (rootsByNameKind.get(nameKindKey(pname, kind)) ?? [])
          .filter((r) => r.sync_id !== row.sync_id);
        if (matches.length === 1) parent = matches[0];
      }
    }
    if (parent?.sync_id) {
      parentBySyncId.set(row.sync_id, parent);
      const children = childrenByParentSyncId.get(parent.sync_id) ?? [];
      children.push(row);
      childrenByParentSyncId.set(parent.sync_id, children);
    }
  }

  return { rows, bySyncId, byNameKind, byName, parentBySyncId, childrenByParentSyncId };
}

/** 按 owner 批量加载分类并构建层级索引（对齐上游 load_owner_hierarchies）。
 *  SELECT * 不依赖列清单：缺 parent_* 列的历史库/测试夹具按无父级处理。查询失败照常抛错。 */
export async function loadOwnerHierarchies(
  db: D1Database,
  ownerIds: Iterable<string | null | undefined>,
): Promise<Map<string, OwnerCategoryHierarchy>> {
  const unique = [...new Set([...ownerIds].filter((id): id is string => !!id))];
  const out = new Map<string, OwnerCategoryHierarchy>();
  if (unique.length === 0) return out;
  const placeholders = unique.map(() => '?').join(',');
  const rows = await db
    .prepare(`SELECT * FROM user_category_projection WHERE user_id IN (${placeholders})`)
    .bind(...unique)
    .all<CategoryRow & { user_id: string }>();
  const grouped = new Map<string, CategoryRow[]>();
  for (const row of rows.results) {
    const list = grouped.get(row.user_id) ?? [];
    list.push(row);
    grouped.set(row.user_id, list);
  }
  for (const ownerId of unique) out.set(ownerId, buildOwnerHierarchy(grouped.get(ownerId) ?? []));
  return out;
}

/** 交易行 → (分类, 父分类)；父分类仅在 L2 且父存在时非空。 */
export function resolveTxCategory(
  hierarchy: OwnerCategoryHierarchy | null | undefined,
  input: { categorySyncId?: string | null; categoryName?: string | null; categoryKind?: string | null },
): { category: CategoryRow | null; parent: CategoryRow | null } {
  if (!hierarchy) return { category: null, parent: null };
  let cat: CategoryRow | null = null;
  const sid = (input.categorySyncId ?? '').trim();
  if (sid) {
    cat = hierarchy.bySyncId.get(sid) ?? null;
  } else {
    const name = (input.categoryName ?? '').trim();
    const kind = (input.categoryKind ?? '').trim();
    if (name && kind) cat = hierarchy.byNameKind.get(nameKindKey(name, kind)) ?? null;
    if (!cat && name) {
      const matches = hierarchy.byName.get(name) ?? [];
      if (matches.length === 1) cat = matches[0];
    }
  }
  if (!cat?.sync_id) return { category: cat, parent: null };
  return { category: cat, parent: hierarchy.parentBySyncId.get(cat.sync_id) ?? null };
}

/**
 * 展开请求的分类 ID（对齐上游 expand_category_sync_ids）：
 * - include_children 且非 direct_only 时，把每个 L1 分类的全部 L2 子分类并入；
 * - legacyPairs 仅在 `category_sync_id IS NULL` 的历史行上按 (name, kind) 兜底匹配。
 */
export function expandCategorySyncIds(
  hierarchies: Iterable<OwnerCategoryHierarchy>,
  categorySyncIds: Iterable<string | null | undefined>,
  opts: { includeChildren?: boolean; directOnly?: boolean } = {},
): { matchedSyncIds: Set<string>; legacyPairs: Array<[string, string]> } {
  const requested = [...categorySyncIds]
    .map((sid) => (sid ?? '').trim())
    .filter((sid) => sid.length > 0);
  const matchedSyncIds = new Set<string>(requested);
  // (name, kind) 取分类行原值（同上游，不做 strip），按内容去重后保持插入顺序
  const legacyPairs: Array<[string, string]> = [];
  const seenPairs = new Set<string>();
  const expand = (opts.includeChildren ?? true) && !(opts.directOnly ?? false);

  const addPair = (name: string | null, kind: string | null) => {
    if (!name || !kind) return;
    const key = nameKindKey(name, kind);
    if (seenPairs.has(key)) return;
    seenPairs.add(key);
    legacyPairs.push([name, kind]);
  };

  for (const h of hierarchies) {
    for (const sid of requested) {
      const cat = h.bySyncId.get(sid);
      if (!cat) continue;
      addPair(cat.name, cat.kind);
      if (expand) {
        for (const child of h.childrenByParentSyncId.get(sid) ?? []) {
          if (child.sync_id) matchedSyncIds.add(child.sync_id);
          addPair(child.name, child.kind);
        }
      }
    }
  }
  return { matchedSyncIds, legacyPairs };
}

/**
 * 生成 SQL WHERE 片段（对齐上游 build_category_filter_clause）。
 * 无匹配时返回 `0 = 1`。
 */
export function buildCategoryFilterSql(opts: {
  syncIdCol: string;
  nameCol: string;
  kindCol: string;
  matchedSyncIds: Set<string>;
  legacyPairs: Array<[string, string]>;
}): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  // 码点序（同 Python sorted），保证 SQL 绑定顺序确定
  const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const ids = [...opts.matchedSyncIds].sort(byCodePoint);
  if (ids.length > 0) {
    clauses.push(`${opts.syncIdCol} IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (opts.legacyPairs.length > 0) {
    const legacyClauses: string[] = [];
    for (const [name, kind] of [...opts.legacyPairs].sort((a, b) => byCodePoint(a[0], b[0]) || byCodePoint(a[1], b[1]))) {
      legacyClauses.push(`(${opts.nameCol} = ? AND ${opts.kindCol} = ?)`);
      params.push(name, kind);
    }
    clauses.push(`(${opts.syncIdCol} IS NULL AND (${legacyClauses.join(' OR ')}))`);
  }
  if (clauses.length === 0) return { sql: '0 = 1', params: [] };
  // 多子句必须整体加括号（同 SQLAlchemy or_）：调用方以 `AND <本片段>` 拼接，
  // 不加括号时 AND/OR 优先级会让历史行兜底分支漏出调用方的范围限制
  return { sql: clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`, params };
}

/**
 * workspace 跨账本分类过滤（对齐上游 workspace_category_filter_clause）：
 * 按每个 owner 的账本集合分别展开子分类；请求 ID 不在任何 owner 字典里时
 * 保留精确匹配（历史行为）。
 */
export function workspaceCategoryFilterSql(opts: {
  categorySyncId: string;
  ledgerIdsByOwner: Map<string | null, string[]>;
  hierarchies: Map<string, OwnerCategoryHierarchy>;
  includeChildren?: boolean;
  directOnly?: boolean;
  ledgerIdCol: string;
  syncIdCol: string;
  nameCol: string;
  kindCol: string;
}): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const [owner, ledgerIds] of opts.ledgerIdsByOwner) {
    if (!owner || ledgerIds.length === 0) continue;
    const hierarchy = opts.hierarchies.get(owner);
    if (!hierarchy?.bySyncId.has(opts.categorySyncId)) continue;
    const { matchedSyncIds, legacyPairs } = expandCategorySyncIds([hierarchy], [opts.categorySyncId], {
      includeChildren: opts.includeChildren,
      directOnly: opts.directOnly,
    });
    const filter = buildCategoryFilterSql({
      syncIdCol: opts.syncIdCol,
      nameCol: opts.nameCol,
      kindCol: opts.kindCol,
      matchedSyncIds,
      legacyPairs,
    });
    clauses.push(`(${opts.ledgerIdCol} IN (${ledgerIds.map(() => '?').join(',')}) AND ${filter.sql})`);
    params.push(...ledgerIds, ...filter.params);
  }
  if (clauses.length === 0) {
    return { sql: `${opts.syncIdCol} = ?`, params: [opts.categorySyncId] };
  }
  return { sql: clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`, params };
}
