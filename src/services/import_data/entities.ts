/**
 * 导入执行阶段的缺失实体收集（对齐上游 routers/import_data/endpoints.py）。
 *
 * 顺序与上游一致：账户按出现顺序、分类父级先于子级、标签 auto_tags 优先。
 * 这些函数只做纯收集；真正写投影/SyncChange 在路由执行流中完成。
 */
import type { ImportTransaction } from './schema';

export type ImportCategoryKind = 'expense' | 'income' | 'transfer';

export interface NewCategorySpec {
  name: string;
  kind: ImportCategoryKind;
  parentName: string | null;
}

export function categoryEntityKey(name: string, kind: string): string {
  return `${name}\u0000${kind}`;
}

export function collectNewAccounts(
  txs: ImportTransaction[],
  existing: Set<string>,
): string[] {
  const seen: string[] = [];
  const seenSet = new Set<string>();
  for (const tx of txs) {
    for (const name of [tx.accountName, tx.fromAccountName, tx.toAccountName]) {
      if (!name) continue;
      if (existing.has(name) || seenSet.has(name)) continue;
      seen.push(name);
      seenSet.add(name);
    }
  }
  return seen;
}

/** 返回需要创建的分类；parent 一定排在 child 之前（对齐上游
 * `_collect_new_categories`）。 */
export function collectNewCategories(
  txs: ImportTransaction[],
  existingKeys: Set<string>,
): NewCategorySpec[] {
  const parents: NewCategorySpec[] = [];
  const children: NewCategorySpec[] = [];
  const seen = new Set<string>();
  for (const tx of txs) {
    if (tx.txType === 'transfer') continue;
    const kind = tx.txType;
    if (tx.parentCategoryName) {
      const key = categoryEntityKey(tx.parentCategoryName, kind);
      if (!existingKeys.has(key) && !seen.has(key)) {
        parents.push({ name: tx.parentCategoryName, kind, parentName: null });
        seen.add(key);
      }
    }
    if (tx.categoryName) {
      const key = categoryEntityKey(tx.categoryName, kind);
      if (!existingKeys.has(key) && !seen.has(key)) {
        if (tx.parentCategoryName) {
          children.push({ name: tx.categoryName, kind, parentName: tx.parentCategoryName });
        } else {
          parents.push({ name: tx.categoryName, kind, parentName: null });
        }
        seen.add(key);
      }
    }
  }
  return [...parents, ...children];
}

export function collectNewTags(
  txs: ImportTransaction[],
  autoTags: string[],
  existing: Set<string>,
): string[] {
  const seen: string[] = [];
  const seenSet = new Set<string>();
  const sources: string[][] = [autoTags, ...txs.map((tx) => tx.tagNames)];
  for (const source of sources) {
    for (const name of source) {
      if (!name || existing.has(name) || seenSet.has(name)) continue;
      seen.push(name);
      seenSet.add(name);
    }
  }
  return seen;
}
