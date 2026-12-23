import type { Track } from './types';
import { useLibraryStore } from '../state/library';
import { forgetTrackFileHandle, rememberTrackFileHandle, trackFileHandle, type LocalFileHandle } from './fileHandles';

const DB_NAME = 'asteria-pwa-library';
const DB_VERSION = 1;
const TRACK_STORE = 'tracks';
const META_STORE = 'meta';
const SESSION_KEY = 'session';

interface StoredTrack {
  id: string;
  track: Omit<Track, 'src' | 'cover'> & { src?: string; cover?: string };
  media?: Blob;
  mediaHandle?: LocalFileHandle;
  coverBlob?: Blob;
}

interface StoredSession {
  key: typeof SESSION_KEY;
  queue: string[];
  currentId: string | null;
  sequenceId: string;
  savedAt: number;
}

export interface PwaLibraryUsage {
  media: number;
  covers: number;
  metadata: number;
}

export interface RestoredPwaLibrary {
  tracks: Track[];
  session: StoredSession | null;
}

/** Installed PWA windows only; an ordinary browser tab keeps the old behaviour. */
export function isPwaStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const navigatorWithStandalone = navigator as Navigator & {
    standalone?: boolean;
    windowControlsOverlay?: unknown;
  };
  if (navigatorWithStandalone.standalone === true) return true;
  // window-controls-overlay is a standalone PWA display mode too; matching only
  // "standalone" would make WCO installs lose persistence and show install UI.
  const displayModes = ['standalone', 'window-controls-overlay', 'minimal-ui', 'fullscreen'];
  if (window.matchMedia && displayModes.some((mode) => window.matchMedia('(display-mode: ' + mode + ')').matches)) {
    return true;
  }
  const overlay = navigatorWithStandalone.windowControlsOverlay as { visible?: boolean } | undefined;
  return Boolean(overlay?.visible);
}

const pendingFileHandles = new Map<string, LocalFileHandle>();
const pendingFileListeners = new Set<() => void>();
const storedRecords = new Map<string, StoredTrack>();
const hydratedTrackIds = new Set<string>();
let restorationOrder: string[] = [];

function notifyPendingFiles(): void {
  for (const listener of pendingFileListeners) listener();
}

export function subscribePendingLocalFiles(listener: () => void): () => void {
  pendingFileListeners.add(listener);
  return () => pendingFileListeners.delete(listener);
}

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TRACK_STORE)) db.createObjectStore(TRACK_STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB unavailable'));
  });
  return databasePromise;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

async function blobFromUrl(url: string): Promise<Blob | undefined> {
  try {
    const response = await fetch(url);
    if (!response.ok) return undefined;
    return await response.blob();
  } catch {
    return undefined;
  }
}

async function persistTrack(track: Track): Promise<void> {
  if (track.source === 'demo') return;
  const db = await openDatabase();
  const { src, cover, ...metadata } = track;
  const mediaHandle = trackFileHandle(track.id);
  let media: Blob | undefined;
  let remoteSrc = src;
  if (!mediaHandle && src.startsWith('blob:')) {
    media = await blobFromUrl(src);
    if (!media) return;
    remoteSrc = '';
  } else if (mediaHandle) {
    remoteSrc = '';
  }
  let coverBlob: Blob | undefined;
  let coverValue = cover;
  if (cover?.startsWith('blob:')) {
    coverBlob = await blobFromUrl(cover);
    coverValue = coverBlob ? undefined : cover;
  }
  if (!useLibraryStore.getState().tracks.some((item) => item.id === track.id)) return;
  const record: StoredTrack = {
    id: track.id,
    track: { ...metadata, src: remoteSrc, cover: coverValue },
    media,
    mediaHandle,
    coverBlob,
  };
  const transaction = db.transaction(TRACK_STORE, 'readwrite');
  transaction.objectStore(TRACK_STORE).put(record);
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB write failed'));
  });
}

async function deleteTrack(id: string): Promise<void> {
  pendingFileHandles.delete(id);
  storedRecords.delete(id);
  hydratedTrackIds.delete(id);
  forgetTrackFileHandle(id);
  notifyPendingFiles();
  const db = await openDatabase();
  const transaction = db.transaction(TRACK_STORE, 'readwrite');
  transaction.objectStore(TRACK_STORE).delete(id);
  await new Promise<void>((resolve) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => resolve();
  });
}

async function saveSession(): Promise<void> {
  const state = useLibraryStore.getState();
  const db = await openDatabase();
  const session: StoredSession = {
    key: SESSION_KEY,
    // Persist the unshuffled source while shuffle mode is active so restoring
    // the app can rebuild and reshuffle instead of treating a shuffle as source.
    queue: state.shuffleBackup?.sequenceId === state.sequenceId ? state.shuffleBackup.queue : state.queue,
    currentId: state.currentId,
    sequenceId: state.sequenceId,
    savedAt: Date.now(),
  };
  const transaction = db.transaction(META_STORE, 'readwrite');
  transaction.objectStore(META_STORE).put(session);
  await new Promise<void>((resolve) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => resolve();
  });
}

