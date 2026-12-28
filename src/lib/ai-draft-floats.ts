/**
 * AI 解析草稿（tx_drafts）的 Python float 文本对齐。
 *
 * 上游 _normalize_drafts 把每笔草稿的 amount 强制成 `float(abs(amt))`，所以
 * 整数值金额也会序列化成 `38.0`；本 helper 在 REST（中间件补充规则）与
 * MCP self-call 结果（file_tools / parse_and_create_from_text）上补 pyFloat 标记。
 */
import { pyFloat } from './py-repr';

export function tagAiDraftAmounts(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const drafts = (result as Record<string, unknown>).tx_drafts;
  if (!Array.isArray(drafts)) return false;
  let changed = false;
  for (const draft of drafts) {
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) continue;
    const d = draft as Record<string, unknown>;
    if (typeof d.amount === 'number') {
      d.amount = pyFloat(d.amount);
      changed = true;
    }
  }
  return changed;
}

/** 返回浅拷贝后的结果，仅替换 tx_drafts[].amount 为 float 标记（不修改 self-call 原对象）。 */
export function withAiDraftFloats<T>(result: T): T {
  if (!result || typeof result !== 'object') return result;
  const root = { ...(result as Record<string, unknown>) };
  const drafts = root.tx_drafts;
  if (Array.isArray(drafts)) {
    root.tx_drafts = drafts.map((draft) => {
      if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return draft;
      const copy = { ...(draft as Record<string, unknown>) };
      if (typeof copy.amount === 'number') copy.amount = pyFloat(copy.amount);
      return copy;
    });
  }
  return root as T;
}
