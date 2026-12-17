// IndexedDB storage — browser-local only. Nothing here leaves the device.
// Stores: 'recent' (recent documents incl. bytes, so they can be reopened)
//         'session' (autosaved working document for crash recovery)
// The UI must always offer delete controls and warn before deleting.
const DB_NAME = 'personal-pdf-editor';
const DB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('recent')) db.createObjectStore('recent', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('session')) db.createObjectStore('session');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Storage transaction aborted (quota?)'));
  });
}

export const storage = {
  async listRecent() {
    const all = await tx('recent', 'readonly', (s) => s.getAll());
    return (all || []).sort((a, b) => b.openedAt - a.openedAt);
  },
  async saveRecent(entry) {
    // entry: { id, name, size, pageCount, openedAt, bytes:Uint8Array }
    await tx('recent', 'readwrite', (s) => s.put(entry));
  },
  async deleteRecent(id) {
    await tx('recent', 'readwrite', (s) => s.delete(id));
  },
  async clearRecent() {
    await tx('recent', 'readwrite', (s) => s.clear());
  },
  async saveSession(session) {
    // session: { name, bytes, annotations, page, savedAt }
    await tx('session', 'readwrite', (s) => s.put(session, 'current'));
  },
  async loadSession() {
    return tx('session', 'readonly', (s) => s.get('current'));
  },
  async clearSession() {
    await tx('session', 'readwrite', (s) => s.delete('current'));
  },
};
