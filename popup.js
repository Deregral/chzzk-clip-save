import { parseClipUrl } from './media.js';
import { destinationName } from './folders.js';
const $ = id => document.getElementById(id);
const date = new Intl.DateTimeFormat('ko-KR', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
});
const states = {
  waiting: '인코딩 대기 중', starting: '저장 준비 중',
  downloading: '다운로드 중', writing: '폴더에 저장 중', done: '저장 완료', error: '저장 실패'
};
function status(text, error = false) {
  $('message').hidden = false;
  $('message').textContent = text;
  $('message').className = error ? 'error' : '';
}

async function send(message) {
  try {
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.ok) throw new Error();
    return result;
  } catch {
    status('처리하지 못했어요. 확장 프로그램을 다시 열어 주세요.', true);
    return null;
  }
}

function row(job) {
  const el = $('row').content.firstElementChild.cloneNode(true);
  const done = job.state === 'done';
  const failed = job.state === 'error';
  const direct = job.destination?.kind === 'picked';
  el.title = destinationName(job.destination);
  el.className = done ? 'done' : failed ? 'error' : 'busy';
  el.querySelector('use').setAttribute('href', done ? '#check' : failed ? '#error' : '#wait');
  el.querySelector('h3').textContent = job.title || job.id;
  el.querySelector('h3').title = job.title || job.id;
  const size = !job.size || job.size < 0 ? '' : job.size < 1048576
    ? ' · ' + Math.ceil(job.size / 1024) + ' KB'
    : ' · ' + (job.size / 1048576).toFixed(1) + ' MB';
  el.querySelector('.meta').textContent = states[job.state] + ' · ' + date.format(job.created) + size;
  if (job.message && (failed || job.message !== '인코딩 완료 대기 중')) {
    const detail = el.querySelector('.detail');
    detail.hidden = false;
    detail.textContent = job.message;
  }
  const action = el.querySelector('.job-action');
  if (done || failed) {
    action.hidden = false;
    action.textContent = done ? (direct ? '저장 정보' : '폴더에서 보기') : '저장만 재시도';
    action.onclick = async () => {
      if (done && direct) {
        const detail = el.querySelector('.detail');
        detail.textContent = destinationName(job.destination) + ' / ' + job.filename;
        detail.hidden = !detail.hidden;
      } else if (done) {
        try { await chrome.downloads.show(job.downloadId); }
        catch { status('Chrome 다운로드 기록을 확인해 주세요.', true); }
      } else {
        action.disabled = true;
        if (await send({ action: 'retry', id: job.id })) $('message').hidden = true;
        else action.disabled = false;
      }
    };
  }
  return el;
}

function render(jobs = []) {
  const live = jobs.filter(j => !['done', 'error'].includes(j.state));
  $('hint').hidden = !live.length;
  $('empty').hidden = !!jobs.length;
  $('clear').hidden = live.length === jobs.length;
  $('tools').hidden = $('clear').hidden;
  $('clear').textContent = jobs.some(j => j.state === 'error') ? '완료·실패 내역 지우기' : '완료 내역 지우기';
  $('count').textContent = jobs.length.toString();
  $('jobs').replaceChildren(...jobs.map(row));
}

function showPath(destination) {
  $('destination').textContent = $('destination').title = destinationName(destination);
  $('open').hidden = destination?.kind === 'picked';
}
$('open').onclick = () => chrome.downloads.showDefaultFolder();
const tabs = [...document.querySelectorAll('[role="tab"]')];
function selectTab(next) {
  for (const tab of tabs) {
    const active = tab === next;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !active;
  }
  next.focus();
}
for (const tab of tabs) {
  tab.onclick = () => selectTab(tab);
  tab.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    selectTab(event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs.find(t => t !== tab));
  };
}
$('change-path').onclick = () => selectTab($('tab-location'));
$('clear').onclick = async () => {
  if (await send({ action: 'clear' })) $('message').hidden = true;
};
$('manual').onsubmit = async event => {
  event.preventDefault();
  const id = parseClipUrl($('url').value);
  if (!id) return status('치지직 클립의 전체 주소를 붙여 넣어 주세요.', true);
  const button = $('manual').querySelector('button');
  button.disabled = true;
  const result = await send({ action: 'enqueue', id });
  button.disabled = false;
  if (!result) return;
  $('url').value = '';
  if (result.existing === 'done') status('이미 저장한 클립입니다.');
  else if (result.existing) status('이미 저장 예약된 클립입니다.');
  else status('저장 예약을 추가했어요.');
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.jobs) render(changes.jobs.newValue);
  if (area === 'local' && changes.destination) showPath(changes.destination.newValue);
});
const saved = await chrome.storage.local.get(['jobs', 'destination']);
showPath(saved.destination);
render(saved.jobs);