function needsFileRead(record: StoredTrack): boolean {
  return Boolean(record.mediaHandle || record.media);
}


async function readStoredRecordSource(record: StoredTrack): Promise<string> {
  if (record.mediaHandle) {
    try {
      const src = URL.createObjectURL(await record.mediaHandle.getFile());
      rememberTrackFileHandle(record.id, record.mediaHandle);
      return src;
    } catch {
      if (record.media) {
        return URL.createObjectURL(record.media);
      }
      // Keep the playlist entry even when Chromium needs a fresh read
      // permission after a PWA restart. The first gesture reconnects it.
      rememberTrackFileHandle(record.id, record.mediaHandle);
      pendingFileHandles.set(record.id, record.mediaHandle);
      notifyPendingFiles();
      return '';
    }
  }
  if (record.media) return URL.createObjectURL(record.media);
  return record.track.src ?? '';
}

function coverForRecord(record: StoredTrack, hydrate: boolean): string | undefined {
  if (!record.coverBlob) return record.track.cover;
  return hydrate ? URL.createObjectURL(record.coverBlob) : undefined;
}

function trackFromRecord(record: StoredTrack, src: string, cover: string | undefined): Track {
  return { ...record.track, src, cover };
}

async function hydrateStoredRecord(id: string): Promise<string | null> {
  const record = storedRecords.get(id);
  if (!record) return null;
  const src = needsFileRead(record) ? await readStoredRecordSource(record) : (record.track.src ?? '');
  const cover = coverForRecord(record, true);
  const state = useLibraryStore.getState();
  if (state.tracks.some((track) => track.id === id)) {
    const patch: Partial<Track> = {};
    if (src) patch.src = src;
    if (record.coverBlob) patch.cover = cover;
    if (Object.keys(patch).length) state.updateTrack(id, patch);
  }
  hydratedTrackIds.add(id);
  return src || null;
}

