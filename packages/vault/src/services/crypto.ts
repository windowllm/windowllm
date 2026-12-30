/**
 * Vault Encryption Module
 *
 * Provides secure encryption for API keys and other sensitive data
 * using Web Crypto API with PBKDF2 key derivation and AES-256-GCM.
 *
 * Features:
 * - CryptoKey persistence via IndexedDB (survives page reloads)
 * - Auto-lock after 30 minutes of inactivity
 * - Explicit lock clears all persisted state
 * - Works with both localStorage (vault) and chrome.storage (extension)
 */

import { VaultSession } from '@windowllm/protocol/vault-session';
import { type StorageAdapter, getStorageAdapter } from './storage-adapter.js';

const STORAGE_PREFIX = 'windowllm:';
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const KEY_LENGTH = 256;
const PBKDF2_ITERATIONS = 100000;

/**
 * The Web Crypto SubtleCrypto interface only exists in a secure context
 * (HTTPS or localhost). Fail with a clear, actionable message instead of a
 * cryptic "Cannot read properties of undefined (reading 'importKey')".
 */
function requireSubtleCrypto(): SubtleCrypto {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error(
      'WindowLLM needs a secure (HTTPS) connection to encrypt your keys. Open this page over https://.'
    );
  }
  return crypto.subtle;
}

/**
 * Encrypted data structure stored in localStorage
 */
interface EncryptedData {
  version: 1;
  salt: string;      // Base64 encoded
  iv: string;        // Base64 encoded
  ciphertext: string; // Base64 encoded
}

/**
 * Open IndexedDB connection
 */
let vaultIndexedDB: IDBFactory | undefined;

/** Select the browser-granted unpartitioned factory before initializing a frame vault. */
export function setVaultIndexedDB(factory: IDBFactory): void {
  vaultIndexedDB = factory;
}

/** Passphrase handling for the shared, expiring vault session. */
export class VaultEncryption {
  private readonly storage: StorageAdapter;
  private readonly session = new VaultSession(() => vaultIndexedDB ?? indexedDB);

  constructor(storage?: StorageAdapter) {
    this.storage = storage ?? getStorageAdapter();
  }

  get locked(): boolean {
    return this.session.remaining === 0;
  }

  /** Observe changes without keeping a copy of the master key. */
  subscribe(listener: () => void): () => void {
    return this.session.subscribe(listener);
  }

  /** Check the shared deadline, including when a popup unlocked another context. */
  async checkAndRestoreSession(renew = false): Promise<boolean> {
    return !!(await this.session.read(renew));
  }

  /** Release event listeners when a frame changes storage partitions. */
  dispose(): void {
    this.session.dispose();
  }

  /**
   * Initialize or retrieve the salt
   * Salt is stored persistently and used for key derivation
   */
  private async getOrCreateSalt(): Promise<Uint8Array> {
    const storedSalt = await this.storage.get(`${STORAGE_PREFIX}crypto_salt`);
    if (storedSalt) {
      return Uint8Array.from(atob(storedSalt), c => c.charCodeAt(0));
    }

    // Generate new salt for first-time setup
    const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
    await this.storage.set(`${STORAGE_PREFIX}crypto_salt`, btoa(String.fromCharCode(...salt)));
    return salt;
  }

  /**
   * Check if encryption has been set up (passphrase was created)
   */
  async isSetUp(): Promise<boolean> {
    const salt = await this.storage.get(`${STORAGE_PREFIX}crypto_salt`);
    const check = await this.storage.get(`${STORAGE_PREFIX}crypto_check`);
    return salt !== null && check !== null;
  }

