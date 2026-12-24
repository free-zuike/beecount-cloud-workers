/**
 * CSV 导出辅助（表头 / 类型标签 / 字段转义）—— 对齐原版 Python workspace.py。
 * 实际端点是 /read/workspace/transactions.csv（workspace.ts）。
 */

// CSV 辅助（对齐原版 _csv_field / _sanitize_filename）
// ===========================

export function csvField(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s = String(value);
  if (s === '') return '';
  if (/[,"\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function sanitizeFilename(name: string | null, maxLen = 64): string {
  const safe = (name ?? '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim() || 'ledger';
  return safe.replace(/^[ .]+|[ .]+$/g, '').slice(0, maxLen) || 'ledger';
}

export function tagsList(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split(',').map(t => t.trim()).filter(Boolean);
}

export function attachmentNames(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const name = item.fileName || item.file_name || item.name || '';
      if (name) out.push(String(name));
    }
    return out;
  } catch {
    return [];
  }
}

export function normalizeLang(lang: string | null): string {
  if (!lang) return 'en';
  const s = lang.trim().toLowerCase().replace(/_/g, '-');
  if (s.startsWith('zh-tw') || ['zh-hant', 'zh-hk', 'zh-mo'].includes(s)) return 'zh-TW';
  if (s.startsWith('zh')) return 'zh-CN';
  return 'en';
}

// ===========================
// 多语言表头 / 类型标签（对齐原版 _CSV_HEADERS_BY_LANG）
// ===========================

export const CSV_HEADERS: Record<string, string[]> = {
  'zh-CN': ['类型', '分类', '二级分类', '金额', '币种', '账户', '转出账户', '转入账户', '备注', '时间', '标签', '附件'],
  'zh-TW': ['類型', '分類', '二級分類', '金額', '幣種', '帳戶', '轉出帳戶', '轉入帳戶', '備註', '時間', '標籤', '附件'],
  'en':    ['Type', 'Category', 'Subcategory', 'Amount', 'Currency', 'Account', 'From Account', 'To Account', 'Note', 'Time', 'Tags', 'Attachments'],
};

export const TX_TYPE_LABELS: Record<string, Record<string, string>> = {
  'zh-CN': { income: '收入', expense: '支出', transfer: '转账' },
  'zh-TW': { income: '收入', expense: '支出', transfer: '轉帳' },
  'en':    { income: 'Income', expense: 'Expense', transfer: 'Transfer' },
};

// ===========================
