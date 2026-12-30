/**
 * Vault Storage Service
 *
 * Handles encrypted storage of provider configurations and permissions.
 * Works with both localStorage (web) and chrome.storage (extension).
 */

import type { ModelCapabilities } from '@windowllm/types';
import { getStorageAdapter, type StorageAdapter } from './storage-adapter.js';
import { VaultEncryption, getVaultEncryption } from './crypto.js';

const STORAGE_PREFIX = 'windowllm:';
const PROVIDERS_KEY = `${STORAGE_PREFIX}providers`;
const PERMISSIONS_KEY = `${STORAGE_PREFIX}permissions`;
const SETTINGS_KEY = `${STORAGE_PREFIX}settings`;

/**
 * Provider configuration stored in vault
 */
export interface StoredProviderConfig {
  id: string;
  type: 'openai' | 'anthropic' | 'ollama' | 'openrouter' | 'gemini' | 'custom' | 'mock';
  name: string;
  enabled: boolean;
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * Site permission record
 */
export interface SitePermission {
  origin: string;
  capabilities: (keyof ModelCapabilities)[];
  grantedAt: number;
  expiresAt?: number;
  allowedModels?: string[];
  rateLimit?: {
    requestsPerMinute: number;
    tokensPerDay: number;
  };
}

/**
 * Vault settings
 */
export interface VaultSettings {
  defaultProvider?: string;
  requireApproval: boolean;
  autoApproveOrigins: string[];
  globalRateLimit: {
    requestsPerMinute: number;
    tokensPerDay: number;
  };
}

const DEFAULT_SETTINGS: VaultSettings = {
  requireApproval: true,
  autoApproveOrigins: [],
  globalRateLimit: {
    requestsPerMinute: 60,
    tokensPerDay: 100000,
  },
};

/**
 * Storage service for vault data
 */
export class VaultStorage {
  private storage: StorageAdapter;
  private encryption: VaultEncryption;

  constructor(storage?: StorageAdapter, encryption?: VaultEncryption) {
    this.storage = storage ?? getStorageAdapter();
    this.encryption = encryption ?? getVaultEncryption(this.storage);
  }

  private requireUnlocked(): void {
    if (this.encryption.locked) {
      throw new Error('Unlock the vault before saving an API key.');
    }
  }

  private async encryptKey(plain: string): Promise<string> {
    this.requireUnlocked();
    try {
      return await this.encryption.encrypt(plain);
    } catch {
      throw new Error('Could not encrypt the API key. Unlock the vault and try again.');
    }
  }

  private async decryptKey(stored: string): Promise<string | undefined> {
    if (this.encryption.locked || !VaultEncryption.isEncryptedFormat(stored)) return undefined;
    try {
      return await this.encryption.decrypt(stored);
    } catch {
      return undefined;
    }
  }

  /** Read stored providers WITHOUT decrypting keys (for safe mutation while locked). */
  private async getRawProviders(): Promise<StoredProviderConfig[]> {
    const data = await this.storage.get(PROVIDERS_KEY);
    if (!data) return [];
    try {
      return JSON.parse(data) as StoredProviderConfig[];
    } catch {
      return [];
    }
  }

  // =========================================================================
  // Provider Configuration
  // =========================================================================

  async getProviders(): Promise<StoredProviderConfig[]> {
    const providers = await this.getRawProviders();
    return Promise.all(
      providers.map(async p => ({
        ...p,
        apiKey: p.apiKey ? await this.decryptKey(p.apiKey) : undefined,
      }))
    );
  }

  async getProvider(id: string): Promise<StoredProviderConfig | null> {
    const providers = await this.getProviders();
    return providers.find(p => p.id === id) || null;
  }

  async saveProvider(config: StoredProviderConfig): Promise<void> {
    await this.saveProviders([config], 'additive');
  }

  /** Stage all credentials before replacing any stored provider, including on fresh import. */
  async saveProviders(
    configs: readonly StoredProviderConfig[],
    mode: 'additive' | 'fresh',
  ): Promise<void> {
    const raw = mode === 'fresh' ? [] : await this.getRawProviders();
    for (const config of configs) {
      const index = raw.findIndex(p => p.id === config.id);
      const previous = raw[index];
      const toStore: StoredProviderConfig = {
        ...config,
        apiKey: config.apiKey ? await this.encryptKey(config.apiKey) : undefined,
        updatedAt: Date.now(),
        createdAt: previous?.createdAt ?? Date.now(),
      };
      if (previous) raw[index] = toStore;
      else raw.push(toStore);
    }
    // Web Crypto yields to the event loop. A lock can interrupt an in-flight save.
    if (configs.some(config => config.apiKey)) this.requireUnlocked();
    await this.storage.set(PROVIDERS_KEY, JSON.stringify(raw));
  }

