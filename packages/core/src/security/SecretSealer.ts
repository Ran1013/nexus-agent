import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const PREFIX = 'nx1';

/** 密文前缀（含冒号）。判断某个字符串是否已是本格式密文。 */
export const SECRET_PREFIX = `${PREFIX}:`;

/** 判断字符串是否已经是 `nx1:` 密文。 */
export function isEncryptedSecret(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.startsWith(SECRET_PREFIX);
}

/**
 * 本地密钥封存：AES-256-GCM。密钥存放于 `<stateRoot>/secrets/local.key`（0600）。
 * 密文格式：`nx1:<ivBase64>:<tagBase64>:<ciphertextBase64>`。
 */
export class SecretSealer {
  private readonly keyPath: string;
  private cachedKey: Buffer | null = null;

  constructor(keyPath: string) {
    this.keyPath = keyPath;
  }

  private loadKey(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    fs.mkdirSync(path.dirname(this.keyPath), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.keyPath)) {
      const key = randomBytes(KEY_BYTES);
      fs.writeFileSync(this.keyPath, key, { mode: 0o600 });
      this.cachedKey = key;
      return key;
    }
    const stat = fs.statSync(this.keyPath);
    if ((stat.mode & 0o077) !== 0) {
      // 权限过宽时收紧，避免同机其他用户读取密钥
      fs.chmodSync(this.keyPath, 0o600);
    }
    const key = fs.readFileSync(this.keyPath);
    if (key.length !== KEY_BYTES) {
      throw new Error(`Invalid local key length at ${this.keyPath}: ${key.length}`);
    }
    this.cachedKey = key;
    return key;
  }

  /** 加密明文，返回带前缀的密文串。 */
  encrypt(plaintext: string): string {
    const key = this.loadKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [PREFIX, iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join(':');
  }

  /** 解密密文；非本格式串原样返回（便于明文迁移兼容）。 */
  decrypt(payload: string): string {
    if (!payload.startsWith(`${PREFIX}:`)) return payload;
    const parts = payload.split(':');
    if (parts.length !== 4) throw new Error('Malformed encrypted secret');
    const [, ivB64, tagB64, dataB64] = parts as [string, string, string, string];
    const key = this.loadKey();
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final(),
    ]);
    return dec.toString('utf8');
  }

  /** 输出掩码，如 `***a1b2`。 */
  static mask(plaintext: string | undefined | null): string | null {
    if (!plaintext) return null;
    if (plaintext.length <= 4) return '***';
    return `***${plaintext.slice(-4)}`;
  }
}
