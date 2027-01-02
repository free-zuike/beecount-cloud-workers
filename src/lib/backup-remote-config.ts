/**
 * backup_remotes.config_summary 的解析工具（对齐上游 rclone_config / admin_backup）。
 *
 * 当前存储格式（POST/PATCH /admin/backup/remotes）：
 *   { 非敏感字段（明文）, 敏感字段占位 '******', _secrets: { 敏感字段明文, age_passphrase } }
 * 老格式（1.13.x 之前或旧数据）：敏感字段直接以明文存在顶层、没有 `_secrets`。
 *
 * 需要真正使用远端凭证的消费方（/remotes/:id/test、备份调度/run-now、恢复下载、
 * storage-adapter 上传附件、alias 解析）必须把 `_secrets` 合并回顶层，否则会拿
 * '******' 当密码用（新建远端测试/备份必失败；预览实测 2027-01）。
 */

/** 解析 config_summary JSON，兼容老的非 JSON 格式（{key:value,key2:value2}）。 */
export function safeParseRemoteConfigSummary(summary: string | null | undefined): Record<string, any> {
  if (!summary) return {};
  try {
    const parsed = JSON.parse(summary);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // 兼容旧格式：{key:value,key2:value2} → {"key":"value","key2":"value2"}
    try {
      const inner = String(summary).replace(/^\{|\}$/g, '');
      const pairs = inner.split(',');
      const obj: Record<string, string> = {};
      for (const pair of pairs) {
        const colonIdx = pair.indexOf(':');
        if (colonIdx > 0) {
          const key = pair.slice(0, colonIdx).trim();
          const val = pair.slice(colonIdx + 1).trim();
          obj[key] = val;
        }
      }
      return obj;
    } catch {
      return {};
    }
  }
}

/** 解析并合并 `_secrets` 中的敏感字段到顶层，返回可直接用于连接远端的扁平配置。 */
export function parseRemoteConfigWithSecrets(summary: string | null | undefined): Record<string, any> {
  const cfg = safeParseRemoteConfigSummary(summary);
  const rawSecrets = cfg._secrets;
  if (rawSecrets && typeof rawSecrets === 'object' && !Array.isArray(rawSecrets)) {
    for (const [k, v] of Object.entries(rawSecrets as Record<string, unknown>)) {
      if (v !== undefined && v !== null) cfg[k] = v;
    }
  }
  delete cfg._secrets;
  return cfg;
}
