import { validId, makeFilename, resolveClip, SaveError } from './media.js';
import { DEFAULT_FOLDER, FOLDER_LOCK, pruneFolders, saveToPickedFolder } from './folders.js';

const ALARM = 'clip-save-watchdog';
const WAIT_LIMIT = 5 * 60 * 1000;
const BACKOFF = [2000, 4000, 7000, 11000, 16000, 22000];
const active = job => !['done', 'error'].includes(job.state);
const inFlight = new Set();
let changes = Promise.resolve();
let timer;
let pumping = false;
let requested = false;

async function readJobs() {
  const { jobs = [] } = await chrome.storage.local.get('jobs');
  return jobs;
}

// Serialize short storage operations, not slow network requests. Two different
// editor windows may register clips while an earlier clip is still encoding.
function change(edit) {
  const pending = changes.then(async () => {
    const jobs = await readJobs();
    const result = edit(jobs);
    if (!result) return false;
    let kept = 0;
    const next = jobs.filter(j => active(j) || ++kept <= 30);
    await chrome.storage.local.set({ jobs: next });
    return result;
  });
  changes = pending.catch(() => {});
  return pending;
}

function update(job, patch) {
  return change(jobs => {
    const current = jobs.find(j => j.id === job.id && j.attempt === job.attempt);
    if (!current || !active(current) || current.state !== job.state) return false;
    Object.assign(current, patch);
    return current;
  });
}

async function command(msg, sender) {
  const popup = sender.url === chrome.runtime.getURL('popup.html');
  const editor = sender.frameId === 0 && /^https:\/\/chzzk\.naver\.com\/clip-editor\/?(?:[?#]|$)/.test(sender.url);
  if (sender.id !== chrome.runtime.id || !(popup || editor)) return false;
  if (popup && msg.action === 'clear') {
    return change(jobs => {
      jobs.splice(0, jobs.length, ...jobs.filter(active));
      return true;
    });
  }
  if (!validId(msg.id) || !(msg.action === 'enqueue' || (popup && msg.action === 'retry'))) return false;
  // Changing settings only affects future attempts. An explicit retry uses
  // the current folder, so an inaccessible drive can be replaced.
  return navigator.locks.request(FOLDER_LOCK, async () => {
    const { destination = DEFAULT_FOLDER } = await chrome.storage.local.get('destination');
    return change(jobs => {
      const i = jobs.findIndex(j => j.id === msg.id);
      const old = jobs[i];
      if (old && old.state !== 'error') return { existing: old.state };
      if (!old && msg.action === 'retry') return false;
      if (i >= 0) jobs.splice(i, 1);
      const now = Date.now();
      jobs.unshift({
        id: msg.id, title: old?.title || String(msg.title || '').slice(0, 100), destination,
        state: 'waiting', created: old?.created || now, started: now, next: now,
        fromEditor: editor, attempt: crypto.randomUUID(), tries: 0, message: ''
      });
      return true;
    });
  });
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  command(msg, sender).then(result => {
    wake();
    reply({ ok: Boolean(result), existing: result?.existing });
  }, () => reply({ ok: false }));
  return true;
});

function fail(job, message) {
  return update(job, { state: 'error', message, next: null });
}

async function reconcile(job) {
  let item;
  if (job.state === 'starting') {
    // The worker might have stopped after download() but before recording the ID.
    // Never issue a second download on an uncertain result.
    const recent = await chrome.downloads.search({
      filenameRegex: '_' + job.id + '.*[.]mp4$',
      startedAfter: new Date(job.launch - 1000).toISOString(), limit: 10
    });
    item = recent.find(d => d.byExtensionId === chrome.runtime.id &&
      d.filename.replaceAll('\\', '/').endsWith('/' + job.filename));
    if (!item) return fail(job, '다운로드 시작 여부를 확인해 주세요.');
  } else {
    [item] = await chrome.downloads.search({ id: job.downloadId });
  }
  if (!item) return fail(job, '다운로드 기록이 없습니다. 폴더를 확인해 주세요.');
  const info = { downloadId: item.id, next: null };
  if (item.state === 'complete') {
    if (item.fileSize === 0 || /^(?:text\/|application\/(?:json|xml))/.test(item.mime || '')) {
      return fail(job, '파일 내용이 MP4와 다릅니다. 다운로드 폴더를 확인해 주세요.');
    }
    return update(job, { ...info, state: 'done', message: '', size: item.fileSize });
  }
  if (item.state === 'interrupted') {
    const error = {
      USER_CANCELED: '다운로드가 취소되었습니다.',
      FILE_NO_SPACE: '저장 공간이 부족합니다.',
      FILE_ACCESS_DENIED: '다운로드 폴더의 권한을 확인해 주세요.',
      SERVER_FORBIDDEN: '다운로드 권한 또는 주소가 만료되었습니다.'
    }[item.error];
    return fail(job, error || '파일 저장이 중단되었습니다.');
  }
  if (job.state === 'starting') await update(job, { ...info, state: 'downloading' });
}

async function processJob(job) {
  if (job.state === 'writing') return fail(job, '저장이 중단됐습니다. 선택한 폴더를 확인한 뒤 재시도하세요.');
  if (job.state !== 'waiting') return reconcile(job);
  const age = Date.now() - job.started;
  if (age >= WAIT_LIMIT) return fail(job, '5분 동안 준비되지 않았습니다. 잠시 후 저장만 다시 시도하세요.');
  let media;
  try {
    media = await resolveClip(job);
  } catch (error) {
    if (error instanceof SaveError && error.retry) {
      const next = Date.now() + BACKOFF[Math.min(job.tries, BACKOFF.length - 1)];
      return update(job, { tries: job.tries + 1, next: Math.min(next, job.started + WAIT_LIMIT), message: error.message });
    }
    return fail(job, error instanceof SaveError ? error.message : '재생 정보를 해석할 수 없습니다.');
  }
  const filename = makeFilename({ ...job, title: media.title });
  if (job.destination?.kind === 'picked') {
    const writing = await update(job, { state: 'writing', title: media.title, filename, next: null, message: '' });
    if (!writing) return;
    try {
      const result = await saveToPickedFolder(writing, media.url);
      return update(writing, { ...result, state: 'done' });
    } catch (error) {
      return fail(writing, error.message || '선택한 폴더에 저장하지 못했습니다.');
    }
  }
  const starting = await update(job, { state: 'starting', title: media.title, filename,
    launch: Date.now(), next: null, message: '' });
  if (!starting) return;
  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: media.url, filename, conflictAction: 'uniquify', saveAs: false
    });
  } catch {
    return fail(starting, '다운로드를 시작할 수 없습니다. Chrome 다운로드 설정을 확인해 주세요.');
  }
  const downloading = await update(starting, { state: 'downloading', downloadId });
  if (downloading) await reconcile(downloading);
}

