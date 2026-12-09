// IndexedDB persistence: the ROM crate and the register bank survive reloads.
// Everything stays in the browser; nothing is uploaded anywhere.

const DB = "crossbank";
const VERSION = 1;

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("roms")) db.createObjectStore("roms", { keyPath: "hash" });
      if (!db.objectStoreNames.contains("registers")) db.createObjectStore("registers", { keyPath: "slot" });
      if (!db.objectStoreNames.contains("prefs")) db.createObjectStore("prefs");
    };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

let dbp: Promise<IDBDatabase> | null = null;
const db = () => (dbp ??= open());

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((res, rej) => {
        const t = d.transaction(store, mode);
        const req = fn(t.objectStore(store));
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      }),
  );
}

export interface RomEntry {
  hash: string;
  name: string;
  data: Uint8Array;
  added: number;
  bpm?: number;
}

export const store = {
  putRom: (r: RomEntry) => tx("roms", "readwrite", (s) => s.put(r)),
  allRoms: () => tx<RomEntry[]>("roms", "readonly", (s) => s.getAll()),
  deleteRom: (hash: string) => tx("roms", "readwrite", (s) => s.delete(hash)),
  putRegister: (r: object) => tx("registers", "readwrite", (s) => s.put(r)),
  allRegisters: <T>() => tx<T[]>("registers", "readonly", (s) => s.getAll()),
  deleteRegister: (slot: number) => tx("registers", "readwrite", (s) => s.delete(slot)),
  setPref: (k: string, v: unknown) => tx("prefs", "readwrite", (s) => s.put(v, k)),
  getPref: <T>(k: string) => tx<T | undefined>("prefs", "readonly", (s) => s.get(k)),
};
