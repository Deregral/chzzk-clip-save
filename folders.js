// Plain descriptors can be snapshotted with each job. Directory handles require
// structured cloning in IndexedDB, so they never go through Chrome messaging.
export const DEFAULT_FOLDER = Object.freeze({ kind: 'downloads', path: 'CHZZK' });
export const FOLDER_LOCK = 'clip-save-folders';

export function normalizeSubfolder(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) {
    throw new Error('폴더 이름에 사용할 수 없는 문자가 있습니다.');
  }
  const path = value.trim().normalize('NFC').replaceAll('\\', '/');
  if (!path) return '';
  if (/^(?:[a-z]:|\/|~\/)/i.test(path)) {
    throw new Error('다른 드라이브나 전체 경로는 아래의 ‘폴더 직접 선택’을 이용하세요.');
  }
  const parts = path.replace(/\/+$/, '').split('/');
  if (parts.some(part => !part || /^\s|\s$|[.]$|[:*?"<>|]/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('빈 폴더명, 상위 경로(..), 예약어와 특수 문자는 사용할 수 없습니다.');
  }
  if (path.length > 120) throw new Error('하위 폴더 경로를 120자 이내로 입력하세요.');
  return parts.join('/');
}

export function destinationName(dest = DEFAULT_FOLDER) {
  if (dest.kind === 'picked') return dest.name;
  return dest.path ? '다운로드 / ' + dest.path.split('/').join(' / ') : '다운로드';
}

async function transaction(mode, perform) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('clip-save-directories', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('folders');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('folders', mode);
      tx.onabort = () => reject(tx.error);
      const result = perform(tx.objectStore('folders'));
      tx.oncomplete = () => resolve(result?.result);
    });
  } finally {
    db.close();
  }
}

export function directoryFor(dest) {
  return transaction('readonly', store => store.get(dest.key));
}

async function prune() {
  const { destination, jobs = [] } = await chrome.storage.local.get(['destination', 'jobs']);
  const keep = new Set([destination?.key]);
  for (const job of jobs) {
    if (!['done', 'error'].includes(job.state)) keep.add(job.destination?.key);
  }
  await transaction('readwrite', store => {
    const keys = store.getAllKeys();
    keys.onsuccess = () => {
      for (const key of keys.result) if (!keep.has(key)) store.delete(key);
    };
  });
}

export function pruneFolders() {
  return navigator.locks.request(FOLDER_LOCK, prune);
}

export async function saveDestination(choice) {
  return navigator.locks.request(FOLDER_LOCK, async () => {
    let destination;
    if (choice.kind === 'picked') {
      const handle = choice.handle;
      if (handle?.kind !== 'directory' || await handle.queryPermission({ mode: 'readwrite' }) !== 'granted') {
        throw new Error('선택한 폴더의 쓰기 권한을 허용해 주세요.');
      }
      const key = crypto.randomUUID();
      await transaction('readwrite', store => store.put(handle, key));
      destination = { kind: 'picked', name: handle.name, key };
    } else {
      destination = { kind: 'downloads', path: normalizeSubfolder(choice.path) };
    }
    await chrome.storage.local.set({ destination });
    await prune().catch(() => {});
    return destination;
  });
}

async function availableFile(folder, name) {
  // A clip ID is part of the name. Still preserve existing files on repeat saves.
  for (let i = 0; i < 1000; i++) {
    const candidate = i ? name.slice(0, -4) + ' (' + i + ').mp4' : name;
    try {
      await folder.getFileHandle(candidate);
    } catch (error) {
      if (error.name === 'TypeMismatchError') continue;
      if (error.name !== 'NotFoundError') throw error;
      return folder.getFileHandle(candidate, { create: true });
    }
  }
  throw new Error('같은 이름의 파일이 너무 많습니다.');
}

export async function saveToPickedFolder(job, url) {
  let directory;
  try {
    directory = await directoryFor(job.destination);
    if (!directory || await directory.queryPermission({ mode: 'readwrite' }) !== 'granted') throw new Error();
  } catch {
    throw new Error('저장 위치 설정에서 폴더 권한을 다시 허용한 뒤 재시도하세요.');
  }
  // Read public MP4 URLs using normal CORS. No extra host grant is required.
  // The URL comes only from the validated playlist, never from an extension message.
  // Finish and validate the transfer before creating a file in the user's folder.
  let blob;
  try {
    const res = await fetch(url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(180000) });
    if (res.status !== 200 || !res.ok) throw new Error();
    blob = await res.blob();
    if (blob.size < 16 || await blob.slice(4, 8).text() !== 'ftyp') throw new Error();
  } catch {
    throw new Error('MP4를 받지 못했습니다. 연결을 확인하거나 다운로드 폴더 방식으로 변경해 주세요.');
  }
  try {
    const file = await availableFile(directory, job.filename);
    const stream = await file.createWritable({ mode: 'exclusive' });
    try {
      if ((await file.getFile()).size !== 0) throw new Error();
      await stream.write(blob);
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
    return { filename: file.name, size: blob.size };
  } catch {
    throw new Error('선택한 폴더에 쓸 수 없습니다. 폴더의 연결, 쓰기 권한과 여유 공간을 확인하세요.');
  }
}
