/** Private storage contract shared by the vault UI, iframe and extension worker. */
export const VAULT_IDLE_MS = 30 * 60 * 1000;
// Browser contexts can round their clocks differently. This tolerance only
// applies to a future timestamp, never to an expired session.
const CLOCK_SKEW_MS = 1000;
const STORE = 'keys';
const RECORD = 'masterKey';

interface Unlock {
  readonly id: string;
  readonly key: CryptoKey;
  readonly expiresAt: number;
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open('windowllm-vault', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

/**
 * Keep the key and its deadline together. A single read/write transaction orders
 * lock, expiry and renewal even across processes. No timer or notification is
 * required for a protected operation to observe an expired or deleted record.
 */
export class VaultSession {
  private id?: string;
  private deadline = 0;
  private disposed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Set<() => void>();
  private readonly channel = typeof BroadcastChannel === 'undefined'
    ? undefined : new BroadcastChannel('windowllm:vault-session');

  constructor(private readonly factory: () => IDBFactory = () => indexedDB) {
    if (this.channel) this.channel.onmessage = this.refresh;
    if (typeof window !== 'undefined') {
      window.addEventListener('pageshow', this.refresh);
      window.addEventListener('focus', this.refresh);
    }
  }

  /** Local display state only. Always read the shared record before use. */
  get remaining(): number {
    return Math.max(0, this.deadline - Date.now());
  }

  /** Notify observers when the unlock is replaced or cleared. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Release listeners when a storage access grant replaces the frame's database. */
  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.channel?.close();
    this.listeners.clear();
    if (typeof window !== 'undefined') {
      window.removeEventListener('pageshow', this.refresh);
      window.removeEventListener('focus', this.refresh);
    }
  }

  private readonly refresh = () => { void this.read(); };

  private observe(record: Unlock | null): void {
    if (this.disposed) return;
    const changed = this.id !== record?.id;
    this.id = record?.id;
    this.deadline = record?.expiresAt ?? 0;
    clearTimeout(this.timer);
    if (record) this.timer = setTimeout(this.refresh, this.remaining);
    if (changed) for (const listener of this.listeners) listener();
  }

  private async update(action: 'read' | 'renew' | 'lock' | CryptoKey): Promise<Unlock | null> {
    const db = await openDatabase(this.factory());
    try {
      return await new Promise<Unlock | null>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const request = store.get(RECORD);
        let result: Unlock | null = null;
        let notify = false;
        request.onsuccess = () => {
          const current: Unlock | undefined = request.result;
          const now = Date.now();
          if (typeof action !== 'string') {
            result = { id: crypto.randomUUID(), key: action, expiresAt: now + VAULT_IDLE_MS };
            store.put(result, RECORD);
            notify = true;
          } else if (action === 'lock' || !current?.key || !current.id ||
              !Number.isFinite(current.expiresAt) || current.expiresAt <= now ||
              current.expiresAt > now + VAULT_IDLE_MS + CLOCK_SKEW_MS) {
            // Old bare keys have no trustworthy deadline. Require a fresh unlock.
            if (current !== undefined) store.delete(RECORD);
            notify = current !== undefined || action === 'lock';
          } else if (action === 'renew') {
            notify = true;
            result = { ...current, expiresAt: now + VAULT_IDLE_MS };
            store.put(result, RECORD);
          } else {
            result = current;
          }
        };
        tx.onabort = () => reject(tx.error ?? new Error('Vault session update failed.'));
        tx.oncomplete = () => {
          this.observe(result);
          // Messages carry no key or authority. Receivers reread their own database.
          if (notify && !this.disposed) this.channel?.postMessage('changed');
          resolve(result);
        };
      });
    } finally {
      db.close();
    }
  }

  /** Read without extending the deadline unless admitting an active operation. */
  async read(renew = false): Promise<CryptoKey | null> {
    try {
      const record = await this.update(renew ? 'renew' : 'read');
      return record?.key ?? null;
    } catch {
      this.observe(null);
      return null;
    }
  }

  /** Start a fresh lifetime only after passphrase verification. */
  async start(key: CryptoKey): Promise<void> {
    await this.update(key);
  }

  /** Resolve only when deletion has committed. */
  async lock(): Promise<void> {
    await this.update('lock');
  }
}
