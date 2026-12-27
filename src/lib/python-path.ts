/**
 * 复刻 ASGI 服务器（uvicorn）与上游 serve_spa 的路径处理语义。
 *
 * - uvicorn：`scope["path"] = unquote(raw_path)`，即 Starlette 路由匹配用的是
 *   percent-decode 之后的路径（`%2F` 也会变成真正的分隔符）。
 * - serve_spa：`full_path` 是去掉前导 `/` 的解码路径；`(_static_dir / full_path).resolve()`
 *   之后必须仍在静态根内（POSIX 语义：`//`、`./` 折叠，`..` 弹栈，前导 `/` 视为绝对路径）。
 */

const UTF8_LENIENT = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/**
 * 等价于 Python `urllib.parse.unquote`（errors="replace"）：
 * 连续的合法 `%XX` 作为一组按 UTF-8 解码，非法 UTF-8 字节替换为 U+FFFD；
 * 非法转义（如 `%ZZ`）原样保留。
 */
export function pythonUnquote(s: string): string {
  if (!s.includes('%')) return s;
  return s.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
    }
    return UTF8_LENIENT.decode(bytes);
  });
}

/**
 * 从 URL 字符串截取原始路径（不做 WHATWG URL 的点段规范化——uvicorn 收到的
 * 请求目标原样保留 `..` / `.` / `//`）。
 */
export function rawPathFromUrl(url: string): string {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd < 0) return url;
  const pathStart = url.indexOf('/', schemeEnd + 3);
  if (pathStart < 0) return '/';
  let end = url.length;
  const q = url.indexOf('?', pathStart);
  const h = url.indexOf('#', pathStart);
  if (q >= 0 && q < end) end = q;
  if (h >= 0 && h < end) end = h;
  return url.slice(pathStart, end);
}

/** 请求路径（percent-decode 后，不带查询串），等价于 ASGI scope["path"]。 */
export function decodedRequestPath(url: string): string {
  return pythonUnquote(rawPathFromUrl(url));
}

/**
 * 模拟 `Path(static_root) / full_path` 再 `resolve()`：
 * 返回相对静态根的 POSIX 段列表；越出静态根 / 绝对路径 / 含 NUL 时返回 null。
 */
export function resolveInsideStaticRoot(fullPath: string): string[] | null {
  if (fullPath.startsWith('/')) return null; // 绝对路径：pathlib 会丢弃左侧的静态根
  if (fullPath.includes('\0')) return null; // resolve() 对 NUL 抛 ValueError → 上游按越界处理
  const stack: string[] = [];
  for (const seg of fullPath.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return stack;
}

/** 把解码后的段列表重新编码成可交给 ASSETS 绑定的路径（`/a/b`，空栈为 `/`）。 */
export function encodeStaticPath(segments: string[]): string {
  if (segments.length === 0) return '/';
  return `/${segments.map((s) => encodeURIComponent(s)).join('/')}`;
}
