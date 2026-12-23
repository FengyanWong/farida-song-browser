export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
// When focus moves, holding Enter must not activate the newly focused control.
export function preventRepeatedEnter(event) {
  if (event.key==='Enter' && event.repeat) event.preventDefault();
}
const htmlSpecial = /[&<>"']/g;
const htmlEntities = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'};
const htmlEntity = char => htmlEntities[char];
export function escape(value) {
  const text = String(value ?? '');
  // Most titles and uploader names can be used unchanged.
  return text.search(htmlSpecial) < 0 ? text : text.replace(htmlSpecial, htmlEntity);
}
const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
export function avatarInitial(name) {
  if (!name) return '';
  if (graphemes) return graphemes.segment(name).containing(0).segment;
  return String.fromCodePoint(name.codePointAt(0));
}
const paths = {
  play:'<path d="m8 4 12 8-12 8Z"/>',
  music:'<path d="M9 18V5l12-2v13M9 8l12-2"/><ellipse cx="6" cy="18" rx="3" ry="3"/><ellipse cx="18" cy="16" rx="3" ry="3"/>',
  star:'<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z"/>',
  inbox:'<path d="M4 5h16l2 11v4H2v-4Zm-2 11h6l2 3h4l2-3h6M8 9h8"/>',
  layers:'<path d="m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5"/>',
  settings:'<path d="m9 3-1 3-3 1-2 5 2 5 3 1 1 3h6l1-3 3-1 2-5-2-5-3-1-1-3Z"/><circle cx="12" cy="12" r="3"/>',
  search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  refresh:'<path d="M20 7a9 9 0 0 0-15-2L2 8m0-5v5h5M4 17a9 9 0 0 0 15 2l3-3m0 5v-5h-5"/>',
  download:'<path d="M12 3v12m-5-5 5 5 5-5M4 15v6h16v-6"/>',
  upload:'<path d="M12 16V3m-5 5 5-5 5 5M4 15v6h16v-6"/>',
  external:'<path d="M14 3h7v7m0-7L10 14M10 3H3v18h18v-7"/>',
  sliders:'<path d="M4 4v5m0 6v5m8-16v10m0 6v-1m8-15v3m0 6v7M1 9h6m2 5h6m2-7h6"/>',
  'arrow-down':'<path d="M12 4v16m-5-5 5 5 5-5"/>',
  'chevron-left':'<path d="m15 5-7 7 7 7"/>',
  'chevron-right':'<path d="m9 5 7 7-7 7"/>',
  'chevron-down':'<path d="m6 9 6 6 6-6"/>',
  user:'<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>',
  database:'<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
  plus:'<path d="M12 4v16M4 12h16"/>',
  x:'<path d="m6 6 12 12M6 18 18 6"/>',
  more:'<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  check:'<path d="m4 12 5 5L20 6"/>',
};
export function icon(name) { return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.music}</svg>`; }
export function hydrateIcons(root = document) { $$('[data-icon]', root).forEach(el => el.innerHTML = icon(el.dataset.icon)); }
export async function copyClipLinks(api, clipIds, isCurrent) {
  const lookup=api('/api/playlists/copy-links',{method:'POST',body:JSON.stringify({clip_ids:clipIds})})
    .then(({links,skipped})=>({text:links.join('\n'),count:links.length,skipped}));
  let copied=false;
  if (navigator.clipboard?.write && typeof ClipboardItem==='function') {
    // Start the clipboard operation inside the click gesture. The part numbers
    // come from SQLite asynchronously, and a closed editor must not copy them.
    const data=lookup.then(({text})=>{
      if (!text || !isCurrent()) throw new Error('没有可复制的链接');
      return new Blob([text],{type:'text/plain'});
    });
    data.catch(()=>{}); // Permission can be denied before the browser reads the item.
    try {
      await navigator.clipboard.write([new ClipboardItem({'text/plain':data})]);
      copied=true;
    } catch {}
  }
  const result=await lookup;
  if (!isCurrent()) return null;
  if (result.text && !copied) {
    try {await navigator.clipboard.writeText(result.text);copied=true;} catch {}
  }
  return isCurrent()?{...result,copied}:null;
}
let toastTimer;
export function toast(message, link) {
  const el = $('#toast');
  el.textContent = message;
  if (link && /^https:\/\/www\.bilibili\.com\/video\/BV[0-9A-Za-z]{10}\/\?p=[1-9]\d*$/.test(link)) {
    const a = document.createElement('a'); a.href = link; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = '打开原视频'; el.append(a);
  }
  el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, link ? 15000 : 4000);
}
const dateOptions = {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false};
const displayTime = new Intl.DateTimeFormat('zh-CN', dateOptions);
const preciseTime = new Intl.DateTimeFormat('zh-CN', {...dateOptions,second:'2-digit'});
export function dateTime(value, seconds=false) {
  if (!value && value!==0) return '尚无记录';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '未知时间' : (seconds ? preciseTime : displayTime).format(date);
}
