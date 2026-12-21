(() => {
  'use strict';
  if (!/^\/clip-editor\/?$/.test(location.pathname)) return;

  // The editor keeps the title, footer and its original submit control mounted
  // behind its result dialog. A share button appears only when a UID is known.
  const shareSelector = '.naver-splugin[data-url], [data-share-url], [data-url][data-append-html]';
  const titleSelector = 'input[class*="_input_"],input[placeholder*="제목"],textarea[placeholder*="제목"]';
  const buttonSelector = 'button, [role="button"], input[type="submit"]';
  const nativeLabel = /^(클립만들기|클립저장|만들기|저장|완료|게시|게시하기|등록|Save|CreateClip|Create|Done|Publish)$/i;
  const caption = el => (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, '');
  const shown = el => el.isConnected && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const disabled = el => el.matches(':disabled, [disabled], [aria-disabled="true"]') || !shown(el);
  let native, pending, relaying = false, scheduled = false, toastTimer;
  const extra = document.createElement('button');
  extra.id = 'chz-save-mp4';
  extra.type = 'button';
  extra.title = '치지직에 게시하고, 인코딩이 끝나면 PC에도 저장합니다';
  const label = document.createElement('span');
  label.textContent = '게시 + MP4 저장';
  extra.append(label);

  const toast = document.createElement('div');
  toast.id = 'chz-save-toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');

  function notify(text, type = 'progress', duration = 0) {
    clearTimeout(toastTimer);
    toast.dataset.state = type;
    toast.textContent = text;
    if (!toast.isConnected) document.body.append(toast);
    if (duration) toastTimer = setTimeout(() => toast.remove(), duration);
  }

  function originalButton() {
    const buttons = [...document.querySelectorAll(buttonSelector)].filter(el => el !== extra && shown(el));
    const footerButtons = buttons.filter(el => el.closest('[class*="_footer_"]') &&
      (el.matches('[class*="_button_"]') || nativeLabel.test(caption(el))));
    if (footerButtons.length === 1 && document.querySelector(titleSelector)) return footerButtons[0];
    if (!document.querySelector(titleSelector)) return null;
    const matches = buttons.filter(el => nativeLabel.test(caption(el)));
    return matches.length === 1 ? matches[0] : null;
  }

  function shareIds() {
    const ids = new Set();
    for (const el of document.querySelectorAll(shareSelector)) {
      const value = el.getAttribute('data-url') || el.getAttribute('data-share-url') || '';
      const match = /^https:\/\/chzzk\.naver\.com\/clips\/([A-Za-z0-9_-]{5,80})\/?(?:[?#].*)?$/.exec(value);
      if (match) ids.add(match[1]);
    }
    return ids;
  }

  function reset(message = '') {
    if (pending?.saving) return;
    clearTimeout(pending?.timer);
    pending = null;
    if (message) notify(message, 'warning', 9500);
    else toast.remove();
    sync();
  }

  async function reserve(job, id) {
    job.saving = true;
    clearTimeout(job.timer);
    notify('게시 완료 · 저장 예약 중입니다');
    try {
      const result = await chrome.runtime.sendMessage({ action: 'enqueue', id, title: job.title });
      if (!result?.ok) throw new Error();
      notify('저장 예약됨 · 이 창을 닫아도 됩니다', 'success', 8000);
    } catch {
      notify('게시 완료 · 저장 예약 실패. 확장 메뉴에서 클립 주소로 저장하세요.', 'warning', 15000);
    }
    // Never re-submit a published clip, even if writing to extension storage failed.
    extra.disabled = true;
    label.textContent = '게시 완료';
  }

  function checkResult() {
    if (!pending || pending.saving) return;
    const fresh = [...shareIds()].filter(id => !pending.before.has(id));
    if (fresh.length === 1) {
      void reserve(pending, fresh[0]);
    } else if (fresh.length > 1) {
      reset('클립을 구분할 수 없어요. 확장 메뉴에 해당 클립 주소를 넣어 주세요.');
    }
  }

  function sync() {
    if (pending) checkResult();
    if (!native?.isConnected || !shown(native)) native = originalButton();
    if (!native) {
      if (extra.isConnected) extra.remove();
      return;
    }
    if (native.parentElement !== extra.parentElement) native.after(extra);
    const locked = Boolean(pending) || disabled(native);
    if (extra.disabled !== locked) extra.disabled = locked;
    const text = pending ? pending.saving ? '게시 완료' : '게시 확인 중' : '게시 + MP4 저장';
    if (label.textContent !== text) label.textContent = text;
  }

  extra.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (!event.isTrusted || pending || !native?.isConnected || disabled(native)) return;
    const field = document.querySelector(titleSelector);
    if (field?.validity && !field.validity.valid) {
      field.reportValidity();
      return;
    }
    pending = { before: shareIds(), title: field?.value.trim().slice(0, 100) || '', saving: false };
    pending.timer = setTimeout(() => {
      checkResult();
      if (pending && !pending.saving) reset('게시 결과를 확인해 주세요. 이미 게시했다면 확장 메뉴에서 주소로 저장하세요.');
    }, 30000);
    sync();
    notify('게시 확인 중 · 저장 예약까지 창을 열어 두세요');
    try {
      relaying = true;
      native.click(); // Let the editor validate, show its dialogs and submit exactly once.
    } catch {
      reset('치지직에서 게시 결과를 확인해 주세요.');
    } finally {
      relaying = false;
    }
  });

  // A fresh, independent native submit must never inherit a previous save request.
  window.addEventListener('click', event => {
    if (!pending || pending.saving || relaying) return;
    const clicked = event.target.closest?.(buttonSelector);
    if (!clicked || clicked === extra) return;
    if (clicked === native || nativeLabel.test(caption(clicked)) ||
        /^(확인|취소|닫기|Cancel|Close|OK)$/i.test(caption(clicked))) reset();
  }, true);
  document.addEventListener('input', e => {
    if (pending && !pending.saving && e.target.matches?.(titleSelector)) reset();
  }, true);
  document.addEventListener('invalid', () => {
    if (pending && !pending.saving) reset();
  }, true);
  new MutationObserver(records => {
    if (pending && !pending.saving) checkResult();
    if (scheduled || records.every(r => r.target === extra || toast.contains(r.target))) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      sync();
    });
  }).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['disabled', 'aria-disabled', 'data-url', 'data-share-url', 'hidden']
  });
  sync();
})();
