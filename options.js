import { DEFAULT_FOLDER, destinationName, directoryFor, saveDestination } from './folders.js';

const $ = id => document.getElementById(id);
const options = { mode: 'readwrite' };
let directory;
function status(message = '새 예약과 재시도부터 적용됩니다.', error = false) {
  $('result').textContent = message;
  $('result').className = error ? 'error' : '';
}
function reflectPermission(allowed) {
  $('grant').hidden = allowed || !directory;
}
async function showDirectory(handle) {
  directory = handle;
  $('picked').textContent = $('picked').title = handle?.name || '선택한 폴더가 없어요';
  $('picked').classList.toggle('selected', Boolean(handle));
  const granted = handle && (await handle.queryPermission(options).catch(() => 'prompt')) === 'granted';
  reflectPermission(granted);
}
async function load() {
  // Chrome reads edited popup files immediately but keeps the previous worker
  // and manifest until an unpacked extension is reloaded.
  const loaded = chrome.runtime.getManifest().version;
  const installed = await fetch(chrome.runtime.getURL('manifest.json'), {cache: 'no-store'})
    .then(response => response.json()).catch(() => null);
  if (installed?.version && installed.version !== loaded) {
    $('versions').textContent = loaded + ' → ' + installed.version;
    $('update').hidden = false;
    $('reload-extension').onclick = () => chrome.runtime.reload();
    $('path-form').hidden = true;
    status('새 버전을 적용한 후 저장 위치를 변경할 수 있어요.');
  }
  const { destination = DEFAULT_FOLDER } = await chrome.storage.local.get('destination');
  $('current').textContent = $('current').title = destinationName(destination);
  $('subfolder').value = destination.kind === 'downloads' ? destination.path : DEFAULT_FOLDER.path;
  if (destination.kind === 'picked') {
    $('local').checked = true;
    const saved = await directoryFor(destination).catch(() => null);
    if (saved) await showDirectory(saved);
    else status('저장할 폴더를 다시 선택해 주세요.', true);
  }
  $('settings').disabled = !$('update').hidden;
}

$('pick').onclick = async () => {
  if (typeof window.showDirectoryPicker !== 'function') {
    return status('이 브라우저에서는 Chrome 다운로드 폴더 방식을 사용해 주세요.', true);
  }
  try {
    const handle = await window.showDirectoryPicker({ id: 'clip-save', mode: 'readwrite' });
    await showDirectory(handle);
    $('local').checked = true;
    status('설정 저장을 누르면 선택한 폴더로 바뀝니다.');
  } catch (error) {
    if (error.name !== 'AbortError') status('폴더를 선택할 수 없습니다. 쓰기 가능한 다른 폴더를 선택하세요.', true);
  }
};
$('grant').onclick = async () => {
  try {
    const granted = await directory.requestPermission(options) === 'granted';
    reflectPermission(granted);
    $('local').checked = true;
    status(granted ? '폴더 권한을 확인했습니다. 설정을 저장해 주세요.' : '쓰기 권한이 필요합니다.', !granted);
  } catch {
    status('폴더 선택을 눌러 다시 연결해 주세요.', true);
  }
};
$('restore').onclick = () => {
  $('browser').checked = true;
  $('subfolder').value = DEFAULT_FOLDER.path;
  status('설정 저장을 누르면 기본값으로 돌아갑니다.');
};
$('subfolder').onfocus = () => { $('browser').checked = true; };
$('settings').oninput = () => status();
$('path-form').onsubmit = async event => {
  event.preventDefault();
  const custom = $('local').checked;
  if (custom && !directory) return status('먼저 저장할 폴더를 선택해 주세요.', true);
  $('settings').disabled = true;
  try {
    const saved = await saveDestination(custom ?
      { kind: 'picked', handle: directory } : { kind: 'downloads', path: $('subfolder').value });
    $('current').textContent = $('current').title = destinationName(saved);
    if (!custom) {
      $('subfolder').value = saved.path;
      await showDirectory(null);
    }
    status('저장했습니다. 새 예약과 재시도부터 적용됩니다.');
  } catch (error) {
    if (custom && directory) await showDirectory(directory);
    status(error.message || '저장하지 못했습니다. 폴더를 다시 확인해 주세요.', true);
  } finally {
    $('settings').disabled = false;
  }
};
load().catch(() => status('설정을 불러오지 못했습니다. 페이지를 새로고침해 주세요.', true));
