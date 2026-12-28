import { randomUUID } from 'crypto';

const JWT_ALG = 'HS256';
// 对齐原版 passlib pbkdf2_sha256 默认 rounds（passlib 1.7: 29000）
const PBKDF2_ITERATIONS = 29000;
// 对齐原版 passlib 默认 salt 长度（16 字节）
const SALT_BYTES = 16;

/** passlib ab64 编码：标准 base64 `+` → `.`，无 padding。 */
function ab64Encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary)
    .replace(/\+/g, '.')
    .replace(/=+$/, '');
}

/** passlib ab64 解码：`.` → `+`，补 padding 后标准 base64 解码。 */
function ab64Decode(str: string): Uint8Array | null {
  try {
    const base64 = str.replace(/\./g, '+');
    let padded = base64;
    while (padded.length % 4) padded += '=';
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function pbkdf2Sha256(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const derivedBits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    keyMaterial, 256
  );
  return new Uint8Array(derivedBits);
}

/** 恒定时比较，防时序攻击。Web Crypto 的 SubtleCrypto 没有 timingSafeEqual
 * （那是 Node crypto 模块专属），Workers 运行时调用会抛错，这里手动实现：
 * 先比长度，再做逐字节 XOR 累积，耗时与内容无关。 */
function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function verifyPbkdf2Sha256(hash: string, password: string): Promise<boolean> {
  const parts = hash.split('$');
  if (parts.length !== 5 || parts[1] !== 'pbkdf2-sha256') return false;
  const iterations = parseInt(parts[2], 10);
  if (!Number.isFinite(iterations) || iterations <= 0) return false;

  const salt = ab64Decode(parts[3]);
  const storedHash = ab64Decode(parts[4]);
  if (!salt || !storedHash) return false;

  const computed = await pbkdf2Sha256(password, salt, iterations);
  return timingSafeEqualBytes(computed, storedHash);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const digest = await pbkdf2Sha256(password, salt, PBKDF2_ITERATIONS);
  // passlib pbkdf2_sha256 格式：$pbkdf2-sha256$rounds$ab64_salt$ab64_checksum
  return `$pbkdf2-sha256$${PBKDF2_ITERATIONS}$${ab64Encode(salt)}$${ab64Encode(digest)}`;
}

export async function verifyPassword(
  hash: string,
  password: string
): Promise<boolean> {
  try {
    return await verifyPbkdf2Sha256(hash, password);
  } catch {
    return false;
  }
}

function base64urlEncode(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

export function base64urlDecode(str: string): string | null {
  try {
    str = str.replace(/-/g, '+').replace(/_/g, '/');
    while (str.length % 4) str += '=';
    const binary = atob(str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function uint8ArrayToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function uint8ArrayToBase64url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

async function hmacSHA256(key: string, data: string): Promise<string> {
  const keyBytes = new TextEncoder().encode(key);
  const dataBytes = new TextEncoder().encode(data);
  
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, dataBytes);
  return uint8ArrayToBase64url(new Uint8Array(signature));
}

/** 解码并验证 JWT（与原版 decode_token 对齐） */
async function decodeJwtPayload(token: string, secret: string): Promise<Record<string, unknown> | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, signature] = parts;
    const expectedSig = await hmacSHA256(secret, `${headerB64}.${payloadB64}`);
    const encoder = new TextEncoder();
    if (!timingSafeEqualBytes(encoder.encode(signature), encoder.encode(expectedSig))) {
      return null;
    }
    const payloadStr = base64urlDecode(payloadB64);
    if (!payloadStr) return null;
    return JSON.parse(payloadStr);
  } catch {
    return null;
  }
}

export async function createAccessToken(
  userId: string,
  secret: string,
  scopes: string[] = ['app_write'],
  expiresIn: number = 3600,
  tokenType: string = 'access',
  clientType?: string
): Promise<string> {
  const header = JSON.stringify({ alg: JWT_ALG, typ: 'JWT' });
  const normalizedScopes: string[] = [];
  for (const scope of scopes ?? []) {
    if (typeof scope === 'string' && scope && !normalizedScopes.includes(scope)) {
      normalizedScopes.push(scope);
    }
  }
  const payload: Record<string, unknown> = {
    sub: userId,
    type: tokenType,
    client_type: clientType || 'app',
  };
  // 2FA challenge token（上游单独 builder）不含 scopes；access/refresh 恒带 scopes 数组
  if (tokenType !== 'totp_challenge') {
    payload.scopes = normalizedScopes;
  }
  payload.jti = randomUUID().replace(/-/g, '');
  payload.iat = Math.floor(Date.now() / 1000);
  payload.exp = Math.floor(Date.now() / 1000) + expiresIn;
  const payloadStr = JSON.stringify(payload);
  const headerB64 = base64urlEncode(header);
  const payloadB64 = base64urlEncode(payloadStr);
  const signature = await hmacSHA256(secret, `${headerB64}.${payloadB64}`);
  
  return `${headerB64}.${payloadB64}.${signature}`;
}

export async function createRefreshToken(
  userId: string,
  deviceId: string,
  db: D1Database,
  scopes: string[] = ['app_write'],
  jwtSecret: string = '',
  clientType?: string
): Promise<{ id: string; token: string; expiresAt: Date }> {
  // 与原版对齐：refresh token 也是 JWT（type=refresh），不是随机 UUID
  const expiresIn = 30 * 24 * 60 * 60; // 30 天
  const token = await createAccessToken(userId, jwtSecret, scopes, expiresIn, 'refresh', clientType);
  const tokenHash = uint8ArrayToHex(await sha256(new TextEncoder().encode(token)));
  const expiresAt = new Date(Date.now() + expiresIn * 1000);
  const id = randomUUID();

  await db.prepare(`
    INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(id, userId, deviceId, tokenHash, expiresAt.toISOString()).run();

  return { id, token, expiresAt };
}

export async function decodeRefreshToken(
  token: string,
  db: D1Database,
  jwtSecret?: string
): Promise<{ valid: true; userId: string; deviceId: string | null; scopes: string[]; clientType?: string } | { valid: false; reason: string }> {
  try {
    const secret = jwtSecret || '';
    if (!secret) {
      return { valid: false, reason: 'JWT secret not configured' };
    }

    // 对齐上游 decode_token：JWT 必须签名有效/未过期，否则统一 Invalid refresh token
    const payload = await decodeJwtPayload(token, secret);
    if (!payload) {
      return { valid: false, reason: 'Invalid refresh token' };
    }
    if (payload.type !== 'refresh') {
      return { valid: false, reason: 'Invalid token type' };
    }
    if (typeof payload.exp === 'number' && Date.now() / 1000 >= payload.exp) {
      // 对齐上游 decode_token：过期 JWT 在签名校验阶段即失败 → Invalid refresh token
      return { valid: false, reason: 'Invalid refresh token' };
    }
    if (typeof payload.sub !== 'string' || !payload.sub) {
      return { valid: false, reason: 'Refresh token expired' };
    }
    const userId = payload.sub;
    const clientType = typeof payload.client_type === 'string' && ['app', 'web'].includes(payload.client_type)
      ? payload.client_type : undefined;
    const scopesFromJwt: string[] = [];
    if (Array.isArray(payload.scopes)) {
      for (const scope of payload.scopes) {
        if (typeof scope === 'string' && scope) scopesFromJwt.push(scope);
      }
    }

    const tokenHash = uint8ArrayToHex(await sha256(new TextEncoder().encode(token)));
    const now = new Date().toISOString();
    let result = await db.prepare(`
      SELECT user_id, device_id, expires_at
      FROM refresh_tokens
      WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ?
    `).bind(tokenHash, userId, now).first<{ user_id: string; device_id: string | null; expires_at: string }>();

    if (!result) {
      // 旋转宽限期：前端单飞刷新只在单标签页内生效，多标签页同时刷新/响应丢失重试时
      // 旧 refresh token 刚被旋转吊销就再次到达，直接 401 会触发前端 clearStoredSession
      // 导致整个浏览器被登出。仅当同设备存在宽限期内新签发的有效 token 时，允许 60 秒内
      // 用旧 token 再换发一次；logout/改密等主动吊销没有新签发的有效 token，仍然立即失效。
      const gracePeriodMs = 60 * 1000;
      const graceCutoff = new Date(Date.now() - gracePeriodMs).toISOString();
      result = await db.prepare(`
        SELECT rt.user_id, rt.device_id, rt.expires_at
        FROM refresh_tokens rt
        WHERE rt.token_hash = ? AND rt.user_id = ?
          AND rt.revoked_at IS NOT NULL AND rt.revoked_at > ? AND rt.expires_at > ?
          AND EXISTS (
            SELECT 1 FROM refresh_tokens nt
            WHERE nt.user_id = rt.user_id
              AND nt.device_id IS rt.device_id
              AND nt.token_hash != rt.token_hash
              AND nt.revoked_at IS NULL
              AND nt.expires_at > ?
              AND nt.created_at > ?
          )
      `).bind(tokenHash, userId, graceCutoff, now, now, graceCutoff).first<{ user_id: string; device_id: string | null; expires_at: string }>();
    }

    if (!result) {
      return { valid: false, reason: 'Refresh token expired' };
    }

    return {
      valid: true,
      userId,
      deviceId: result.device_id,
      scopes: scopesFromJwt,
      clientType,
    };
  } catch {
    return { valid: false, reason: 'Invalid refresh token' };
  }
}

export async function revokeRefreshToken(
  token: string,
  db: D1Database
): Promise<boolean> {
  try {
    const tokenHash = uint8ArrayToHex(await sha256(new TextEncoder().encode(token)));
    const now = new Date().toISOString();
    
    const result = await db.prepare(`
      UPDATE refresh_tokens 
      SET revoked_at = ? 
      WHERE token_hash = ? AND revoked_at IS NULL
    `).bind(now, tokenHash).run();
    
    return (result as any).changes > 0;
  } catch (error) {
    return false;
  }
}

export async function validateSignedToken(
  token: string,
  secret: string,
  expectedType: string,
): Promise<{ userId: string; type: string; scopes: string[]; clientType?: string } | { expired: true } | { wrongType: true } | null> {
  try {
    const payload = await decodeJwtPayload(token, secret);
    if (!payload) return null;
    if (payload.exp && Number(payload.exp) < Math.floor(Date.now() / 1000)) {
      return { expired: true };
    }
    if (payload.type !== expectedType) {
      return { wrongType: true };
    }
    if (typeof payload.sub !== 'string' || !payload.sub) {
      return null;
    }
    return {
      userId: payload.sub,
      type: expectedType,
      scopes: Array.isArray(payload.scopes) ? payload.scopes.map(String) : [],
      clientType: typeof payload.client_type === 'string' ? payload.client_type : undefined,
    };
  } catch {
    return null;
  }
}

export async function validateAccessToken(
  token: string,
  secret: string
): Promise<{ userId: string; scopes: string[]; clientType?: string } | { expired: true } | { wrongType: true } | null> {
  const result = await validateSignedToken(token, secret, 'access');
  if (!result || 'expired' in result || 'wrongType' in result) return result;
  // 对齐上游 get_current_scopes：scopes 缺失/为空即空集合，不默认给 app_write
  const scopes = Array.isArray(result.scopes)
    ? result.scopes.map(String).filter(s => s)
    : [];
  return { userId: result.userId, scopes, clientType: result.clientType };
}