  private async deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
    const subtle = requireSubtleCrypto();
    const material = await subtle.importKey(
      'raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'],
    );
    return subtle.deriveKey(
      { name: 'PBKDF2', salt: new Uint8Array(salt), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      material, { name: 'AES-GCM', length: KEY_LENGTH }, false, ['encrypt', 'decrypt'],
    );
  }

  /** Initialize a passphrase and open a new session. */
  async setup(passphrase: string): Promise<boolean> {
    if (await this.isSetUp()) {
      throw new Error('Encryption already set up. Use unlock() instead.');
    }
    const salt = await this.getOrCreateSalt();
    const key = await this.deriveKey(passphrase, salt);
    const check = await this.encryptWith(key, salt, 'windowllm_check_value');
    await this.storage.set(`${STORAGE_PREFIX}crypto_check`, check);
    await this.session.start(key);
    return true;
  }

  /** Verify locally before committing a shared unlock. */
  async unlock(passphrase: string): Promise<boolean> {
    if (!(await this.isSetUp())) throw new Error('Encryption not set up. Use setup() first.');
    const key = await this.deriveKey(passphrase, await this.getOrCreateSalt());
    const check = await this.storage.get(`${STORAGE_PREFIX}crypto_check`);
    if (!check) return false;
    try {
      if (await this.decryptWith(key, check) !== 'windowllm_check_value') return false;
    } catch {
      return false;
    }
    await this.session.start(key);
    return true;
  }

  /** Clear the shared session and notify other vault contexts. */
  lock(): Promise<void> {
    return this.session.lock();
  }

  /** Return the last observed time remaining in milliseconds. */
  getRemainingLockTime(): number {
    return this.session.remaining;
  }

  /** Encrypt a provider credential only within a live session. */
  async encrypt(plaintext: string): Promise<string> {
    const key = await this.session.read(true);
    if (!key) throw new Error('Vault is locked. Call unlock() first.');
    return this.encryptWith(key, await this.getOrCreateSalt(), plaintext);
  }

  private async encryptWith(key: CryptoKey, salt: Uint8Array, plaintext: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const ciphertext = await requireSubtleCrypto().encrypt(
      { name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext),
    );
    const data: EncryptedData = {
      version: 1,
      salt: btoa(String.fromCharCode(...salt)),
      iv: btoa(String.fromCharCode(...iv)),
      ciphertext: btoa(String.fromCharCode(...new Uint8Array(ciphertext))),
    };
    return JSON.stringify(data);
  }

  /** Passive reads, including dashboard initialization, never renew a session. */
  async decrypt(encryptedJson: string): Promise<string> {
    const key = await this.session.read();
    if (!key) throw new Error('Vault is locked. Call unlock() first.');
    return this.decryptWith(key, encryptedJson);
  }

  private async decryptWith(key: CryptoKey, encryptedJson: string): Promise<string> {
    const data = JSON.parse(encryptedJson) as EncryptedData;
    if (data.version !== 1) throw new Error('Unsupported encryption version.');
    const iv = Uint8Array.from(atob(data.iv), c => c.charCodeAt(0));
    const ciphertext = Uint8Array.from(atob(data.ciphertext), c => c.charCodeAt(0));
    const plaintext = await requireSubtleCrypto().decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return new TextDecoder().decode(plaintext);
  }

  /**
   * Check for a supported AES-GCM envelope before attempting decryption.
   */
  static isEncryptedFormat(data: string): boolean {
    try {
      const parsed = JSON.parse(data);
      return parsed.version === 1 && !!parsed.iv && !!parsed.ciphertext;
    } catch {
      return false;
    }
  }
}

// Singleton instance
let vaultEncryptionInstance: VaultEncryption | null = null;

/**
 * Get the singleton VaultEncryption instance
 * @param storage Optional storage adapter (defaults to auto-detected)
 */
export function getVaultEncryption(storage?: StorageAdapter): VaultEncryption {
  if (!vaultEncryptionInstance) {
    vaultEncryptionInstance = new VaultEncryption(storage);
  }
  return vaultEncryptionInstance;
}

/**
 * Reset the vault encryption instance (useful for testing)
 */
export function resetVaultEncryption(): void {
  vaultEncryptionInstance?.dispose();
  vaultEncryptionInstance = null;
}
