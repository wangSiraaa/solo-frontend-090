import {
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  createPublicKey,
  createHash,
} from 'node:crypto';
import { canonicalBytes } from './canonical.js';

export const SIGNATURE_ALGORITHM = 'ed25519';

/** 进程起盘时生成临时签名密钥对；私钥只存在于内存，绝不落盘或入仓。 */
export function generateTicketKeyPair() {
  return generateKeyPairSync(SIGNATURE_ALGORITHM, {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

export function signCanonical(privateKeyPem, payload) {
  const signature = cryptoSign(null, canonicalBytes(payload), privateKeyPem);
  return signature.toString('base64url');
}

export function verifyCanonical(publicKeyPemOrObject, payload, signatureBase64Url) {
  try {
    if (typeof signatureBase64Url !== 'string' || signatureBase64Url.length === 0) return false;
    const signature = Buffer.from(signatureBase64Url, 'base64url');
    if (signature.length !== 64) return false;
    const publicKey = typeof publicKeyPemOrObject === 'string'
      ? createPublicKey(publicKeyPemOrObject)
      : publicKeyPemOrObject;
    return cryptoVerify(null, canonicalBytes(payload), publicKey, signature);
  } catch {
    return false;
  }
}

export function publicKeyFingerprint(publicKeyPem) {
  const keyObject = createPublicKey(publicKeyPem);
  const spkiDer = keyObject.export({ type: 'spki', format: 'der' });
  return `sha256:${createHash('sha256').update(spkiDer).digest('hex')}`;
}
