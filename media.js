// Resolve only a public clip's muxed MP4. Never persist temporary media URLs.
import { DEFAULT_FOLDER, normalizeSubfolder } from './folders.js';

export const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{5,80}$/.test(id);

export function parseClipUrl(value) {
  const match = /^https:\/\/chzzk\.naver\.com\/(?:clips|embed\/clip)\/([a-z0-9_-]{5,80})\/?(?:[?#].*)?$/i.exec(value.trim());
  return match?.[1] || '';
}

export function makeFilename(job) {
  const date = new Date(job.created);
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(v => String(v).padStart(2, '0')).join('-');
  const title = [...job.title.normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ').trim()].slice(0, 44).join('').replace(/[. ]+$/, '');
  const dest = job.destination ?? DEFAULT_FOLDER;
  const prefix = dest.kind === 'picked' ? '' : normalizeSubfolder(dest.path);
  const name = day + '_' + (title || '클립') + '_' + job.id + '.mp4';
  return prefix ? prefix + '/' + name : name;
}

export class SaveError extends Error {
  constructor(message, retry = false) {
    super(message);
    this.retry = retry;
  }
}

function approvedFile(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
      u.hostname.endsWith('.pstatic.net') && /\.mp4$/i.test(u.pathname);
  } catch {
    return false;
  }
}

const array = value => Array.isArray(value) ? value : value == null ? [] : [value];

export function selectMp4(manifest) {
  const choices = [];
  const periods = array(manifest?.period);
  // Never save a single segment/period as if it were a complete clip.
  if (periods.length !== 1) return null;
  for (const set of array(periods[0]?.adaptationSet)) {
    for (const track of array(set.representation)) {
      if ([set, track].some(node => array(node.contentProtection).length ||
          node.segmentList || node.segmentTemplate)) continue;
      if ((track.mimeType || set.mimeType) !== 'video/mp4') continue;
      const codecs = String(track.codecs || set.codecs || '').toLowerCase();
      if (!/\b(?:avc1|avc3|hev1|hvc1|av01|vp09)\b/.test(codecs) ||
          !/\b(?:mp4a|aac|opus|ac-3|ec-3)\b/.test(codecs)) continue;
      for (const item of array(track.baseURL)) {
        const url = typeof item === 'string' ? item : item?.value;
        if (item?.byteRange || !approvedFile(url)) continue;
        choices.push({ url, pixels: (Number(track.width) * Number(track.height)) || 0,
          bandwidth: Number(track.bandwidth) || 0 });
      }
    }
  }
  return choices.sort((a, b) => b.pixels - a.pixels || b.bandwidth - a.bandwidth)[0]?.url || null;
}

async function getJson(url, isNew) {
  let response;
  try {
    response = await fetch(url, {
      credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(12000), headers: { Accept: 'application/json' }
    });
  } catch {
    throw new SaveError('네트워크 연결을 확인해 주세요.', true);
  }
  if ([401, 403, 451].includes(response.status)) throw new SaveError('재생 권한이 제한된 클립입니다.');
  if (response.status === 410 || (response.status === 404 && !isNew)) {
    throw new SaveError('클립을 찾을 수 없습니다.');
  }
  if (!response.ok) {
    throw new SaveError('재생 정보를 불러오지 못했습니다.', response.status >= 500 ||
      [408, 429, 404].includes(response.status));
  }
  try {
    return await response.json();
  } catch {
    throw new SaveError('재생 정보 형식이 달라졌습니다.');
  }
}

export async function resolveClip(job) {
  if (!validId(job.id)) throw new SaveError('잘못된 클립 주소입니다.');
  const result = await getJson('https://api.chzzk.naver.com/service/v1/play-info/clip/' + job.id,
    job.fromEditor || Date.now() - job.started < 25000);
  const clip = result?.content;
  if (clip?.contentId && clip.contentId !== job.id) throw new SaveError('클립 ID가 일치하지 않습니다.');
  if (clip?.blindType || clip?.adult || clip?.naverOnly || [401, 403, 451].includes(result?.code)) {
    throw new SaveError('공개 재생이 제한된 클립입니다.');
  }
  if (['EXPIRED', 'DELETED', 'FAILED', 'ERROR', 'BLOCKED'].includes(clip?.vodStatus)) {
    throw new SaveError('삭제되었거나 재생할 수 없는 클립입니다.');
  }
  if (clip?.vodStatus !== 'ABR_HLS' || !clip.videoId || !clip.inKey) {
    throw new SaveError('인코딩 완료 대기 중', true);
  }
  const url = new URL('https://apis.naver.com/neonplayer/vodplay/v1/playback/' +
    encodeURIComponent(clip.videoId));
  url.search = new URLSearchParams({ key: clip.inKey, env: 'real', lc: 'ko_KR', cpl: 'ko_KR' });
  const manifest = await getJson(url, job.fromEditor);
  const mp4 = selectMp4(manifest);
  // A new clip can have a ready streaming playlist before its MP4 is available.
  if (!mp4 && job.fromEditor && Date.now() - job.started < 60000) {
    throw new SaveError('MP4 준비 중', true);
  }
  if (!mp4) throw new SaveError('소리가 포함된 단일 MP4를 찾지 못했습니다.');
  return { url: mp4, title: String(clip.contentTitle || job.title || '클립').slice(0, 100) };
}