  async deleteProvider(id: string): Promise<void> {
    const raw = await this.getRawProviders();
    await this.storage.set(PROVIDERS_KEY, JSON.stringify(raw.filter(p => p.id !== id)));
  }

  async getEnabledProviders(): Promise<StoredProviderConfig[]> {
    const providers = await this.getProviders();
    return providers.filter(p => p.enabled);
  }

  // =========================================================================
  // Site Permissions
  // =========================================================================

  async getPermissions(): Promise<SitePermission[]> {
    const data = await this.storage.get(PERMISSIONS_KEY);
    if (!data) return [];

    try {
      return JSON.parse(data) as SitePermission[];
    } catch {
      return [];
    }
  }

  async getPermission(origin: string): Promise<SitePermission | null> {
    const permissions = await this.getPermissions();
    const permission = permissions.find(p => p.origin === origin);

    // Check if expired
    if (permission?.expiresAt && permission.expiresAt < Date.now()) {
      await this.revokePermission(origin);
      return null;
    }

    return permission || null;
  }

  async grantPermission(permission: SitePermission): Promise<void> {
    const permissions = await this.getPermissions();
    const index = permissions.findIndex(p => p.origin === permission.origin);

    if (index >= 0) {
      permissions[index] = permission;
    } else {
      permissions.push(permission);
    }

    await this.storage.set(PERMISSIONS_KEY, JSON.stringify(permissions));
  }

  async revokePermission(origin: string): Promise<void> {
    const permissions = await this.getPermissions();
    const filtered = permissions.filter(p => p.origin !== origin);
    await this.storage.set(PERMISSIONS_KEY, JSON.stringify(filtered));
  }

  async hasPermission(origin: string, capability: keyof ModelCapabilities): Promise<boolean> {
    const permission = await this.getPermission(origin);
    return permission?.capabilities.includes(capability) || false;
  }

  // =========================================================================
  // Settings
  // =========================================================================

  async getSettings(): Promise<VaultSettings> {
    const data = await this.storage.get(SETTINGS_KEY);
    if (!data) return DEFAULT_SETTINGS;

    try {
      const saved = JSON.parse(data);
      return {
        ...DEFAULT_SETTINGS,
        ...saved,
      };
    } catch {
      return DEFAULT_SETTINGS;
    }
  }

  async saveSettings(settings: Partial<VaultSettings>): Promise<void> {
    const current = await this.getSettings();
    await this.storage.set(SETTINGS_KEY, JSON.stringify({ ...current, ...settings }));
  }

  // =========================================================================
  // Utilities
  // =========================================================================

  async isConfigured(): Promise<boolean> {
    const providers = await this.getEnabledProviders();
    return providers.length > 0;
  }

  async clear(): Promise<void> {
    await this.storage.clear();
  }

  async export(): Promise<string> {
    const providers = await this.getProviders();
    const permissions = await this.getPermissions();
    const settings = await this.getSettings();

    return JSON.stringify({
      providers: providers.map(p => ({ ...p, apiKey: '***' })), // Don't export API keys
      permissions,
      settings,
    });
  }
}

// Singleton instance
let vaultStorageInstance: VaultStorage | null = null;

export function getVaultStorage(): VaultStorage {
  if (!vaultStorageInstance) {
    vaultStorageInstance = new VaultStorage();
  }
  return vaultStorageInstance;
}

// For backwards compatibility
/** Discard objects tied to a partitioned adapter after a frame obtains storage access. */
export function resetVaultStorage(): void {
  vaultStorageInstance = null;
}

export const vaultStorage = {
  get instance() {
    return getVaultStorage();
  },
};

// Re-export adapter utilities
export { getStorageAdapter, setStorageAdapter } from './storage-adapter.js';
export type { StorageAdapter } from './storage-adapter.js';

// Re-export crypto module
export { VaultEncryption, getVaultEncryption } from './crypto.js';