function run(job) {
  inFlight.add(job.id);
  processJob(job).catch(async () => {
    // A download might already be in progress. Do not issue a second one.
    const current = (await readJobs()).find(j => j.id === job.id && j.attempt === job.attempt);
    if (current && active(current)) {
      await fail(current, '저장 상태를 확인할 수 없습니다. 다운로드 폴더를 먼저 확인해 주세요.');
    }
  }).catch(() => {
    // Persistent storage is unavailable. Leave recovery to the next alarm.
    return new Promise(resolve => setTimeout(resolve, 5000));
  }).finally(() => {
    inFlight.delete(job.id);
    wake(false);
    if (job.destination?.kind === 'picked') pruneFolders().catch(() => {});
  });
}

async function plan(jobs) {
  const running = jobs.filter(active);
  const failed = jobs.some(job => job.state === 'error');
  const text = running.length ? String(running.length) : failed ? '!' : '';
  await chrome.action.setBadgeBackgroundColor({ color: running.length ? '#087A60' : '#AA451C' });
  await chrome.action.setBadgeText({ text });
  clearTimeout(timer);
  if (!running.length) {
    await chrome.alarms.clear(ALARM);
    return;
  }
  // Short timers improve responsiveness. The alarm also wakes a suspended worker.
  if (!(await chrome.alarms.get(ALARM))) {
    await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  }
  const times = running.filter(j => j.state === 'waiting' && !inFlight.has(j.id)).map(j => j.next);
  if (times.length) {
    timer = setTimeout(() => wake(), Math.max(150, Math.min(...times) - Date.now()));
  }
}

let checkDownloads = false;
async function wake(check = true) {
  checkDownloads ||= check;
  requested = true;
  if (pumping) return;
  pumping = true;
  try {
    while (requested) {
      requested = false;
      const checkNow = checkDownloads;
      checkDownloads = false;
      await changes;
      const jobs = await readJobs();
      await plan(jobs);
      for (const job of jobs) {
        if (!active(job) || inFlight.has(job.id)) continue;
        if (job.state === 'waiting' ? job.next <= Date.now() : checkNow) run(job);
      }
    }
  } catch {
    clearTimeout(timer);
    timer = setTimeout(() => wake(), 5000);
  } finally {
    pumping = false;
  }
}

chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) wake(); });
chrome.downloads.onChanged.addListener(delta => {
  if (['complete', 'interrupted'].includes(delta.state?.current)) wake();
});
chrome.runtime.onInstalled.addListener(() => wake());
chrome.runtime.onStartup.addListener(() => wake());
wake();
