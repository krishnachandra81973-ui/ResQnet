/**
 * Chaitanya WebCrypto AES-GCM Module
 * Encrypts victim GPS coordinates on-device before transmission so the server
 * only sees ciphertext + IV, and only authorized Guardians with the key can decrypt.
 */

const ALGORITHM = 'AES-GCM';
const KEY_LENGTH = 256;

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Generate a fresh random 256-bit AES-GCM CryptoKey.
 */
export async function generateSessionKey() {
  return crypto.subtle.generateKey(
    { name: ALGORITHM, length: KEY_LENGTH },
    true,
    ['encrypt', 'decrypt']
  );
}

/**
 * Export a CryptoKey to a base64 string for sharing with Guardians (e.g. URL fragment).
 */
export async function exportKeyBase64(key) {
  const raw = await crypto.subtle.exportKey('raw', key);
  return toBase64(raw);
}

/**
 * Import a base64-encoded AES-GCM key.
 */
export async function importKeyBase64(base64Key) {
  const raw = fromBase64(base64Key);
  return crypto.subtle.importKey(
    'raw',
    raw,
    { name: ALGORITHM, length: KEY_LENGTH },
    true,
    ['encrypt', 'decrypt']
  );
}

/**
 * Derive a deterministic AES-GCM key from a session token + shared secret salt
 * (used as a seamless fallback when Guardian Dashboard connects by token).
 */
export async function deriveKeyFromToken(token) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(`chaitanya-e2ee:${token}`),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: enc.encode('chaitanya-guardian-salt-v1'),
      iterations: 10000,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: ALGORITHM, length: KEY_LENGTH },
    true,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt a JSON-serializable location object using AES-GCM with a random 96-bit IV.
 * Returns { iv: base64, ciphertext: base64 }.
 */
export async function encryptLocation(key, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const encrypted = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv },
    key,
    encoded
  );
  return {
    iv: toBase64(iv.buffer),
    ciphertext: toBase64(encrypted),
  };
}

/**
 * Decrypt an AES-GCM payload { iv, ciphertext } back into the location object.
 */
export async function decryptLocation(key, ivBase64, ciphertextBase64) {
  const iv = new Uint8Array(fromBase64(ivBase64));
  const ciphertext = fromBase64(ciphertextBase64);
  const decrypted = await crypto.subtle.decrypt(
    { name: ALGORITHM, iv },
    key,
    ciphertext
  );
  const json = new TextDecoder().decode(decrypted);
  return JSON.parse(json);
}
