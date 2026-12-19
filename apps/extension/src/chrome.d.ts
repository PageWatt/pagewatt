// The few extension APIs used here.
interface StorageChange { oldValue?: unknown; newValue?: unknown }
declare const chrome: {
  storage: {
    local: { get(keys: string | string[] | null): Promise<Record<string, unknown>>; set(v: Record<string, unknown>): Promise<void>; remove(k: string | string[]): Promise<void> };
    onChanged: { addListener(f: (changes: Record<string, StorageChange>, area: string) => void): void };
  };
  runtime: { onInstalled: { addListener(f: (d: { reason: string }) => void): void }; getManifest(): { version: string } };
  tabs: { create(o: { url: string }): Promise<unknown> };
};