function nextIdle(): Promise<void> {
  return new Promise((resolve) => {
    const idle = (window as Window & { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
    if (idle) idle(() => resolve(), { timeout: 250 });
    else window.setTimeout(resolve, 0);
  });
}

/** Hydrates the remaining local files after the initial current±10 window. */
export async function hydrateRemainingPwaLibrary(): Promise<void> {
  const ids = restorationOrder.filter((id) => {
    const record = storedRecords.get(id);
    return Boolean(record && needsFileRead(record) && !hydratedTrackIds.has(id));
  });
  for (let index = 0; index < ids.length; index += 4) {
    await Promise.all(ids.slice(index, index + 4).map((id) => hydrateStoredRecord(id)));
    if (index + 4 < ids.length) await nextIdle();
  }
}

/** On-demand fallback when a user selects a track outside the initial window. */
export async function hydrateTrackSource(id: string): Promise<string | null> {
  const existing = useLibraryStore.getState().tracks.find((track) => track.id === id);
  if (existing?.src) return existing.src;
  const record = storedRecords.get(id);
  if (!record) return null;
  if (needsFileRead(record) && !hydratedTrackIds.has(id)) await hydrateStoredRecord(id);
  return useLibraryStore.getState().tracks.find((track) => track.id === id)?.src || null;
}

/** Restore session-only tracks from IndexedDB when the app is running as a PWA. */
export async function restorePwaLibrary(): Promise<RestoredPwaLibrary | null> {
  if (!isPwaStandalone()) return null;
  try {
    const db = await openDatabase();
    const transaction = db.transaction([TRACK_STORE, META_STORE], 'readonly');
    // Issue both requests before awaiting: an IDB transaction becomes inactive
    // once its request queue empties.
    const tracksRequest = transaction.objectStore(TRACK_STORE).getAll() as IDBRequest<StoredTrack[]>;
    const sessionRequest = transaction.objectStore(META_STORE).get(SESSION_KEY) as IDBRequest<StoredSession | undefined>;
    const records = await requestResult(tracksRequest);
    const session = await requestResult(sessionRequest);
    if (!records.length) return null;

    storedRecords.clear();
    hydratedTrackIds.clear();
    pendingFileHandles.clear();
    for (const record of records) {
      storedRecords.set(record.id, record);
      if (record.mediaHandle) rememberTrackFileHandle(record.id, record.mediaHandle);
    }

    const queueOrder = session?.queue?.length ? session.queue : records.map((record) => record.id);
    const order = [...new Set([...queueOrder, ...records.map((record) => record.id)])];
    restorationOrder = order;
    const currentId = session?.currentId ?? null;
    const currentIndex = currentId ? order.indexOf(currentId) : -1;
    const priority = new Set(currentIndex >= 0
      ? order.slice(Math.max(0, currentIndex - 10), currentIndex + 11)
      : order.slice(0, 11));
    if (currentId) priority.add(currentId);

    const byId = new Map(records.map((record) => [record.id, record]));
    const restoredById = new Map<string, Track>();
    await Promise.all([...priority].map(async (id) => {
      const record = byId.get(id);
      if (!record) return;
      const src = needsFileRead(record) ? await readStoredRecordSource(record) : (record.track.src ?? '');
      restoredById.set(id, trackFromRecord(record, src, coverForRecord(record, true)));
      hydratedTrackIds.add(id);
    }));

    const tracks: Track[] = [];
    for (const record of records) {
      const restored = restoredById.get(record.id);
      if (restored) {
        tracks.push(restored);
      } else {
        tracks.push(trackFromRecord(
          record,
          needsFileRead(record) ? '' : (record.track.src ?? ''),
          coverForRecord(record, false),
        ));
      }
    }
    return { tracks, session: session ?? null };
  } catch (error) {
    console.warn('PWA library restore failed', error);
    return null;
  }
}

/** Number of restored tracks whose local file handle currently needs permission. */
export function pendingLocalFileCount(): number {
  return pendingFileHandles.size;
}

/**
 * Re-requests read permission for handles that could not be read during boot.
 * Must be called from a real user gesture (pointer/key) so Chromium may show
 * its permission prompt. Returns the track ids that were reconnected.
 */
export async function resolvePendingLocalFileHandles(): Promise<string[]> {
  if (!pendingFileHandles.size) return [];
  const entries = [...pendingFileHandles.entries()];
  // Start every request synchronously while the user activation is still live.
  const permissions = entries.map(([, handle]) => {
    try {
      return handle.requestPermission ? handle.requestPermission({ mode: 'read' }) : Promise.resolve('granted' as PermissionState);
    } catch {
      return Promise.resolve('denied' as PermissionState);
    }
  });
  const states = await Promise.all(permissions);
  const restored: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    if (states[index] !== 'granted') continue;
    const [id, handle] = entries[index];
    try {
      const file = await handle.getFile();
      if (!useLibraryStore.getState().tracks.some((track) => track.id === id)) {
        pendingFileHandles.delete(id);
        continue;
      }
      useLibraryStore.getState().updateTrack(id, { src: URL.createObjectURL(file) });
      pendingFileHandles.delete(id);
      hydratedTrackIds.add(id);
      notifyPendingFiles();
      restored.push(id);
    } catch {
      // Keep the entry pending so another gesture can retry.
    }
  }
  return restored;
}

/**
 * Persist only installed-PWA sessions. Normal browser tabs keep the previous
 * session-only import behaviour. Writes are serialised so a quick add/remove
 * cannot resurrect a deleted track.
 */
export async function getPwaLibraryUsage(): Promise<PwaLibraryUsage> {
  const empty: PwaLibraryUsage = { media: 0, covers: 0, metadata: 0 };
  try {
    const db = await openDatabase();
    const transaction = db.transaction(TRACK_STORE, 'readonly');
    const records = await requestResult(
      transaction.objectStore(TRACK_STORE).getAll() as IDBRequest<StoredTrack[]>,
    );
    for (const record of records) {
      empty.media += record.media?.size ?? 0;
      empty.covers += record.coverBlob?.size ?? 0;
      empty.metadata += new Blob([JSON.stringify(record.track)]).size;
    }
  } catch {
    return empty;
  }
  return empty;
}

export async function clearPwaLibrary(): Promise<void> {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([TRACK_STORE, META_STORE], 'readwrite');
    transaction.objectStore(TRACK_STORE).clear();
    transaction.objectStore(META_STORE).clear();
    await new Promise<void>((resolve) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
    });
  } catch (error) {
    console.warn('PWA library clear failed', error);
  }
}

export function startPwaLibraryPersistence(): (() => void) | undefined {
  if (!isPwaStandalone()) return undefined;
  void navigator.storage?.persist?.().catch?.(() => undefined);
  let previous = useLibraryStore.getState();
  let writeChain = Promise.resolve();
  const enqueue = (task: () => Promise<void>): void => {
    writeChain = writeChain.then(task).catch((error) => console.warn('PWA library write failed', error));
  };
  const unsubscribe = useLibraryStore.subscribe((state) => {
    if (state.tracks !== previous.tracks) {
      const currentById = new Map(state.tracks.map((track) => [track.id, track]));
      const previousById = new Map(previous.tracks.map((track) => [track.id, track]));
      for (const track of state.tracks) {
        if (previousById.get(track.id) !== track) enqueue(() => persistTrack(track));
      }
      for (const id of previousById.keys()) {
        if (!currentById.has(id)) enqueue(() => deleteTrack(id));
      }
    }
    if (state.queue !== previous.queue || state.currentId !== previous.currentId || state.sequenceId !== previous.sequenceId) {
      enqueue(saveSession);
    }
    previous = state;
  });
  enqueue(saveSession);
  return unsubscribe;
}
