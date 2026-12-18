import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Credential encryption at rest: AES-256-GCM under the single key in
 * `LUIGI_ENCRYPTION_KEY` (ADR-0011).
 *
 * The stored value is a base64url encoding of `iv | auth tag | ciphertext` and
 * carries no key version. There is one key, no keyring, no decryption-only key,
 * and no rotation: changing the key makes existing credentials undecryptable,
 * and the recovery is re-entering them.
 */

export const ENCRYPTION_KEY_ENV = 'LUIGI_ENCRYPTION_KEY';
export const ENCRYPTION_KEY_LENGTH = 32;

const ENCRYPTION_KEY_HEX_LENGTH = ENCRYPTION_KEY_LENGTH * 2;
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

/** The key from the environment is missing, malformed, or the wrong length. */
export class EncryptionKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EncryptionKeyError';
  }
}

/**
 * Read and validate the one key. A bad key is a startup failure, so every
 * message names the variable the operator has to fix.
 */
export function encryptionKeyFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Buffer {
  const raw = env[ENCRYPTION_KEY_ENV];
  if (raw === undefined || raw.length === 0) {
    throw new EncryptionKeyError(
      `${ENCRYPTION_KEY_ENV} is missing: set it to ${ENCRYPTION_KEY_HEX_LENGTH} ` +
        `hexadecimal characters (${ENCRYPTION_KEY_LENGTH} bytes)`,
    );
  }
  if (!/^[0-9a-fA-F]+$/.test(raw)) {
    throw new EncryptionKeyError(
      `${ENCRYPTION_KEY_ENV} is malformed: expected ${ENCRYPTION_KEY_HEX_LENGTH} ` +
        `hexadecimal characters (${ENCRYPTION_KEY_LENGTH} bytes)`,
    );
  }
  if (raw.length !== ENCRYPTION_KEY_HEX_LENGTH) {
    throw new EncryptionKeyError(
      `${ENCRYPTION_KEY_ENV} has the wrong length: ${raw.length} hexadecimal characters; ` +
        `expected ${ENCRYPTION_KEY_HEX_LENGTH} (${ENCRYPTION_KEY_LENGTH} bytes)`,
    );
  }
  return Buffer.from(raw, 'hex');
}

/**
 * The account-level state a stored credential that cannot be decrypted becomes:
 * the operator has to enter the credential again with the connect command.
 */
export const CREDENTIAL_REENTRY_REASON =
  'the stored credential could not be decrypted; the credential must be entered again';

/** The stored ciphertext failed authentication under the current key. */
export class CredentialDecryptionError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(CREDENTIAL_REENTRY_REASON, options);
    this.name = 'CredentialDecryptionError';
  }
}

/** The one symmetric cipher for silo credentials. */
export class CredentialCipher {
  readonly #key: Buffer;

  constructor(key: Uint8Array) {
    if (key.length !== ENCRYPTION_KEY_LENGTH) {
      throw new EncryptionKeyError(
        `${ENCRYPTION_KEY_ENV} must decode to ${ENCRYPTION_KEY_LENGTH} bytes; got ${key.length}`,
      );
    }
    this.#key = Buffer.from(key);
  }

  /** Build the cipher from the environment, validating the key immediately. */
  static fromEnv(
    env: Readonly<Record<string, string | undefined>> = process.env,
  ): CredentialCipher {
    return new CredentialCipher(encryptionKeyFromEnv(env));
  }

  /** Encrypt one credential. The random IV makes every ciphertext distinct. */
  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, this.#key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    // No version field: there is one key and nothing to negotiate.
    return Buffer.concat([iv, authTag, ciphertext]).toString('base64url');
  }

  /** Decrypt one stored credential, or report that it must be entered again. */
  decrypt(stored: string): string {
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(stored)) {
        throw new Error('not base64url');
      }
      const bytes = Buffer.from(stored, 'base64url');
      if (bytes.length < IV_LENGTH + AUTH_TAG_LENGTH) {
        throw new Error('truncated ciphertext');
      }
      const iv = bytes.subarray(0, IV_LENGTH);
      const authTag = bytes.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
      const ciphertext = bytes.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
      const decipher = createDecipheriv(ALGORITHM, this.#key, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch (cause) {
      throw new CredentialDecryptionError({ cause });
    }
  }
}
