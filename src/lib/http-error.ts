import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { getRequestId } from '../lib/request-id';

// 对齐原版 src/error_handling.py 的业务错误 envelope：
//   {"error": {"code", "message", "request_id"}, "detail": message}
// code 先按 detail 关键字规则解析，未命中再按 HTTP 状态码映射，兜底 INTERNAL_ERROR。
// 原版未知路由（FastAPI 路由层 404）不走此 envelope，见 index.ts 的 notFound 处理。

const DETAIL_ERROR_CODE_RULES: ReadonlyArray<readonly [string, string]> = [
  ['invalid token', 'AUTH_INVALID_TOKEN'],
  ['insufficient scope', 'AUTH_INSUFFICIENT_SCOPE'],
  ['invalid credentials', 'AUTH_INVALID_CREDENTIALS'],
  ['email already exists', 'AUTH_EMAIL_EXISTS'],
  ['user email exists', 'USER_EMAIL_EXISTS'],
  ['user password too short', 'USER_PASSWORD_TOO_SHORT'],
  ['cannot delete current admin user', 'ADMIN_USER_DELETE_SELF_FORBIDDEN'],
  ['cannot delete last enabled admin user', 'ADMIN_USER_DELETE_LAST_ADMIN_FORBIDDEN'],
  ['ledger not found', 'LEDGER_NOT_FOUND'],
  ['ledger already exists', 'LEDGER_ALREADY_EXISTS'],
  ['ledger name is required', 'WRITE_VALIDATION_FAILED'],
  ['viewer cannot push changes', 'SYNC_VIEWER_WRITE_FORBIDDEN'],
  ['no write access to ledger', 'SYNC_LEDGER_WRITE_FORBIDDEN'],
  ['write conflict', 'WRITE_CONFLICT'],
  ['write validation failed', 'WRITE_VALIDATION_FAILED'],
  ['write role forbidden', 'WRITE_ROLE_FORBIDDEN'],
  ['entity not found', 'ENTITY_NOT_FOUND'],
  ['idempotency key reused with different payload', 'IDEMPOTENCY_KEY_REUSED'],
  ['backup file is empty', 'BACKUP_FILE_EMPTY'],
  ['backup upload too large', 'BACKUP_UPLOAD_TOO_LARGE'],
  ['backup metadata must be valid json', 'BACKUP_METADATA_INVALID'],
  ['backup metadata must be a json object', 'BACKUP_METADATA_INVALID'],
  ['snapshot content is not valid json', 'BACKUP_SNAPSHOT_INVALID'],
  ['snapshot content must be a json object', 'BACKUP_SNAPSHOT_INVALID'],
  ['invalid device', 'DEVICE_INVALID'],
  ['too many requests', 'RATE_LIMITED'],
  ['refresh token expired', 'AUTH_REFRESH_EXPIRED'],
  ['admin required', 'ADMIN_FORBIDDEN'],
  ['attachment upload too large', 'ATTACHMENT_UPLOAD_TOO_LARGE'],
  ['attachment file is empty', 'ATTACHMENT_FILE_EMPTY'],
  ['attachment access forbidden', 'ATTACHMENT_ACCESS_FORBIDDEN'],
  ['attachment write forbidden', 'ATTACHMENT_WRITE_FORBIDDEN'],
  ['attachment not found', 'ATTACHMENT_NOT_FOUND'],
  ['attachment file missing', 'ATTACHMENT_FILE_MISSING'],
  ['profile avatar upload too large', 'PROFILE_AVATAR_UPLOAD_TOO_LARGE'],
  ['profile avatar file is empty', 'PROFILE_AVATAR_FILE_EMPTY'],
  ['profile avatar format invalid', 'PROFILE_AVATAR_FORMAT_INVALID'],
  ['profile avatar not found', 'PROFILE_AVATAR_NOT_FOUND'],
];

const STATUS_ERROR_CODE_MAP: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'VALIDATION_ERROR',
  426: 'APP_UPGRADE_REQUIRED',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
};

export function resolveErrorCode(statusCode: number, detail: string): string {
  const normalized = detail.trim().toLowerCase();
  for (const [token, code] of DETAIL_ERROR_CODE_RULES) {
    if (normalized.includes(token)) return code;
  }
  return STATUS_ERROR_CODE_MAP[statusCode] ?? 'INTERNAL_ERROR';
}

export function httpErrorPayload(statusCode: number, message: string, requestId: string) {
  return {
    error: {
      code: resolveErrorCode(statusCode, message),
      message,
      request_id: requestId,
    },
    detail: message,
  };
}

export function httpError(
  c: Context,
  statusCode: ContentfulStatusCode,
  message: string,
  headers?: Record<string, string>,
) {
  const res = c.json(httpErrorPayload(statusCode, message, getRequestId(c)), statusCode);
  if (headers) {
    for (const [key, value] of Object.entries(headers)) res.headers.set(key, value);
  }
  return res;
}

// 对齐原版 RequestValidationError 的 422 envelope（_validation_exception_handler）：
// {"error": {"code": "VALIDATION_ERROR", "message": "Request validation failed", ...},
//  "detail": "Request validation failed", "validation": [pydantic 错误数组]}
export function validationError(
  c: Context,
  issues: Array<{ type: string; loc: Array<string | number>; msg: string; input?: unknown; ctx?: Record<string, unknown>; url?: string }>,
) {
  const requestId = getRequestId(c);
  return c.json({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      request_id: requestId,
    },
    detail: 'Request validation failed',
    validation: issues,
  }, 422);
}
