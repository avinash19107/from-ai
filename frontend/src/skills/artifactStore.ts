/**
 * Unified Artifact Binary Store (IndexedDB + Authenticated Server Fetch).
 * - Persists standalone OpenRouter-generated files (PDF/DOCX/PPTX/XLSX/etc.) in browser IndexedDB
 *   so generated artifacts survive page reloads and conversation switches.
 * - Fetches server-stored artifacts and uploaded files using the X-Colab-Key header (never in URLs).
 */

import { resolveApiUrl } from '../colabMonitor';

const DB_NAME = 'from-artifacts-db';
const STORE_NAME = 'blobs';
const DB_VERSION = 1;
const COLAB_KEY_STORAGE = 'from-colab-access-key';

function getColabKey(): string {
  try {
    return sessionStorage.getItem(COLAB_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB unavailable'));
  });
}

export async function saveArtifactBlob(id: string, blob: Blob): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(blob, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    /* non-fatal in restricted private browsing */
  }
}

export async function loadArtifactBlob(id: string): Promise<Blob | null> {
  try {
    const db = await openDb();
    const res = await new Promise<Blob | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve((req.result as Blob) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return res;
  } catch {
    return null;
  }
}

export async function deleteArtifactBlob(id: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    /* ignore */
  }
}

export async function fetchArtifactBytes(params: {
  id: string;
  downloadUrl?: string;
  storage?: 'server' | 'local';
}): Promise<Blob> {
  // 1. Check local IndexedDB cache first (instant <3ms for standalone or cached artifacts)
  const cached = await loadArtifactBlob(params.id);
  if (cached && cached.size > 0) return cached;

  // 2. Otherwise fetch securely from backend using X-Colab-Key header
  if (!params.downloadUrl || params.downloadUrl.startsWith('local://')) {
    throw new Error('Artifact file is no longer cached in this browser.');
  }
  const key = getColabKey();
  const res = await fetch(resolveApiUrl(params.downloadUrl), {
    headers: key ? { 'X-Colab-Key': key } : undefined,
    cache: 'no-store',
  });
  if (!res.ok) {
    if (res.status === 403) {
      throw new Error('Unlock private models to load this server file.');
    }
    throw new Error(`Could not load file (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  // Cache small/medium blobs locally for instant re-opening
  if (blob.size > 0 && blob.size <= 12 * 1024 * 1024) {
    saveArtifactBlob(params.id, blob).catch(() => {});
  }
  return blob;
}

export async function triggerAuthenticatedDownload(params: {
  id: string;
  filename: string;
  downloadUrl?: string;
  storage?: 'server' | 'local';
}): Promise<void> {
  const blob = await fetchArtifactBytes(params);
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = params.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}
