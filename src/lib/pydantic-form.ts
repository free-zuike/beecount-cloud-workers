/**
 * FastAPI multipart/form-data 字段校验辅助（Form/File 字段）。
 *
 * FastAPI/Pydantic 的 multipart 错误同样使用 422 validation[]：
 * - 缺失必填字段：missing + input null；
 * - str 字段收到 UploadFile：string_type，input 为 Starlette UploadFile 的 repr 字符串；
 * - UploadFile 字段收到普通字符串：value_error，ctx.error 为异常文本；
 * - Form int 字段：空字符串视为未提供，其余按 Pydantic 宽松 int 解析。
 */
import { validationError } from './http-error';

export interface FormIssue {
  type: string;
  loc: Array<string | number>;
  msg: string;
  input?: unknown;
  ctx?: Record<string, unknown>;
}

export function uploadFileRepr(fieldName: string, file: any): string {
  const fileName = typeof file?.name === 'string' ? file.name : '';
  const size = typeof file?.size === 'number' ? file.size : 0;
  const contentType = typeof file?.type === 'string' ? file.type : '';
  const headers = `{'content-disposition': 'form-data; name="${fieldName}"; filename="${fileName}"'`
    + (contentType ? `, 'content-type': '${contentType}'` : '')
    + '}';
  return `UploadFile(filename='${fileName}', size=${size}, headers=Headers(${headers}))`;
}

export function formStringValue(
  raw: unknown, fieldName: string, required: boolean,
): { value: string | null; issues: FormIssue[] } {
  if (raw === null || raw === undefined) {
    if (required) {
      return {
        value: null,
        issues: [{ type: 'missing', loc: ['body', fieldName], msg: 'Field required', input: null }],
      };
    }
    return { value: null, issues: [] };
  }
  if (typeof raw === 'string') return { value: raw, issues: [] };
  return {
    value: null,
    issues: [{
      type: 'string_type', loc: ['body', fieldName],
      msg: 'Input should be a valid string', input: uploadFileRepr(fieldName, raw),
    }],
  };
}

export function formFileValue(
  raw: unknown, fieldName: string,
): { value: File | null; issues: FormIssue[] } {
  if (raw === null || raw === undefined) {
    return {
      value: null,
      issues: [{ type: 'missing', loc: ['body', fieldName], msg: 'Field required', input: null }],
    };
  }
  if (typeof raw === 'string') {
    if (raw === '') {
      return {
        value: null,
        issues: [{ type: 'missing', loc: ['body', fieldName], msg: 'Field required', input: null }],
      };
    }
    return {
      value: null,
      issues: [{
        type: 'value_error', loc: ['body', fieldName],
        msg: "Value error, Expected UploadFile, received: <class 'str'>",
        input: raw,
        ctx: { error: "Expected UploadFile, received: <class 'str'>" },
      }],
    };
  }
  const file = raw as File;
  if (typeof file.name === 'string' && file.name === '') {
    return {
      value: null,
      issues: [{ type: 'missing', loc: ['body', fieldName], msg: 'Field required', input: null }],
    };
  }
  return { value: file, issues: [] };
}

export function formIntValue(
  raw: unknown, fieldName: string,
): { value: number | null; issues: FormIssue[] } {
  if (raw === null || raw === undefined) return { value: null, issues: [] };
  if (typeof raw === 'string') {
    if (raw === '') return { value: null, issues: [] };
    const trimmed = raw.trim().replace(/_/g, '');
    const m = /^([+-]?\d+)(?:\.0+)?$/.exec(trimmed);
    if (!m) {
      return {
        value: null,
        issues: [{
          type: 'int_parsing', loc: ['body', fieldName],
          msg: 'Input should be a valid integer, unable to parse string as an integer',
          input: raw,
        }],
      };
    }
    const n = Number(m[1]);
    if (!Number.isFinite(n)) {
      return { value: null, issues: [] };
    }
    return { value: n, issues: [] };
  }
  return {
    value: null,
    issues: [{
      type: 'int_type', loc: ['body', fieldName],
      msg: 'Input should be a valid integer', input: uploadFileRepr(fieldName, raw),
    }],
  };
}

export async function readFormDataSafe(
  c: any,
): Promise<{ formData: FormData; error?: string }> {
  try {
    return { formData: await c.req.formData() };
  } catch {
    const ct = (c.req.header('content-type') || '').toLowerCase();
    if (ct.startsWith('multipart/form-data')) {
      if (!ct.includes('boundary=')) {
        return { formData: new FormData(), error: 'Missing boundary in multipart.' };
      }
      return { formData: new FormData(), error: 'Invalid multipart data.' };
    }
    return { formData: new FormData() };
  }
}

export function formValidationError(c: any, issues: FormIssue[]): Response {
  return validationError(c, issues);
}
