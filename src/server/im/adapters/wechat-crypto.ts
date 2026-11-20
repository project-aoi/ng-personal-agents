import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchBounded, MAX_INBOUND_MEDIA_BYTES } from '../media.js';

export const DEFAULT_WECHAT_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';

/** AES-128-ECB encrypt with PKCS7 padding. */
export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** AES-128-ECB decrypt with PKCS7 padding. */
export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Ciphertext length after PKCS7 padding to 16-byte AES block boundary. */
export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

export function buildCdnDownloadUrl(
  encryptedQueryParam: string,
  cdnBaseUrl?: string,
): string {
  const base = (cdnBaseUrl || DEFAULT_WECHAT_CDN_BASE).replace(/\/+$/, '');
  return `${base}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

export function buildCdnUploadUrl(params: {
  cdnBaseUrl?: string;
  uploadParam: string;
  filekey: string;
}): string {
  const base = (params.cdnBaseUrl || DEFAULT_WECHAT_CDN_BASE).replace(/\/+$/, '');
  return `${base}/upload?encrypted_query_param=${encodeURIComponent(params.uploadParam)}&filekey=${encodeURIComponent(params.filekey)}`;
}

/**
 * Parse iLink `aes_key` (base64) into a 16-byte Buffer.
 * Supports both encodings used by WeChat iLink:
 *   - base64(raw 16 bytes) -> images
 *   - base64(32-char hex string of 16 bytes) -> files / voice / video
 */
export function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, 'base64');
  if (decoded.length === 16) {
    return decoded;
  }
  const hexStr = decoded.toString('utf-8').trim();
  if (/^[0-9a-fA-F]{32}$/.test(hexStr)) {
    const keyBuf = Buffer.from(hexStr, 'hex');
    if (keyBuf.length === 16) return keyBuf;
  }
  throw new Error(
    `Invalid WeChat AES key: expected 16 raw bytes or 32-char hex, got ${decoded.length} bytes`,
  );
}

/**
 * Download encrypted media from WeChat CDN with strict maxBytes cap and decrypt via AES-128-ECB.
 */
export async function downloadAndDecryptMedia(
  encryptQueryParam: string,
  aesKeyBase64: string,
  opts?: {
    cdnBaseUrl?: string;
    maxBytes?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<Buffer> {
  const url = buildCdnDownloadUrl(encryptQueryParam, opts?.cdnBaseUrl);
  const key = parseAesKey(aesKeyBase64);
  const maxPlain = opts?.maxBytes ?? MAX_INBOUND_MEDIA_BYTES;
  // Allow 16 bytes of PKCS7 padding overhead over the plaintext limit
  const ciphertext = await fetchBounded(url, {
    maxBytes: aesEcbPaddedSize(maxPlain),
    timeoutMs: opts?.timeoutMs ?? 60_000,
    fetchImpl: opts?.fetchImpl,
    label: 'WeChat CDN media',
  });
  return decryptAesEcb(ciphertext, key);
}

export async function uploadBufferToCdn(params: {
  buf: Buffer;
  uploadParam: string;
  filekey: string;
  cdnBaseUrl?: string;
  aeskey: Buffer;
  fetchImpl?: typeof fetch;
}): Promise<{ downloadParam: string }> {
  const fetchFn = params.fetchImpl ?? fetch;
  const encrypted = encryptAesEcb(params.buf, params.aeskey);
  const url = buildCdnUploadUrl({
    cdnBaseUrl: params.cdnBaseUrl,
    uploadParam: params.uploadParam,
    filekey: params.filekey,
  });

  let lastError: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const resp = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(encrypted),
        signal: AbortSignal.timeout(120_000),
      });
      if (!resp.ok) {
        throw new Error(`CDN upload failed: HTTP ${resp.status} ${resp.statusText}`);
      }
      const downloadParam = resp.headers.get('x-encrypted-param');
      if (!downloadParam) {
        throw new Error('CDN upload response missing x-encrypted-param header');
      }
      return { downloadParam };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
      }
    }
  }
  throw lastError ?? new Error('CDN upload failed after 3 retries');
}

export async function getUploadUrl(params: {
  baseUrl: string;
  token: string;
  filekey: string;
  mediaType: number; // 1=IMAGE, 2=VIDEO, 3=FILE
  toUserId: string;
  rawsize: number;
  rawfilemd5: string;
  filesize: number;
  aeskey: string;
  fetchImpl?: typeof fetch;
}): Promise<{ uploadParam: string }> {
  const fetchFn = params.fetchImpl ?? fetch;
  const url = `${params.baseUrl.replace(/\/+$/, '')}/ilink/bot/getuploadurl`;
  const xWechatUin = crypto.randomBytes(16).toString('base64');
  const resp = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.token}`,
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': xWechatUin,
    },
    body: JSON.stringify({
      filekey: params.filekey,
      media_type: params.mediaType,
      to_user_id: params.toUserId,
      rawsize: params.rawsize,
      rawfilemd5: params.rawfilemd5,
      filesize: params.filesize,
      no_need_thumb: true,
      aeskey: params.aeskey,
      base_info: { channel_version: '1.0.0' },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`getUploadUrl failed: HTTP ${resp.status} ${text}`);
  }
  const data = (await resp.json()) as Record<string, unknown>;
  const uploadParam = typeof data.upload_param === 'string' ? data.upload_param : '';
  if (!uploadParam) {
    throw new Error(`getUploadUrl missing upload_param: ${JSON.stringify(data)}`);
  }
  return { uploadParam };
}

export async function uploadMediaFile(params: {
  filePath: string;
  toUserId: string;
  baseUrl: string;
  token: string;
  cdnBaseUrl?: string;
  mediaType: number;
  fetchImpl?: typeof fetch;
}): Promise<{
  filekey: string;
  downloadEncryptedQueryParam: string;
  aeskey: string;
  fileSize: number;
  fileSizeCiphertext: number;
}> {
  const buf = await fs.readFile(params.filePath);
  const rawsize = buf.length;
  const rawfilemd5 = crypto.createHash('md5').update(buf).digest('hex');
  const aeskey = crypto.randomBytes(16);
  const aeskeyHex = aeskey.toString('hex');
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = `${Date.now()}_${path.basename(params.filePath)}`;

  const { uploadParam } = await getUploadUrl({
    baseUrl: params.baseUrl,
    token: params.token,
    filekey,
    mediaType: params.mediaType,
    toUserId: params.toUserId,
    rawsize,
    rawfilemd5,
    filesize,
    aeskey: aeskeyHex,
    fetchImpl: params.fetchImpl,
  });

  const { downloadParam } = await uploadBufferToCdn({
    buf,
    uploadParam,
    filekey,
    cdnBaseUrl: params.cdnBaseUrl,
    aeskey,
    fetchImpl: params.fetchImpl,
  });

  return {
    filekey,
    downloadEncryptedQueryParam: downloadParam,
    aeskey: aeskeyHex,
    fileSize: rawsize,
    fileSizeCiphertext: filesize,
  };
}
