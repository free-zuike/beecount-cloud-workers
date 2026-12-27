/**
 * 对齐上游 src/ledger_access.py `require_accessible_ledger_by_external_id` 的拒绝计数指标：
 * 账本存在（任意 owner）但当前用户无权访问（非成员 / 角色不足）时，
 * `beecount_shared_ledger_access_denied_total{reason="role"|"not_member"}` 加 1；
 * 账本根本不存在时不计（区分真实"被拒"与普通 404）。
 * 观测失败静默，不影响业务响应。
 */
import { incLabeledMetric } from './metrics';

export async function noteLedgerAccessDenied(
  db: D1Database,
  ledgerExternalId: string,
  roleFiltered: boolean,
): Promise<void> {
  try {
    const exists = await db
      .prepare('SELECT id FROM ledgers WHERE external_id = ? LIMIT 1')
      .bind(ledgerExternalId)
      .first<{ id: string }>();
    if (exists) {
      incLabeledMetric('beecount_shared_ledger_access_denied_total', {
        reason: roleFiltered ? 'role' : 'not_member',
      });
    }
  } catch {
    /* 观测失败不影响业务 */
  }
}
