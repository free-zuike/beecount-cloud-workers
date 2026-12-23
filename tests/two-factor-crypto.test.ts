import { describe, it, expect } from 'vitest';
import { encryptTotpSecret, decryptTotpSecret } from '../src/routes/two_factor';

// 对齐上游 services/totp.py：Fernet(sha256(JWT_SECRET)) 加解密 TOTP secret。
const JWT_SECRET = 'test-secret-key-for-testing';
// 上游 Python cryptography.fernet.Fernet 生成的固定密文（明文 JBSWY3DPEHPK3PXP）。
const UPSTREAM_FERNET_TOKEN =
  'gAAAAABrK_lBZGPbCB8P5ZAjsiu0gjdXvZqnzFw6WJTQHdNIvr4W7T6b3k4O5CRDW6_gJAZ2NB5u4cqcv7TK6TntvCWuxoauTOaZnDmh7c_BJc1EqzlCTEw=';

describe('TOTP secret Fernet 兼容', () => {
  it('加密产出 Fernet token（urlsafe base64, 0x80 版本前缀）且可回解', async () => {
    const token = await encryptTotpSecret('JBSWY3DPEHPK3PXP', JWT_SECRET);
    expect(token.startsWith('gAAAAA')).toBe(true);
    expect(token).not.toContain('+');
    expect(token).not.toContain('/');
    await expect(decryptTotpSecret(token, JWT_SECRET)).resolves.toBe('JBSWY3DPEHPK3PXP');
  });

  it('可解密上游 Python Fernet 生成的密文', async () => {
    await expect(decryptTotpSecret(UPSTREAM_FERNET_TOKEN, JWT_SECRET)).resolves.toBe('JBSWY3DPEHPK3PXP');
  });

  it('JWT_SECRET 不匹配时解密失败', async () => {
    await expect(decryptTotpSecret(UPSTREAM_FERNET_TOKEN, 'wrong-secret')).rejects.toThrow();
  });
});
