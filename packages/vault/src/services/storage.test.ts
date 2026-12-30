import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as storage from './storage.js';
import { applyConfig } from './config-transfer.js';
import { VaultStorage, type StoredProviderConfig } from './storage.js';
import { VaultEncryption } from './crypto.js';
import type { StorageAdapter } from './storage-adapter.js';

const PROVIDERS_KEY = 'windowllm:providers';

class MemoryStorage implements StorageAdapter {
  store = new Map<string, string>();
  async get(key: string) { return this.store.get(key) ?? null; }
  async set(key: string, value: string) { this.store.set(key, value); }
  async remove(key: string) { this.store.delete(key); }
  async clear() { this.store.clear(); }
}

/** Fake AES layer producing VaultEncryption's on-disk format (version/iv/ciphertext). */
class FakeEncryption {
  locked = false;
  async encrypt(plain: string): Promise<string> {
    return JSON.stringify({ version: 1, salt: 'c2FsdA==', iv: 'aXZpdml2aXY=', ciphertext: btoa('AES:' + plain) });
  }
  async decrypt(json: string): Promise<string> {
    const d = JSON.parse(json);
    return atob(d.ciphertext).replace(/^AES:/, '');
  }
}

function provider(id: string, apiKey: string): StoredProviderConfig {
  return { id, type: 'anthropic', name: id, enabled: true, apiKey, createdAt: 1, updatedAt: 1 };
}

let mem: MemoryStorage;
let enc: FakeEncryption;
let vault: VaultStorage;

beforeEach(() => {
  mem = new MemoryStorage();
  enc = new FakeEncryption();
  vault = new VaultStorage(mem, enc as unknown as VaultEncryption);
});

function rawKeyFor(id: string): string | undefined {
  const raw = JSON.parse(mem.store.get(PROVIDERS_KEY)!) as StoredProviderConfig[];
  return raw.find(p => p.id === id)?.apiKey;
}

describe('unlocked vault encrypts keys with AES', () => {
  it('stores AES ciphertext and reads back plaintext', async () => {
    await vault.saveProvider(provider('a', 'sk-secret'));

    const stored = rawKeyFor('a')!;
    expect(VaultEncryption.isEncryptedFormat(stored)).toBe(true);
    expect(stored).not.toContain('sk-secret');

    const loaded = await vault.getProvider('a');
    expect(loaded?.apiKey).toBe('sk-secret');
  });
});

describe('credential writes require authenticated encryption', () => {
  it('rejects a first key while locked and still accepts keyless providers', async () => {
    enc.locked = true;
    await expect(vault.saveProvider(provider('a', 'fixture'))).rejects.toThrow('Unlock');
    expect(mem.store.size).toBe(0);
    await vault.saveProvider({ ...provider('local', ''), type: 'ollama', apiKey: undefined });
    expect(rawKeyFor('local')).toBeUndefined();
  });

  it('leaves storage empty if encryption fails on the first save', async () => {
    vi.spyOn(enc, 'encrypt').mockRejectedValueOnce(new Error('Web Crypto failure'));
    await expect(vault.saveProvider(provider('a', 'fixture'))).rejects.toThrow('Could not encrypt');
    expect(mem.store.size).toBe(0);
  });

  it('discards a pending write if the vault locks during encryption', async () => {
    await vault.saveProvider(provider('a', 'original'));
    const before = new Map(mem.store);
    const encrypt = enc.encrypt.bind(enc);
    vi.spyOn(enc, 'encrypt').mockImplementationOnce(async plain => {
      const ciphertext = await encrypt(plain);
      enc.locked = true;
      return ciphertext;
    });
    await expect(vault.saveProvider(provider('a', 'replacement'))).rejects.toThrow('Unlock');
    expect(mem.store).toEqual(before);
  });

  it('preserves existing records when replacement fails and permits a retry', async () => {
    await vault.saveProvider(provider('a', 'original'));
    const before = new Map(mem.store);
    enc.locked = true;
    await expect(vault.saveProvider(provider('a', 'replacement'))).rejects.toThrow('Unlock');
    expect(mem.store).toEqual(before);
    expect((await vault.getProvider('a'))?.apiKey).toBeUndefined();

    enc.locked = false;
    vi.spyOn(enc, 'encrypt').mockRejectedValueOnce(new Error('Web Crypto failure'));
    await expect(vault.saveProvider(provider('a', 'replacement'))).rejects.toThrow('Could not encrypt');
    expect(mem.store).toEqual(before);
    expect((await vault.getProvider('a'))?.apiKey).toBe('original');
    await vault.saveProvider(provider('a', 'replacement'));
    expect((await vault.getProvider('a'))?.apiKey).toBe('replacement');
  });

  it('does not decode or rewrite unsupported credentials', async () => {
    mem.store.set(PROVIDERS_KEY, JSON.stringify([provider('a', btoa('fixture'))]));
    mem.store.set('windowllm:key', 'old-format');
    const before = new Map(mem.store);
    expect((await vault.getProvider('a'))?.apiKey).toBeUndefined();
    expect(mem.store).toEqual(before);
  });

  it('preserves other encrypted keys when saving a keyless provider while locked', async () => {
    await vault.saveProvider(provider('a', 'original'));
    const before = rawKeyFor('a');
    enc.locked = true;
    await vault.saveProvider({ ...provider('local', ''), type: 'ollama', apiKey: undefined });
    expect(rawKeyFor('a')).toBe(before);
  });

  it.each(['fresh', 'additive'] as const)('stages all keys before a %s import', async mode => {
    const spy = vi.spyOn(storage, 'getVaultStorage').mockReturnValue(vault);
    try {
      await vault.saveProvider(provider('a', 'original'));
      await vault.grantPermission({ origin: 'https://test.localhost', capabilities: ['chat'], grantedAt: 1 });
      const before = new Map(mem.store);
      const bundle = {
        providers: [provider('b', 'first'), provider('c', 'second')],
        permissions: [],
        settings: await vault.getSettings(),
      };
      enc.locked = true;
      await expect(applyConfig(bundle, mode)).rejects.toThrow('Unlock');
      expect(mem.store).toEqual(before);
      enc.locked = false;
      vi.spyOn(enc, 'encrypt').mockResolvedValueOnce(await enc.encrypt('first'))
        .mockRejectedValueOnce(new Error('Web Crypto failure'));
      await expect(applyConfig(bundle, mode)).rejects.toThrow('Could not encrypt');
      expect(mem.store).toEqual(before);
      await applyConfig(bundle, mode);
      expect((await vault.getProvider('c'))?.apiKey).toBe('second');
      expect(Boolean(await vault.getProvider('a'))).toBe(mode === 'additive');
      expect(await vault.getPermissions()).toHaveLength(mode === 'additive' ? 1 : 0);
    } finally {
      spy.mockRestore();
    }
  });
});
