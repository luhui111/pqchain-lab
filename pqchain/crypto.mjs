import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify,
} from 'node:crypto';

export const V1 = 'ml-dsa-44';
export const V2 = 'slh-dsa-sha2-128s';

const signatureLengths = new Map([[V1, 2420], [V2, 7856]]);
const spki = { type: 'spki', format: 'der' };
const pkcs8 = { type: 'pkcs8', format: 'der' };

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkAlgorithm(alg) {
  if (!signatureLengths.has(alg)) throw new Error('Unsupported signature algorithm');
}

function decodeBase64(value, maxBytes) {
  if (typeof value !== 'string' || !value.length || value.length > 4 * Math.ceil(maxBytes / 3)) {
    throw new Error('Invalid base64 length');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > maxBytes || bytes.toString('base64') !== value) {
    throw new Error('Invalid base64 encoding');
  }
  return bytes;
}

function parsePublicKey(alg, encoded) {
  checkAlgorithm(alg);
  const der = decodeBase64(encoded, 4096);
  const key = createPublicKey({ key: der, ...spki });
  if (key.asymmetricKeyType !== alg || !key.export(spki).equals(der)) {
    throw new Error('Invalid public key for signature algorithm');
  }
  return key;
}

function publicKeyId(alg, key) {
  return createHash('sha256')
    .update('pqchain/key-id/v1\0', 'utf8')
    .update(alg, 'ascii')
    .update(Buffer.from([0]))
    .update(key.export(spki))
    .digest('hex');
}

export function keygen(alg) {
  checkAlgorithm(alg);
  const { publicKey, privateKey } = generateKeyPairSync(alg);
  return {
    alg,
    publicKey: publicKey.export(spki).toString('base64'),
    privateKey: privateKey.export(pkcs8).toString('base64'),
  };
}

export function keyId(alg, publicKey) {
  return publicKeyId(alg, parsePublicKey(alg, publicKey));
}

export function signBytes({ alg, privateKey, publicKey }, bytes) {
  checkAlgorithm(alg);
  const der = decodeBase64(privateKey, 8192);
  const key = createPrivateKey({ key: der, ...pkcs8 });
  if (key.asymmetricKeyType !== alg || !key.export(pkcs8).equals(der) ||
      createPublicKey(key).export(spki).toString('base64') !== publicKey) {
    throw new Error('Invalid signing key pair');
  }
  return { alg, publicKey, signature: sign(null, bytes, key).toString('base64') };
}

export function verifyBytes(proof, bytes, expectedAlg, expectedId) {
  try {
    if (!proof || typeof proof !== 'object' || Reflect.ownKeys(proof).length !== 3 ||
        !['alg', 'publicKey', 'signature'].every(field => Object.hasOwn(proof, field)) ||
        proof.alg !== expectedAlg) return false;
    const key = parsePublicKey(expectedAlg, proof.publicKey);
    if (publicKeyId(expectedAlg, key) !== expectedId) return false;
    const length = signatureLengths.get(expectedAlg);
    const signature = decodeBase64(proof.signature, length);
    return signature.length === length && verify(null, bytes, key, signature);
  } catch {
    return false;
  }
}
