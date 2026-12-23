import { $, $$, escape as e, avatarInitial, icon, hydrateIcons, toast, dateTime, copyClipLinks, preventRepeatedEnter } from './ui.js';
import { Pet } from './pet.js';
import { AccountLogin } from './account.js';
import { AppLifetime } from './lifetime.js';
import { PlaylistPlayer } from './player.js';
import { MiniPlayer } from './mini-player.js';
import { connectMediaControls } from './media-controls.js';

hydrateIcons();
const pet = new Pet(); pet.initialize();
const appLifetime = new AppLifetime(finishQuit);
const state = {view:'catalog',filter:'included',page:1,pageSize:40,overview:null,clips:null,token:null,preview:false,stopping:false,exited:false,selected:new Map(),expandedGroups:new Set(),grouped:false,editSource:null,request:0};
const failedCovers = new Set();
const clipFilters = {included:'已收录',bookmarked:'星标收藏',needs_review:'待确认',all:'全部候选',excluded:'已排除'};
const labels = {queued:'等待采集',running:'采集中',paused:'访问受限',failed:'采集未完成',interrupted:'上次运行中断',cancelled:'已取消',completed:'已完成'};
const sourceTypes = {uploader:'UP 主',season:'合集',series:'系列列表',favorites:'收藏夹',search:'标签发现',songlist:'整理歌单'};
let pollTimer, lastOverview, polling = false, refreshCatalog = false;
let connecting=false, sessionRetried=false, sessionRetryTimer;
function schedulePoll(delay) {
  clearTimeout(pollTimer);
  if (!state.stopping && !document.hidden) pollTimer = setTimeout(poll, delay);
}
document.addEventListener('visibilitychange', () => {
  clearTimeout(pollTimer);
  if (!document.hidden && !state.stopping && !state.token && !$('#connection-retry').hidden) {
    initializeApp();
  } else if (!document.hidden && state.token && !state.stopping) {
    refreshCatalog = true;
    schedulePoll(0);
  }
});

const invalidResponse='本地服务返回异常，请重新启动应用。';
async function api(path, {asBlob=false, asText=false, ...options}={}) {
  if (state.exited) throw new Error('应用已退出。');
  const response=await fetch(path,{...options,headers:{'Content-Type':'application/json','X-Farida-Token':state.token || '',...options.headers}});
  if (asBlob && response.ok) return response.blob();
  let data;try {data=asText && response.ok ? await response.text() : await response.json();}catch {throw new Error(invalidResponse);}
  if (!response.ok) {const error=new Error(typeof data.detail==='string'?data.detail:'请检查输入内容后重试。');error.status=response.status;error.category=response.headers.get('X-Farida-Error');throw error;}
  return data;
}
function notice(message, error=false) { const el=$('#notice');el.textContent=message;el.hidden=!message;el.classList.toggle('error',error); }
let overviewNotice;
function showOverviewError(message) {
  notice(message,true);
  overviewNotice=$('#notice').firstChild;
}
let actionError;
function showActionError(message,action,id) {
  notice(message,true);toast(message);
  if (action) actionError={action,id,notice:$('#notice').firstChild,toast:$('#toast').firstChild};
}
function clearActionError(action,id) {
  if (actionError?.action!==action || actionError.id!==id) return;
  // A later action may have replaced either message, even with the same text.
  if (actionError.notice?.isConnected) notice('');
  if (actionError.toast?.isConnected) $('#toast').hidden=true;
  actionError=null;
}
function showConnection(message, color) {
  const label=$('#connection-label');
  if (label.textContent===message) return;
  label.textContent=message;
  $('.status-dot').style.background=color;
}
let initialViewReady = false;
const accountLogin = new AccountLogin(api, async()=>{
  notice('');
  if(initialViewReady)await refresh();
});
let detailRequest=0,pendingDetailButton;
function cancelPendingDetail() { ++detailRequest;pendingDetailButton=null; }
const playlistPlayer = new PlaylistPlayer(api, requestParameters, selectedClips,
  ()=>accountLogin.canCollect() && !state.stopping, cancelPendingDetail);
const miniPlayer = new MiniPlayer(playlistPlayer);
connectMediaControls(playlistPlayer);
function finishQuit() {
  if (state.exited) return;
  state.stopping=true;state.exited=true;++state.request;
  clearTimeout(pollTimer);clearTimeout(sessionRetryTimer);clearTimeout(searchTimer);
  appLifetime.stop();
  pet.setPageActive(false);
  playlistPlayer.persistenceSuspended=true;
  playlistPlayer.stop();
  accountLogin.stop();
  $$('[data-quit-app]').forEach(button=>button.disabled=true);
  $$('dialog[open]').forEach(dialog=>dialog.close());
  $('#shutdown-dialog').showModal();
  showConnection('应用已退出','var(--muted)');
}
async function quitApp() {
  if(state.stopping)return;
  state.stopping=true;playlistPlayer.updateResumeButton();clearTimeout(pollTimer);
  $$('[data-quit-app]').forEach(button=>button.disabled=true);
  try {
    await playlistPlayer.persistPreferences();
    await playlistPlayer.remember({includePending:true});
    if (state.exited) return;
    await api('/api/shutdown',{method:'POST'});
    finishQuit();
  } catch(error) {
    if (state.exited) return;
    state.stopping=false;playlistPlayer.updateResumeButton();schedulePoll(10000);
    $$('[data-quit-app]').forEach(button=>button.disabled=false);
    toast(error.message);
  }
}
$$('[data-quit-app]').forEach(button=>button.onclick=quitApp);
$('#shutdown-dialog').addEventListener('cancel',event=>event.preventDefault());
document.addEventListener('farida-auth-change',event=>{
  renderJob();
  if (event.detail?.switched) playlistPlayer.stop();
  else if (!accountLogin.canCollect()) playlistPlayer.stop(accountLogin.loggingOut);
  else playlistPlayer.updateResumeButton();
  if(state.view==='sources')renderSources();
});
const searchLimitMessage = '搜索内容最多 2,048 个字符。请缩短分享文字或删除链接中的跟踪参数，并保留分 P 参数。';
const searchInput = $('#search');
function catalogSearchValue() {
  const value = searchInput.value;
  // Match the API's whitespace test for valid ordinary searches. Longer input still needs validation.
  return value.length<=500 && /^[\p{White_Space}\u001c-\u001f]*$/u.test(value) ? '' : value;
}
// The input method can show a draft while the catalog still uses its last committed text.
let catalogQuery = catalogSearchValue(), composingSearch = false, searchTimer;
function parameters() {
  const query = catalogQuery;
  // Browser lengths count UTF-16 code units; the API limits Unicode characters.
  if (query.length > 2048 && (query.length > 4096 || [...query].length > 2048)) return null;
  const result=new URLSearchParams({status:state.filter==='bookmarked'?'all':state.filter,sort:$('#sort').value,page:state.page,page_size:state.pageSize});
  if (query) result.set('q',query);
  const inputs={source_id:'#source-filter',uploader:'#uploader-filter'};
  for(const [key,selector] of Object.entries(inputs)) if($(selector).value) result.set(key,$(selector).value);
  for(const key of ['after','before']){
    const value=$('#'+key).value;
    if(!value)continue;
    const boundary=new Date(value+'T00:00:00');
    // The midnight after a local date can be 23 or 25 hours from its start.
    if(key==='before')boundary.setHours(24,0,0,0);
    const year=boundary.getUTCFullYear();
    if(year>=1 && year<=9999){
      result.set(key,boundary.toISOString());
      if(key==='before')result.set('before_exclusive','true');
    }else{
      // At either calendar limit, local midnight can fall outside the API's UTC years.
      result.set(key,value);
    }
  }
  if(state.filter==='bookmarked')result.set('bookmarked','true');
  if(state.grouped)result.set('grouped','true');
  return result;
}
function requestParameters() {
  const params = parameters();
  if (!params) throw new Error(searchLimitMessage);
  return params;
}
function saveRoute(rememberView=false) {
  const hash='#'+state.view+(state.filter==='included'?'':'?filter='+state.filter);
  if(location.hash===hash)return;
  if(rememberView)history.pushState(null,'',hash);
  else history.replaceState(null,'',hash);
}
function readRoute() {
  if (state.stopping) return;
  const [view,query]=location.hash.slice(1).split('?');
  const filter=({bookmarks:'bookmarked',review:'needs_review'})[view] || new URLSearchParams(query).get('filter');
  const nextFilter=Object.hasOwn(clipFilters,filter)?filter:'included';
  if(nextFilter!==state.filter) {
    state.filter=nextFilter;state.page=1;state.expandedGroups.clear();clearSelection();
  }
  setView(view);
}
function setView(view, rememberView=false) {
  if(!['catalog','sources'].includes(view))view='catalog';
  if (state.view!==view) {
    cancelPendingDetail();
    playlistPlayer.cancelPendingEdit();
  }
  state.view=view;closePageJump();
  $$('.nav-item').forEach(el=>{el.classList.toggle('active',el.dataset.view===view);if(el.dataset.view===view)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');});
  const names={catalog:'片段收藏',sources:'采集来源'};
  $('#page-title').innerHTML=e(names[view])+'<span class="title-dot">.</span>';
  $('#catalog-view').hidden=view==='sources';$('#sources-view').hidden=view!=='sources';
  $('#clip-filter').value=state.filter;$('#export-button').hidden=view==='sources';
  saveRoute(rememberView);renderJob();
  if(view==='sources'){
    ++state.request;
    if(searchTimer!==undefined) resetCatalogPage();
    clearCatalogError();
    renderSources();
    // Reuse a successful startup check. Later visits and failed checks still read local status.
    if (initialViewReady || !accountLogin.auth || !accountLogin.canCollect()) accountLogin.refresh();
  }else loadClips();
}
const filterOptions=new WeakMap();
function optionList(selector, rows, getValue, getLabel, first) {
  const el=$(selector), previous=filterOptions.get(el);
  if (previous?.length===rows.length &&
      rows.every((r,i)=>previous[i].value===getValue(r) && previous[i].label===getLabel(r))) return;
  // Keep only the displayed fields. Source edits can change the overview between polls.
  const options=rows.map(r=>({value:getValue(r),label:getLabel(r)}));
  const selected=el.value;
  el.innerHTML=`<option value="">${first}</option>`+options.map(r=>`<option value="${e(r.value)}">${e(r.label)}</option>`).join('');
  filterOptions.set(el,options);
  if (selected) {
    el.value=selected;
    if (el.selectedIndex<0) el.selectedIndex=0;
  }
}
let overviewRequest = 0;
async function loadOverview() {
  const request = ++overviewRequest;
  let signature;
  try {
    signature = await api('/api/overview?compact=true',{asText:true});
  } catch (error) {
    if (request !== overviewRequest || state.stopping) return;
    throw error;
  }
  // A poll started before a manual update may finish after its newer snapshot.
  if (request !== overviewRequest || state.stopping) return;
  // Compare the server's JSON directly so identical polls skip both parsing and re-encoding.
  const changed=signature!==lastOverview;
  const previous=state.overview;
  let o=previous;
  if (changed) {
    try {o=JSON.parse(signature);} catch {throw new Error(invalidResponse);}
  }
  schedulePoll(o.jobs.some(j=>['running','queued'].includes(j.state)) ? 1500 : 10000);
  showConnection('本地运行 · 自动保存','var(--green)');
  if (overviewNotice?.isConnected) notice('');
  overviewNotice=null;
  if (!changed) return;
  lastOverview = signature;
  for (const source of o.sources) source.id=String(source.id_text ?? source.id);
  state.overview = o;
  if (o.included!==previous?.included) {
    $('#nav-included').textContent=o.included;
    $('#count-included').textContent=o.included.toLocaleString();
  }
  if (o.submissions!==previous?.submissions) $('#count-submissions').textContent=o.submissions.toLocaleString();
  for (const option of $('#clip-filter').options) {
    const key=option.value==='all'?'entries':option.value;
    if (o[key]!==previous?.[key]) option.textContent=`${clipFilters[option.value]} (${o[key]})`;
  }
  const configured=o.sources.filter(s=>s.enabled && s.source_type!=='search');const complete=configured.filter(s=>s.last_complete_scan_at);
  const summary=$('#coverage-summary'), coverage=complete.length?`${complete.length} / ${configured.length} 个来源完成过完整扫描`:'尚未完成完整扫描';
  if (summary.textContent!==coverage) summary.textContent=coverage;
  optionList('#source-filter',o.sources,s=>s.id,s=>s.display_name,'全部来源');
  optionList('#uploader-filter',o.uploaders,s=>s.uid,s=>s.name,'全部 UP 主');
  renderJob();if(state.view==='sources')renderSources();
  return o;
}
// The server confirmed the change. Only the overview needs to be retried.
async function refreshAfterChange(message) {
  const previous=state.overview?.jobs[0];
  const updated=await loadOverview().catch(error=>showOverviewError(message+error.message));
  // A scan can finish before this read, even when a bookmark supersedes the
  // original progress request. The next poll would see no change.
  const job=updated?.jobs[0];
  if (!job || state.view!=='catalog' || ['running','queued'].includes(job.state)) return;
  if (previous && job.id===previous.id && job.state===previous.state && job.heartbeat===previous.heartbeat) return;
  refreshCatalog=true;
  if (!polling && !document.hidden && searchTimer===undefined) loadClips();
}
let displayedCatalogScope, catalogLoadError, bookmarksDuringRead;
// Catalog edits and restores can change results without changing any overview counts.
let catalogChannel;
try { catalogChannel=new BroadcastChannel('farida-catalog'); } catch {}
catalogChannel?.addEventListener('message',async ({data})=>{
  if (state.stopping) return;
  if (data?.restored) {
    heldSpace=null;
    cancelPendingDetail();
    clearSelection();
  }
  const id=data?.titleId ?? (state.filter==='bookmarked' ? data?.bookmarkId : undefined);
  const selection=state.selected.get(id);
  if (selection) {
    // A selection may be off-page. Check the saved state because writes can reply out of order.
    const request=Symbol(), previous=selection.clip;
    selection.catalogRequest=request;
    try {
      const clip=await api('/api/clips/'+encodeURIComponent(id));
      if (selection.catalogRequest===request && state.selected.get(id)===selection) {
        if (state.filter==='bookmarked' && !clip.bookmarked) {
          state.selected.delete(id);updateSelection();
        } else if (selection.clip===previous) selection.clip={...previous,display_song_title:clip.display_song_title};
      }
    } catch { /* Keep the selection and still refresh the catalog. */ }
  }
  refreshCatalog=true;
  if (initialViewReady && state.view==='catalog' && !document.hidden && !state.stopping &&
      searchTimer===undefined && (!bookmarksDuringRead || data?.restored)) loadClips();
});
let retryCatalog=false;
let requestedCatalogScope, requestedCatalogPage;
const pendingBookmarks=new Set();
function showCatalogError(message) {
  catalogLoadError=message;
  notice(message,true);
}
function clearCatalogError() {
  if (catalogLoadError && $('#notice').textContent===catalogLoadError) notice('');
  catalogLoadError=null;
}
function catalogScope(params) {
  if (!params) return null;
  const scope=new URLSearchParams(params);
  scope.delete('page');
  return scope.toString();
}
const sortSelect=$('#sort');
const sortButtons=$$('th .column-sort');
function showColumnOrder(order) {
  for(const button of sortButtons){
    const {first,reverse}=button.dataset,header=button.closest('th');
    if(order===first || order===reverse){
      const ascending=['oldest','title','uploader'].includes(order);
      header.setAttribute('aria-sort',ascending?'ascending':'descending');
    }else header.removeAttribute('aria-sort');
    const next=sortSelect.value===first?reverse:first;
    button.title=sortSelect.querySelector('option[value="'+next+'"]').textContent;
  }
}
for(const button of sortButtons){
  button.onkeydown=preventRepeatedEnter;
  button.onclick=()=>{
    const {first,reverse}=button.dataset;
    sortSelect.value=sortSelect.value===first?reverse:first;
    filtersChanged();
  };
}
showColumnOrder(sortSelect.value);
function guardCatalogResults(scope, {pendingSearch=false}={}) {
  // A background refresh of the same results keeps an outstanding Details click valid.
  if (scope!==requestedCatalogScope || state.page!==requestedCatalogPage) {
    cancelPendingDetail();
    requestedCatalogScope=scope;
    requestedCatalogPage=state.page;
  }
  const stale=displayedCatalogScope!==undefined && displayedCatalogScope!==scope;
  $('#clip-rows').inert=stale;
  $('#select-page').inert=stale;
  $('.table-footer').inert=stale;
  $('#bulk-bar').inert=stale;
  if (stale && !pendingSearch) clearSelection();
}
async function loadClips({retry=false}={}) {
  refreshCatalog=false;
  retryCatalog=false;
  // An immediate load (e.g. Export) runs the pending search before its timer can supersede it.
  if (searchTimer!==undefined) resetCatalogPage();
  const request=++state.request, params=parameters(), scope=catalogScope(params);
  const newerBookmarks=new Map();bookmarksDuringRead=newerBookmarks;
  guardCatalogResults(scope);
  try {
    if (!params) throw new Error(searchLimitMessage);
    params.set('compact','true');
    const result=await api('/api/clips?'+params);
    if (request!==state.request) return;
    if (scope!==catalogScope(parameters())) {
      // A search draft interrupted a refresh of the visible rows. Undo must fetch their updates.
      if (searchTimer!==undefined && scope===displayedCatalogScope) refreshCatalog=true;
      return;
    }
    // The database may have answered this GET before a star update was committed.
    if (newerBookmarks.size && params.has('bookmarked')) return loadClips();
    if (newerBookmarks.size) for (const item of result.items) {
      if (newerBookmarks.has(item.id)) item.bookmarked=newerBookmarks.get(item.id);
    }
    const lastPage = Math.max(1, Math.ceil(result.total/state.pageSize));
    if (state.page > lastPage) {
      state.page = lastPage;
      if (result.total) return loadClips();
      result.page=lastPage;
    }
    const focus=scope===displayedCatalogScope && state.view==='catalog' ? catalogFocus(result.page) : null;
    displayedCatalogScope=scope;
    showColumnOrder(params.get('sort'));
    state.clips=result;
    let remaining=state.selected.size;
    for (let index=0;remaining && index<result.items.length;index++) {
      const clip=result.items[index];
      if (!state.selected.has(clip.id)) continue;
      selectClip(clip,index,true);
      remaining--;
    }
    const focusBeforeRender=document.activeElement;
    renderClips();
    guardCatalogResults(scope);
    if (focus) restoreCatalogFocus(focus);
    else if (lastPage===1 && focusBeforeRender?.closest('#page-controls, #page-jump')) {
      // A refresh can hide the jump form and disable every paging button.
      ($('#clip-rows input[type=checkbox]') || $('#clip-filter')).focus();
    }
    clearCatalogError();
    return focusBeforeRender;
  } catch(error) {
    if (request!==state.request) return;
    // Retry stale rows once, but leave a failed page change for the user to retry.
    const displayedPage=scope===displayedCatalogScope ? state.clips?.page : undefined;
    const canRetry=!retry && (error.status>=500 || error instanceof TypeError);
    if (scope!==catalogScope(parameters())) {
      // Undo can keep the current rows. A committed search clears this retry when it loads.
      if (searchTimer!==undefined && displayedPage===state.page) retryCatalog=canRetry;
      return;
    }
    retryCatalog=canRetry && (!displayedPage || displayedPage===state.page);
    state.page=displayedPage || 1;
    guardCatalogResults(scope);
    showCatalogError(error.message);
  } finally {
    if (bookmarksDuringRead===newerBookmarks) bookmarksDuringRead=null;
  }
}
function coverImage(raw) {
  let src='';
  if(typeof raw==='string' && raw.trim()) {
    try {
      const url=new URL(raw,location.origin);
      const bili=['http:','https:'].includes(url.protocol) && url.hostname.endsWith('.hdslb.com') && !url.port;
      if(bili && url.protocol==='http:')url.protocol='https:';
      const demo=state.preview && url.origin===location.origin && url.pathname==='/assets/demo-cover.svg';
      if((bili || demo) && !url.username && !url.password)src=url.href;
    } catch { /* Missing or malformed covers use the same quiet placeholder. */ }
  }
  if (src && failedCovers.has(src)) {
    return `<button type="button" class="clip-cover" data-retry-cover="${e(src)}" aria-label="重新加载封面" title="封面暂时无法加载，点击重试">${icon('refresh')}</button>`;
  }
  const label=src?'视频封面':'暂无封面';
  return `<span class="clip-cover" role="img" aria-label="${label}" title="${label}">${icon('music')}${src?`<img src="${e(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" width="104" height="59">`:''}</span>`;
}
document.addEventListener('error',event=>{
  if(!event.target.matches?.('.clip-cover img'))return;
  const img=event.target;
  failedCovers.add(img.src);
  img.parentElement.outerHTML=coverImage(img.src);
},true);

function retryCovers(src) {
  if (src) failedCovers.delete(src);
  else failedCovers.clear();
  for (const cover of $$('#clip-rows [data-retry-cover]')) {
    if (!src || cover.dataset.retryCover === src) {
      // Other parts may share this artwork. Native lazy loading still applies.
      if (cover === document.activeElement) {
        cover.closest('tr')?.querySelector('a.row-title, [data-detail]')?.focus({preventScroll:true});
      }
      cover.outerHTML = coverImage(cover.dataset.retryCover);
    }
  }
}
$('#clip-rows').addEventListener('click', event => {
  const cover = event.target.closest('[data-retry-cover]');
  if (cover) retryCovers(cover.dataset.retryCover);
});
function retryCoversOnReconnect() {
  if (!failedCovers.size || state.stopping || !navigator.onLine) return;
  if (document.hidden) {
    document.addEventListener('visibilitychange', retryCoversOnReconnect, {once:true});
    return;
  }
  retryCovers();
}
window.addEventListener('online', retryCoversOnReconnect);
function clipRows(items,startIndex=0) {
  let dateMarkup, coverMarkup;
  return items.map((clip,index)=>{
    // Adjacent parts often share both the upload time and the cover.
    if (!index || clip.published_at!==items[index-1].published_at) {
      const dates=dateTime(clip.published_at).split(' ');
      dateMarkup=`${e(dates[0])}<small>${e(dates.slice(1).join(' '))}</small>`;
    }
    if (!index || clip.thumbnail_url!==items[index-1].thumbnail_url) coverMarkup=coverImage(clip.thumbnail_url);
    const target=clip.playback_url;
    const escapedId=e(clip.id);
    const escapedSongTitle=e(clip.display_song_title);
    const escapedRawTitle=e(clip.raw_title);
    const title=target?`<a class="row-title" href="${e(target)}" target="_blank" rel="noopener noreferrer" data-play="${escapedId}" title="在此页面播放">${escapedSongTitle}</a>`:`<span class="row-title">${escapedSongTitle}</span>`;
    const status=clip.inclusion_status!=='included'?`<span class="badge ${clip.inclusion_status==='needs_review'?'warn':'muted'}">${clip.inclusion_status==='needs_review'?'待确认':'已排除'}</span>`:'';
    return `<tr data-row-key="clip:${escapedId}"><td class="check-col"><input type="checkbox" data-select="${escapedId}" value="${startIndex+index}" aria-label="选择 ${escapedSongTitle}" ${state.selected.has(clip.id)?'checked':''}></td><td><div class="clip-content">${coverMarkup}<div class="clip-text">${title}<div class="row-subtitle">${clip.part_count>1?`<span class="part-badge">P${e(clip.part_number)}</span>`:''}<span class="original-title" title="${escapedRawTitle}">${clip.raw_title!==clip.display_song_title?escapedRawTitle:''}</span>${status}${clip.has_curated_credit?'<span class="badge">歌单 · CLANNADOR</span>':''}${!target?'<span class="badge warn">当前不可用</span>':''}</div></div></div></td><td class="row-uploader-cell"><span class="row-uploader" title="UID ${e(clip.uploader_uid)}">${e(clip.uploader_name)}</span></td><td class="row-date">${dateMarkup}</td><td><div class="row-actions"><button class="icon-button ${clip.bookmarked?'active':''}" data-bookmark="${escapedId}" aria-label="收藏 ${escapedSongTitle}" aria-pressed="${!!clip.bookmarked}" ${pendingBookmarks.has(clip.id)?'aria-disabled="true"':''} title="${clip.bookmarked?'取消收藏':'收藏'}">${icon('star')}</button><button class="icon-button" data-detail="${escapedId}" aria-label="查看 ${escapedSongTitle} 的详情" title="详情与修正">${icon('more')}</button></div></td></tr>`;
  }).join('');
}
function currentBookmarkButton(button) {
  if (button.isConnected) return button;
  return $('#clip-rows').querySelector(`[data-bookmark="${CSS.escape(button.dataset.bookmark)}"]`);
}
const catalogRowActions=['select','retry-cover','play','bookmark','detail','select-group','group','play-group'];
function catalogFocus(nextPage) {
  const control=document.activeElement;
  const row=control?.closest('#clip-rows [data-row-key]');
  if (!row) return null;
  const action=catalogRowActions.find(name=>control.hasAttribute('data-'+name));
  if (!action) return null;
  const selector=`[data-row-key="${CSS.escape(row.dataset.rowKey)}"] [data-${action}]`;
  const page=state.clips.page;
  if (action==='detail' || (action==='bookmark' && state.filter==='bookmarked')) {
    // A review or a removed favorite can erase the focused row or its entire page.
    const itemIndex=Number(row.querySelector('[data-select]').value);
    const group=state.clips.groups?.findIndex(g=>itemIndex<g.startIndex+g.count);
    // The table omits collapsed recordings but includes one header per group.
    const index=row.sectionRowIndex-(group===undefined?0:group+1);
    return {selector, neighbor:{action,index,group,page}};
  }
  return nextPage===page ? {selector} : null;
}
function restoreCatalogFocus(previous) {
  let target=$('#clip-rows').querySelector(previous.selector);
  const {neighbor}=previous;
  if (!target && neighbor) {
    const controls=$$(`#clip-rows [data-${neighbor.action}]`), groups=$$('#clip-rows [data-group]');
    const index=state.clips.page<neighbor.page ? controls.length-1 : Math.min(neighbor.index,controls.length-1);
    target=controls[index] || groups[Math.min(neighbor.group??0,groups.length-1)] || $('#clip-filter');
  }
  target?.focus({preventScroll:true});
}
// Replacing a focused control between Space down and up cancels its native click.
let heldSpace;
function groupClipIds(input) {
  return state.clips.groups[Number(input.dataset.selectGroup)].clip_ids;
}
$('#catalog-view').addEventListener('keydown',event=>{
  // A held key can retry a failed edit or activate a new control after focus moves.
  if (event.target.matches('#filter-button,#reset-filters,#play-all,#play-selected,#playlist-play,[data-bulk],[data-group],[data-play-group],[data-bookmark],[data-detail]'))
    preventRepeatedEnter(event);
});
$('#clip-rows').addEventListener('keydown',event=>{
  if (event.key!==' ' || event.repeat || event.defaultPrevented) return;
  const original=event.target.closest('input[data-select],input[data-select-group],button[data-group],button[data-play-group],'+
    'button[data-detail],button[data-retry-cover],button[data-bookmark]:not([aria-disabled="true"])');
  const focus=original && catalogFocus(state.clips.page);
  heldSpace=focus && {original,selector:focus.selector};
  if (heldSpace && original.dataset.playGroup!==undefined) heldSpace.catalog=state.clips;
  if (heldSpace && original.dataset.selectGroup!==undefined) {
    // A group can keep its name and size while its recordings change.
    const selection=new Map();
    for (const id of groupClipIds(original)) selection.set(id,state.selected.has(id));
    heldSpace.selection=selection;
  }
});
window.addEventListener('blur',()=>{heldSpace=null;});
document.addEventListener('focusin',event=>{
  if (heldSpace && !event.target.matches(heldSpace.selector)) heldSpace=null;
});
document.addEventListener('keyup',event=>{
  if (event.key!==' ') return;
  const {original,selector,selection,catalog}=heldSpace||{},control=event.target;
  heldSpace=null;
  if (!original || original.isConnected || event.defaultPrevented || control!==document.activeElement ||
      !control.matches(selector)) return;
  event.preventDefault();
  if (catalog) {
    // A new order or unavailable recording can change which version starts playing.
    const before=catalog.groups[Number(original.dataset.playGroup)];
    const after=state.clips.groups[Number(control.dataset.playGroup)];
    if (before.count!==after.count) return;
    for (let i=0;i<before.count;i++) {
      const old=catalog.items[before.startIndex+i],next=state.clips.items[after.startIndex+i];
      if (old.id!==next.id || old.playback_url!==next.playback_url) return;
    }
  }
  if (selection) {
    const ids=groupClipIds(control);
    if (ids.length!==selection.size || ids.some(id=>selection.get(id)!==state.selected.has(id))) return;
  }
  if (original.dataset.select!==undefined && control.checked!==original.checked) return;
  if (original.dataset.retryCover!==control.dataset.retryCover) return;
  if (original.dataset.group!==undefined && control.getAttribute('aria-expanded')!==original.getAttribute('aria-expanded')) return;
  if (original.dataset.bookmark!==undefined && control.getAttribute('aria-pressed')!==original.getAttribute('aria-pressed')) return;
  control.click();
});
async function toggleBookmark(button) {
  const id=button.dataset.bookmark, index=Number(button.closest('tr').querySelector('[data-select]').value);
  const clip=state.clips?.items[index];
  if (clip?.id!==id || pendingBookmarks.has(id) || $('#clip-rows').inert) return;
  pendingBookmarks.add(id);
  // aria-disabled keeps the keyboard on this control while duplicate activation is ignored.
  button.setAttribute('aria-disabled','true');
  try {
    const result=await api('/api/clips/'+encodeURIComponent(id)+'/bookmark',{
      method:'PATCH',body:JSON.stringify({bookmarked:!clip.bookmarked})});
    clearActionError('bookmark',id);
    catalogChannel?.postMessage({bookmarkId:id});
    bookmarksDuringRead?.set(id,result.bookmarked);
    // A refresh may have moved the recording while the request was pending.
    let current=state.clips.items[index];
    if (current?.id!==id) current=state.clips.items.find(item=>item.id===id);
    if (current) current.bookmarked=result.bookmarked;
    const star=currentBookmarkButton(button);
    if (star) {
      star.classList.toggle('active',result.bookmarked);
      star.setAttribute('aria-pressed',String(result.bookmarked));
      star.title=result.bookmarked?'取消收藏':'收藏';
    }
    if (!result.bookmarked && state.filter==='bookmarked' && state.selected.delete(id)) updateSelection();
  } finally {
    pendingBookmarks.delete(id);
    currentBookmarkButton(button)?.removeAttribute('aria-disabled');
  }
  const overview=refreshAfterChange('收藏状态已保存，统计暂时未能刷新。');
  if (state.view==='catalog' && state.filter==='bookmarked') await Promise.all([overview,loadClips()]);
  else await overview;
}
function groupToggleLabel(group,expanded) {
  return `${expanded?'收起':'展开'} ${group.title} 的 ${group.count} 个版本`;
}
function groupClipRows(group) {
  const members=state.clips.items.slice(group.startIndex,group.startIndex+group.count);
  return clipRows(members,group.startIndex);
}
function toggleCatalogGroup(button) {
  const group=state.clips.groups[Number(button.dataset.group)],row=button.closest('tr');
  // A pending refresh may have reset the saved expansion state before replacing the rows.
  const expanded=button.getAttribute('aria-expanded')!=='true';
  if (expanded) {
    row.insertAdjacentHTML('afterend',groupClipRows(group));
    state.expandedGroups.add(group.key);
  } else {
    while (row.nextElementSibling?.matches('[data-row-key^="clip:"]')) row.nextElementSibling.remove();
    state.expandedGroups.delete(group.key);
  }
  button.setAttribute('aria-expanded',String(expanded));
  button.setAttribute('aria-label',groupToggleLabel(group,expanded));
  button.querySelector('svg').outerHTML=icon(expanded?'chevron-down':'chevron-right');
  button.focus();
}
function renderClips() {
  const result=state.clips;
  let offset=0;
  $('#clip-rows').innerHTML=state.grouped?(result.groups||[]).map((group,index)=>{
    // The catalog returns each group's recordings together, in display order.
    group.startIndex=offset;
    offset+=group.count;
    const expanded=state.expandedGroups.has(group.key), uploaders=new Set();
    for(let i=group.startIndex;i<offset;i++) uploaders.add(result.items[i].uploader_name);
    const escapedTitle=e(group.title), escapedUploaders=e([...uploaders].join('、'));
    return `<tr class="song-group-row" data-row-key="group:${e(group.key)}"><td class="check-col"><input type="checkbox" data-select-group="${index}" aria-label="选择 ${escapedTitle} 的全部 ${group.count} 个版本"></td><td colspan="4"><div class="song-group-heading"><button class="song-group-toggle" data-group="${index}" aria-expanded="${expanded}" aria-label="${e(groupToggleLabel(group,expanded))}">${icon(expanded?'chevron-down':'chevron-right')}<span><b>${escapedTitle}</b><small title="${escapedUploaders}">${group.count} 个版本 · ${escapedUploaders}</small></span></button><button class="icon-button" data-play-group="${index}" aria-label="播放 ${escapedTitle} 的所有版本" title="播放这些版本">${icon('play')}</button></div></td></tr>${expanded?groupClipRows(group):''}`;
  }).join(''):clipRows(result.items);
  const empty=$('#empty-state');empty.hidden=result.total>0;
  if(!result.total) {
    const o=state.overview || {}, filtered=catalogQuery||$('#source-filter').value||$('#after').value||$('#before').value||$('#uploader-filter').value;
    const heading=filtered?'没有找到匹配的片段':state.filter==='bookmarked'?'把喜欢的片段留在这里':state.filter==='needs_review'?'目前没有待确认的片段':o.entries?'暂时没有符合此状态的片段':'等待歌声汇聚';
    const description=filtered?'试试其他关键词，或调整筛选条件。':state.filter==='bookmarked'?'点击片段旁的星标，就能加入收藏。':state.filter==='needs_review'?'新发现的模糊内容会在这里等待你确认。':o.entries?'在筛选菜单中选择「全部候选」或「待确认」完善收录。':'启动并验证登录后，会自动检查所有已启用来源。<br>采集到的片段会逐条出现在这里。';
    $('h2',empty).textContent=heading;$('p',empty).innerHTML=description;
    $('#first-scan').hidden=!!(filtered||o.entries||state.filter!=='included');
  }
  const page=result.page;
  $('#result-count').textContent=`${state.grouped?`${result.total.toLocaleString()} 首歌 · ${(result.total_clips??result.items.length).toLocaleString()} 个版本`:`${result.total.toLocaleString()} 个片段`}${result.total?` · 显示 ${(page-1)*state.pageSize+1}–${Math.min(page*state.pageSize,result.total)}`:''}`;
  const pages=Math.max(1,Math.ceil(result.total/state.pageSize));
  $('#page-number').textContent=`${page} / ${pages}`;
  $('#page-number').setAttribute('aria-label',`第 ${page} 页，共 ${pages} 页，跳到指定页`);
  $('#page-number').disabled=pages===1;
  $('#page-target').max=String(pages);
  if(pages===1)closePageJump();
  $('#prev-page').disabled=page===1;$('#next-page').disabled=page>=pages;
  updateSelection({syncClipCheckboxes:false});
}
function errorText(error) {
  if(!error)return '';
  const retry=Number.isFinite(Date.parse(error.retry_at)) ?
    `来源建议在 ${dateTime(error.retry_at,true)}（本机时间）后点击「继续任务」。` : '请稍后点击「继续任务」。';
  if(error.category==='restricted')return 'B站暂时限制访问，采集已暂停。已保存的歌曲仍可使用。'+retry;
  if(error.category==='authentication')return '登录已失效，请在右上角账号菜单重新登录后再采集。';
  if(error.category==='network')return '无法连接来源网站。请检查网络后点击「继续任务」，已保存的歌曲不会丢失。';
  if(error.category==='pagination')return '分页未完整结束；已保存进度，尚不能确认完整覆盖。';
  if(error.category==='identity')return '返回的身份与配置不一致，请检查来源 UID。';
  if(error.category==='video_identity')return '某条投稿的主投稿人或联合创作者未能与来源核对，已保存进度。';
  if(error.category==='schema')return '来源网站返回的数据格式有变化，已保留采集进度。若持续失败，需要更新应用。';
  if(error.category==='server')return '来源网站暂时不可用。'+retry;
  if(error.category==='retry_later')return '来源网站要求稍后重试，采集已暂停。'+retry;
  if(error.category==='internal')return '本地采集出现错误，已保存进度。可重新启动应用，或查看使用说明中的排查方法。';
  return error.message || '采集未完成，已保存进度。';
}
function jobAdditions(job) {
  const checkpoints=Object.values(job?.checkpoints||{});
  if(!checkpoints.length||checkpoints.some(cp=>cp.added_clips==null))return '新增数未记录';
  return `新增 ${checkpoints.reduce((n,cp)=>n+cp.added_clips,0)} 个片段（已收录 ${checkpoints.reduce((n,cp)=>n+(cp.added_included||0),0)}）`;
}
let lastJobMessage;
function renderJobBanner(banner, message, jobId, action, label, disabled) {
  let button=banner.querySelector('button');
  // Unrelated catalog updates should leave the live region quiet.
  const sameMessage=message===lastJobMessage;
  lastJobMessage=message;
  if (action && button?.dataset[action]===jobId) {
    // Keep the actual button mounted so a Space press survives a progress update.
    if (!sameMessage) button.previousElementSibling.innerHTML=message;
  } else {
    if (!action && !button && sameMessage) return;
    banner.innerHTML=(action==='cancel'?'<span class="spinner"></span>':'')+`<span>${message}</span>`;
    if (!action) return;
    button=document.createElement('button');
    button.className='button secondary small';
    button.dataset[action]=jobId;
    banner.append(button);
  }
  if (button.disabled!==!!disabled) button.disabled=!!disabled;
  if (button.textContent!==label) button.textContent=label;
}
function renderJob() {
  const jobs=state.overview?.jobs || [];const active=jobs.find(j=>['running','queued'].includes(j.state));
  const blocked=!!active||!accountLogin.canCollect();
  $('#sync-button').disabled=blocked;$('#first-scan').disabled=blocked;$('#full-scan').disabled=blocked;
  const banner=$('#job-banner');banner.hidden=!jobs.length;
  if(active) {
    const running=Object.entries(active.checkpoints).find(([,p])=>p.state==='running');
    const source=state.overview.sources.find(s=>s.id===running?.[0]);
    const progress=running?.[1];
    const message=`${active.mode==='full'?'完整采集':'采集更新'} · ${e(source?.display_name || '准备中')} ${progress?.current_page?`· 第 ${progress.current_page} 页`:''} · 已检查 ${active.processed} 个视频 · ${jobAdditions(active)}`;
    renderJobBanner(banner,message,active.id,'cancel',active.cancel_requested?'正在取消…':'取消采集',active.cancel_requested);
    pet.setStatus('running');
  } else if(jobs[0]) {
    const job=jobs[0],failed=['paused','failed','interrupted'].includes(job.state);
    const error=job.errors[0];
    const message=error?errorText(error):job.state==='interrupted'?'上次应用退出时采集未完成，已保存进度。':job.state==='cancelled'?'采集已取消，已保存的歌曲仍然保留。':'';
    const summary=`<b>${e(labels[job.state]||job.state)}</b> · ${jobAdditions(job)}${message?`<br><small>${e(message)}</small>`:''}`;
    const canResume=['paused','failed','interrupted','cancelled'].includes(job.state);
    renderJobBanner(banner,summary,job.id,canResume?'resume':null,'继续任务',blocked);
    pet.setStatus(failed?'failed':state.view==='catalog'&&state.filter==='needs_review'?'waiting':'idle');
  } else pet.setStatus('idle');
}
function collectionStatus(source) {
  const status=source.collection_status||{state:'idle'};
  const indexReady=source.source_type==='songlist' && !!status.index_fetched_at;
  const names={idle:'尚未采集',queued:indexReady?'等待补全视频':'等待采集',running:'正在采集',completed:'更新完成',paused:status.error?.category==='authentication'?'需要重新登录':status.error?.category==='restricted'?'访问受限，已暂停':'采集已暂停',failed:'未完成',cancelled:'已取消',interrupted:'上次采集中断',not_started:indexReady?'视频资料待补全':'本次尚未执行'};
  const detail=status.state==='not_started'?(indexReady?'整理歌单已更新。继续任务后会检查 B 站视频资料。':'任务在前序来源停止，此来源未开始采集。'):status.state==='queued'?'等待前序来源完成。':status.state==='running'?`已检查 ${status.processed} 个视频${status.current_page?` · 第 ${status.current_page} 页`:''}`:'';
  const scope=source.source_type==='search'?'标签搜索仅检查限定页数，不代表全部视频。':status.mode==='incremental'&&source.source_type!=='songlist'?'本次检查最近投稿，完整历史需使用「完整扫描」。':'';
  const counted=status.added_clips!=null;
  const additions=counted?`新增 ${status.added_clips} 个片段 · 其中 ${status.added_included||0} 个已收录${status.skipped?` · 跳过 ${status.skipped} 个不可访问视频`:''}`:status.last_attempt_at?'旧任务未记录新增数':'';
  return `<div class="source-dates collection-result"><span class="badge ${status.state==='completed'?'ok':['failed','paused','interrupted'].includes(status.state)?'warn':''}">${e(names[status.state]||'未完成')}</span><br><span>上次成功更新：${dateTime(status.last_success_at)}</span>${status.last_attempt_at?`<br><span>最近尝试：${dateTime(status.last_attempt_at)}</span>`:''}${detail?`<br>${e(detail)}`:''}${additions?`<br><span title="仅计算这次任务新增到本机的片段；重复视频与恢复重放不会重复计数。">${e(additions)}</span>`:''}${scope?`<br><small>${e(scope)}</small>`:''}</div>`;
}
function skippedVideos(checkpoints,key,openKeys) {
  const items=new Map();
  for (const cp of checkpoints) {
    for (const item of cp?.unavailable || []) items.set(item.bvid,item);
  }
  if(!items.size)return '';
  const reasons={'62012':'仅 UP 主自己可见','-404':'视频不存在或已移除','62002':'视频当前不可见','62004':'视频审核中'};
  let rows='';
  for (const item of items.values()) {
    rows+=`<li><code>${e(item.bvid)}</code> · ${e(reasons[String(item.upstream_code)] || '暂时无法访问')}</li>`;
  }
  return `<details class="unavailable-videos"${openKeys.has(key)?' open':''}><summary data-skipped-key="${e(key)}">已跳过 ${items.size} 个不可访问视频</summary><ul>${rows}</ul><p>已保留来源记录，不影响其他视频的采集。</p></details>`;
}
const sourceRefreshWarning='来源已保存，列表暂时未能刷新。';
const pendingSourceToggles=new Set();
async function toggleSource(button) {
  const id=button.dataset.toggleSource;
  if (pendingSourceToggles.has(id)) return;
  const source=state.overview.sources.find(source=>source.id===id);
  const data={enabled:!source.enabled,expected:{canonical_url:source.canonical_url,enabled:!!source.enabled}};
  pendingSourceToggles.add(id);
  button.setAttribute('aria-disabled','true');
  try {
    const saved=await api('/api/sources/'+id,{method:'PATCH',body:JSON.stringify(data)});
    clearActionError('toggleSource',id);
    // Keep the confirmed switch position even if the follow-up overview fails.
    const current=state.overview.sources.find(source=>source.id===id);
    if (current && current.canonical_url===saved.canonical_url && current.enabled!==saved.enabled) {
      current.enabled=saved.enabled;
      lastOverview=null;
      if (state.view==='sources') renderSources();
    }
    await refreshAfterChange(sourceRefreshWarning);
  } catch(error) {
    if (error.category==='source_conflict') await loadOverview().catch(()=>{});
    throw error;
  } finally {
    pendingSourceToggles.delete(id);
    $('#source-list').querySelector(`[data-toggle-source="${id}"]`)?.removeAttribute('aria-disabled');
  }
}
function focusedSourceControl() {
  const control=document.activeElement, card=control?.closest('#source-list [data-source-id]');
  if (!card && !control?.closest('#job-history')) return null;
  // The job history and several source cards can offer Resume for the same job.
  const scope=card ? `[data-source-id="${CSS.escape(card.dataset.sourceId)}"]` : '#job-history';
  const attribute=control.getAttributeNames().find(name=>name.startsWith('data-') || name==='href');
  const action=attribute ? `[${attribute}="${CSS.escape(control.getAttribute(attribute))}"]` : control.localName;
  return scope+' '+action;
}
$('#sources-view').addEventListener('keydown',event=>{
  const original=event.target;
  if (event.key!==' ' || event.defaultPrevented ||
      !original.matches('#source-list button,#job-history button,summary[data-skipped-key]')) return;
  // A repeat must not activate a different button or skipped-video list after a refresh.
  if (event.repeat || original.getAttribute('aria-disabled')==='true') return event.preventDefault();
  const id=original.closest('[data-source-id]')?.dataset.sourceId;
  const source=state.overview.sources.find(s=>s.id===id);
  // toggleSource can update the current overview in place before the next poll.
  heldSpace={original,selector:focusedSourceControl(),source:source && {...source}};
});
function renderSources() {
  if(!state.overview)return;
  // A card can keep its ID when another window retargets it or reverses its switch.
  const source=heldSpace?.source;
  if (source && !state.overview.sources.some(s=>s.id===source.id && s.canonical_url===source.canonical_url &&
      !!s.enabled===!!source.enabled)) heldSpace=null;
  const active=state.overview.jobs.some(j=>['running','queued'].includes(j.state))||!accountLogin.canCollect();
  const list=$('#source-list'), history=$('#job-history'), focus=focusedSourceControl();
  const openKeys=new Set($$('#sources-view details[open] > summary[data-skipped-key]').map(summary=>summary.dataset.skippedKey));
  list.innerHTML=state.overview.sources.map(source=>{
    const verified=source.verification_status==='verified',search=source.source_type==='search',curated=source.source_type==='songlist';
    const skipped=skippedVideos([source.collection_status],
      `source:${source.id}:${source.collection_status?.job_id}`,openKeys);
    const subtitle=curated?'CLANNADOR 整理':search?'法里达 + 直播切片':`UID ${e(source.uid)}`;
    const dates=curated?`${source.listed_songs || 0} 首歌 · ${source.linked_songs || 0} 个 BV 链接<br>歌单读取：${dateTime(source.collection_status?.index_fetched_at || source.list_fetched_at)}<br>每次更新重读歌单，补齐新增视频。<br><a href="https://fareeda.songlist.cc/" target="_blank" rel="noopener noreferrer">查看原歌单 ↗</a><button type="button" class="text-button missing-links-open" data-missing-links="${e(source.id)}" aria-haspopup="dialog" aria-controls="missing-links-dialog">查看待补全链接</button>`:search?`上次标签发现：${dateTime(source.last_discovery_at)}<br>仅保留实际标签同时匹配的歌唱内容；其他候选待确认。`:`完整扫描：${source.last_complete_scan_at?dateTime(source.last_complete_scan_at):'尚未完成'}<br>最近更新：${dateTime(source.last_refresh_at)}`;
    return `<article data-source-id="${source.id}" class="source-card ${source.enabled?'':'disabled'}"><div class="source-card-top"><span class="source-avatar">${search?icon('search'):e(avatarInitial(source.display_name))}</span><div><h3>${e(source.display_name)}</h3><small>${subtitle}${source.resolved_name && source.resolved_name!==source.display_name?` · 当前名称 ${e(source.resolved_name)}`:''}</small></div>${!search&&!curated?`<button class="icon-button" data-edit-source="${source.id}" title="编辑来源" aria-label="编辑 ${e(source.display_name)}" ${active?'disabled':''}>${icon('settings')}</button>`:''}</div><div class="source-meta"><span class="badge">${sourceTypes[source.source_type]}</span><span class="badge ${verified?'ok':'warn'}">${curated?(verified?'歌单已读取':'等待读取'):search?'有限搜索发现':verified?'身份已核对':'身份待核对'}</span>${!source.enabled?'<span class="badge muted">已停用</span>':''}</div><div class="source-stats"><span>${source.submissions} 个原视频</span><span>${source.entries} 个片段</span></div><div class="source-dates">${dates}</div>${collectionStatus(source)}${skipped}${source.collection_status?.error?`<div class="source-error">${e(errorText(source.collection_status.error))}</div>`:''}<div class="source-actions">${source.collection_status?.can_resume?`<button class="button small" data-resume="${e(source.collection_status.job_id)}" ${active||!source.enabled?'disabled':''}>继续任务</button>`:''}<button class="button small" data-scan-source="${source.id}" ${active||!source.enabled?'disabled':''}>${curated?'更新歌单':search?'发现片段':'采集更新'}</button>${!search&&!curated?`<button class="button small" data-full-source="${source.id}" ${active||!source.enabled?'disabled':''}>完整扫描</button>`:''}<button class="text-button" data-toggle-source="${source.id}" ${active?'disabled':''} ${pendingSourceToggles.has(source.id)?'aria-disabled="true"':''}>${source.enabled?'停用':'启用'}</button></div></article>`;
  }).join('');
  history.innerHTML=state.overview.jobs.length?state.overview.jobs.map(job=>`<div class="history-item"><span class="badge ${job.state==='completed'?'ok':job.state==='running'?'':'warn'}">${labels[job.state] || e(job.state)}</span><span>${job.mode==='full'?'完整采集':'最近更新'} · ${job.processed} 个视频 · ${jobAdditions(job)}</span><span class="history-time">${dateTime(job.started_at)}</span>${['failed','paused','interrupted','cancelled'].includes(job.state)?`<button class="button small" data-resume="${e(job.id)}" ${active?'disabled':''}>继续任务</button>`:''}${job.errors.length?`<div class="history-error">${e(errorText(job.errors[0]))}</div>`:''}${skippedVideos(Object.values(job.checkpoints||{}),`job:${job.id}`,openKeys)}</div>`).join(''):'<div class="history-empty">还没有采集记录</div>';
  if (focus && document.activeElement===document.body)
    $('#sources-view').querySelector(focus)?.focus({preventScroll:true});
}
let missingLinksView;
const missingLinksDialog=$('#missing-links-dialog');
function openMissingLinks(sourceId) {
  missingLinksView?.controller.abort();
  missingLinksView={sourceId,count:0,loading:false,controller:new AbortController()};
  $('#missing-links-list').replaceChildren();
  $('#missing-links-more').hidden=true;
  missingLinksDialog.showModal();
  loadMissingLinks();
}
async function loadMissingLinks() {
  const view=missingLinksView;
  if (!view || view.loading || view.after===null) return;
  const more=$('#missing-links-more'), status=$('#missing-links-status'), list=$('#missing-links-list');
  view.loading=true;
  more.setAttribute('aria-disabled','true');
  status.textContent='正在读取本机歌单…';
  try {
    const query=new URLSearchParams({limit:'40'});
    if (view.after!==undefined) query.set('after_id',view.after);
    const page=await api(`/api/sources/${view.sourceId}/missing-links?${query}`,{signal:view.controller.signal});
    if (view!==missingLinksView || !missingLinksDialog.open) return;
    const previous=view.count;
    // Each songlist entry is independent, even if other entries share its title or BV.
    const rows=page.items.map(song=>`<li><span><strong>${e(song.song_title||song.bvid)}</strong>${song.original_artist?`<small class="muted">原唱：${e(song.original_artist)}</small>`:''}</span><a href="${e(song.url)}" target="_blank" rel="noopener noreferrer" aria-label="打开原视频 ${e(song.bvid)}">${e(song.bvid)} ↗</a></li>`);
    list.insertAdjacentHTML('beforeend',rows.join(''));
    view.count+=page.items.length;
    view.after=page.next_after_id_text ?? page.next_after_id;
    status.textContent=view.count?`已显示 ${view.count} 条`:'当前没有待补全的链接。';
    if (document.activeElement===more) {
      const firstNew=list.children[previous]?.querySelector('a');
      (firstNew || missingLinksDialog.querySelector('.close-dialog')).focus();
    }
    more.hidden=view.after===null;
    more.textContent='加载更多';
  } catch(error) {
    if (view!==missingLinksView || !missingLinksDialog.open || error.name==='AbortError') return;
    status.textContent=error.message;
    more.hidden=false;
    more.textContent='重试';
  } finally {
    view.loading=false;
    if (view===missingLinksView) more.removeAttribute('aria-disabled');
  }
}
// Opening, closing and loading more can all move focus before Enter is released.
missingLinksDialog.onkeydown=preventRepeatedEnter;
$('#missing-links-more').onclick=loadMissingLinks;
missingLinksDialog.addEventListener('close',()=>{
  if (missingLinksDialog.open || !missingLinksView) return;
  const {sourceId,controller}=missingLinksView;
  controller.abort();
  missingLinksView=null;
  $('#missing-links-list').replaceChildren();
  const active=document.activeElement;
  if (state.view!=='sources' || (active!==document.body && !missingLinksDialog.contains(active))) return;
  // A source refresh can replace the opener while focus stays in the closed dialog.
  ($(`[data-missing-links="${CSS.escape(sourceId)}"]`) || $('#add-source')).focus({preventScroll:true});
});
let startingSync=false;
async function startSync({mode='incremental',sourceIds=[],resume}={}) {
  // All scan and resume controls share one worker. The overview disables them after startup.
  if (startingSync) return;
  startingSync=true;
  try {
    notice('');
    if (resume) {
      await api(`/api/sync/${resume}/resume`,{method:'POST'});
      clearActionError('resume',resume);
    } else await api('/api/sync',{method:'POST',body:JSON.stringify({mode,source_ids:sourceIds})});
    await refreshAfterChange('采集任务已启动，进度暂时未能刷新。');
    if (!resume) toast('采集任务已启动，内容会逐条保存。');
  } catch(error) {
    if (resume) showActionError(error.message,'resume',resume);
    else notice(error.message,true);
    if (error.status===401) await accountLogin.requireLogin();
  } finally {startingSync=false;}
}
async function refresh() {
  try {await loadOverview();}
  catch(error) {
    if (state.stopping) return;
    // A saved title can change the visible rows without changing any overview counts.
    refreshCatalog=true;
    showOverviewError(error.message);
    showConnection('本地服务未连接','var(--danger)');
    return;
  }
  if (!state.stopping && state.view!=='sources') await loadClips();
}
function selectClip(clip, index, checked) {
  if (!checked) {
    state.selected.delete(clip.id);
    return;
  }
  const {id, display_song_title, uploader_name, raw_title, raw_part_title, playback_url} = clip;
  // A page reload can refresh the label and location of the same selection.
  // A deselect/reselect starts a new selection with its own observed status.
  const selection=state.selected.get(id) || {expectedStatus:clip.inclusion_status};
  selection.page=state.clips.page;selection.index=index;
  selection.clip={id, display_song_title, uploader_name, raw_title, raw_part_title, playback_url};
  state.selected.set(id,selection);
}
function selectedClips() {
  return [...state.selected.values()].sort((a,b)=>a.page-b.page || a.index-b.index).map(row=>row.clip);
}
function clearSelection() {
  if (!state.selected.size) return;
  state.selected.clear();
  updateSelection();
}
function updateSelection({syncClipCheckboxes=true,changedInput}={}) {
  const bar=$('#bulk-bar'), selectPage=$('#select-page'), focused=document.activeElement;
  const pageToggled=changedInput===selectPage;
  const items=state.clips?.items || [], totalSelected=state.selected.size;
  const rows=$('#clip-rows');
  const groups=state.clips?.groups?.length ? $$('[data-select-group]',rows) : [];
  let selected=0;
  // Each recording belongs to one group on this page, including collapsed versions.
  for (const input of groups) {
    const ids=groupClipIds(input);
    let count=0;
    // A page or group toggle applies the same choice to every recording in the group.
    if (pageToggled || input===changedInput) count=changedInput.checked ? ids.length : 0;
    else if (selected<totalSelected) {
      for (const id of ids) {
        if (!state.selected.has(id)) continue;
        count++;
        if (selected+count===totalSelected) break;
      }
    }
    selected+=count;
    const checked=ids.length>0 && count===ids.length, mixed=count>0 && count<ids.length;
    if (input.checked!==checked) input.checked=checked;
    if (input.indeterminate!==mixed) input.indeterminate=mixed;
  }
  if (!groups.length && totalSelected) {
    if (pageToggled) selected=selectPage.checked ? items.length : 0;
    else {
      for (const item of items) if (state.selected.has(item.id)) selected++;
    }
  }
  const hidden=!totalSelected, empty=!items.length;
  if ((hidden && bar.contains(focused)) || (empty && focused===selectPage)) {
    (empty ? $('#clip-filter') : selectPage).focus({preventScroll:true});
  }
  const count=$('#selected-count'), label=`已选择 ${totalSelected} 项` + (selected < totalSelected ? `（本页 ${selected} 项）` : '');
  const all=!empty && selected===items.length, mixed=selected>0 && selected<items.length;
  if (bar.hidden!==hidden) bar.hidden=hidden;
  if (count.textContent!==label) count.textContent=label;
  if (selectPage.disabled!==empty) selectPage.disabled=empty;
  if (selectPage.checked!==all) selectPage.checked=all;
  if (selectPage.indeterminate!==mixed) selectPage.indeterminate=mixed;
  // Row rendering and single-checkbox clicks already set the affected checkboxes.
  if (syncClipCheckboxes) {
    const checked=mixed ? undefined : all;
    // A bulk review clears at most 100 selections per batch, even in a large expanded group.
    const inputs=rows.querySelectorAll('[data-select]');
    for (let i=0;i<inputs.length;i++) {
      const input=inputs[i], next=checked ?? state.selected.has(input.dataset.select);
      if (input.checked!==next) input.checked=next;
    }
  }
}
function resetCatalogPage() {
  clearTimeout(searchTimer);searchTimer=undefined;
  closePageJump();state.page=1;state.expandedGroups.clear();clearSelection();
}
function filtersChanged() {resetCatalogPage();loadClips();}
function validFieldLengths(form,values,feedback) {
  for (const field of form.querySelectorAll('[data-max-chars]')) {
    const limit=Number(field.dataset.maxChars);
    // The API counts Unicode code points, including supplementary characters as one.
    const tooLong=value=>value.length>limit && (value.length>2*limit || Array.from(value).length>limit);
    if (tooLong(values[field.name] ?? '')) {
      const warning=document.createTextNode(`${field.labels[0].textContent}最多 ${limit} 个字符。`);
      feedback.replaceChildren(warning);
      field.oninput=()=>{
        if (warning.isConnected && tooLong(form.id==='source-form'?field.value.trim():field.value)) return;
        // Remove only this warning, leaving later save or conflict messages intact.
        warning.remove();
        field.oninput=null;
      };
      feedback.hidden=false;field.focus();return false;
    }
  }
  return true;
}
function isCollectionUrl(value) {
  try {
    const pasted=value.replace(/&(?:amp|AMP|#0*38|#[xX]0*26);/g,'&');
    const url=new URL(pasted),params=url.searchParams;
    if(url.protocol==='https:' && url.hostname==='space.bilibili.com') {
      return !!(params.get('fid') || params.get('sid') || /^\/\d+\/lists\/\d+(?:\/|$)/.test(url.pathname));
    } else if(url.protocol==='https:' && url.hostname==='www.bilibili.com') {
      return /^\/medialist\/play\/\d+\/?$/.test(url.pathname) && !!params.get('business_id')
        && ['space_series','space_collection'].includes(params.get('business'));
    }
  } catch {}
  return false;
}
function updateSingingCollectionControl() {
  const checkbox=$('#singing-collection'), value=$('#source-url').value.trim();
  const {source,original,singingCollection}=state.editSource;
  // A restored collection can have a legacy link. Use its saved type until the URL changes.
  const collection=source && (!original || value===original.url)
    ? ['season','series','favorites'].includes(source.source_type) : isCollectionUrl(value);
  checkbox.disabled=!collection;
  checkbox.checked=collection && singingCollection;
}
$('#source-url').addEventListener('input',updateSingingCollectionControl);
$('#singing-collection').addEventListener('change',event=>{
  state.editSource.singingCollection=event.target.checked;
});
function setSourceSaving(saving) {
  const submit=$('#source-form button[type=submit]');
  submit.disabled=saving;
  submit.textContent=saving?'正在保存…':'保存来源';
  $('#source-name').readOnly=saving;
  $('#source-url').readOnly=saving;
  if(saving)$('#singing-collection').disabled=true;
  else updateSingingCollectionControl();
}
function sourceFormValues() {
  return {display_name:$('#source-name').value.trim(),url:$('#source-url').value.trim(),singing_collection:$('#singing-collection').checked};
}
function guardSourceUnload(event) {
  if (!$('#source-dialog').open) return;
  const draft=state.editSource,values=sourceFormValues();
  if (draft.saving || Object.keys(values).some(key=>values[key]!==draft.original[key])) {
    event.preventDefault();
    event.returnValue=true;
  }
}
// A failed save can re-enable the form before the user releases Enter.
$('#source-form').addEventListener('keydown',event=>{
  if (!event.isComposing) preventRepeatedEnter(event);
});
// A held Enter can retry a scan, reverse a source toggle or close a skipped-video list.
for (const control of $$('#sync-button,#first-scan,#job-banner,#sources-view')) {
  control.addEventListener('keydown',event=>{
    if (event.target.matches('button,summary')) preventRepeatedEnter(event);
  });
}
$('#source-dialog').addEventListener('close',event=>{
  const dialog=event.currentTarget, active=document.activeElement;
  if (dialog.open) return;
  window.removeEventListener('beforeunload',guardSourceUnload);
  if (state.view!=='sources' || (active!==document.body && !dialog.contains(active))) return;
  // A collection update can replace the button that opened the editor.
  const id=state.editSource?.source?.id;
  const edit=id==null ? null : $(`[data-edit-source="${CSS.escape(id)}"]:enabled`);
  (edit || $('#add-source')).focus({preventScroll:true});
});
function showSource(source) {
  state.editSource={source,saving:false,singingCollection:!!source?.singing_collection};
  $('#source-name').value=source?.display_name || '';
  $('#source-url').value=source?.canonical_url || '';
  setSourceSaving(false);
  state.editSource.original=sourceFormValues();
  $('#source-form-error').textContent='';
  $('#source-dialog-title').textContent=source?'编辑来源':'添加来源';
  $('#source-dialog').showModal();
  window.addEventListener('beforeunload',guardSourceUnload);
}
const detailDialog = $('#detail-dialog');
let detailEditor=null;
function annotationChanges(editor) {
  return Object.fromEntries([...new FormData(editor.form)].filter(([field,value])=>editor.original[field]!==value));
}
function hasAnnotationChanges(editor) {
  return Object.keys(annotationChanges(editor)).length>0;
}
function guardDetailUnload(event) {
  if (detailDialog.open && (detailEditor.saving || hasAnnotationChanges(detailEditor))) {
    event.preventDefault();
    event.returnValue=true;
  }
}
function allowDetailClose() {
  if (!detailEditor) return true;
  if (detailEditor.saving) return confirm('修改正在保存，仍要关闭片段详情吗？');
  return !hasAnnotationChanges(detailEditor) || confirm('放弃未保存的片段修改？');
}
detailDialog.addEventListener('cancel',event=>{if(!allowDetailClose())event.preventDefault();});
detailDialog.addEventListener('keydown',event=>{
  // A quick reply can restore focus while Enter is still down. Notes accept repeated newlines.
  if (!event.isComposing && event.target.matches('button,input,summary')) preventRepeatedEnter(event);
});
detailDialog.addEventListener('click',event=>{
  if (event.target.closest('.close-dialog') && !allowDetailClose()) {
    event.preventDefault();event.stopPropagation();
  }
});
detailDialog.addEventListener('close',()=>{
  if (!detailDialog.open) {
    window.removeEventListener('beforeunload',guardDetailUnload);
    const focus=detailEditor?.returnFocus, active=document.activeElement;
    detailEditor=null;
    // A background refresh can replace the original Details button while the dialog is open.
    if (focus && state.view==='catalog' && (active===document.body || detailDialog.contains(active)))
      restoreCatalogFocus(focus);
  }
});
const statLabels={view:'播放',like:'点赞',coin:'投币',favorite:'收藏',share:'分享',reply:'评论',danmaku:'弹幕'};
async function showDetail(button) {
  // A refreshed row can have newer annotations even when the clip ID is unchanged.
  if (state.page!==state.clips?.page || button===pendingDetailButton) return;
  playlistPlayer.cancelPendingEdit();
  const id=button.dataset.detail,request=++detailRequest;
  pendingDetailButton=button;
  let clip;
  try { clip=await api('/api/clips/'+encodeURIComponent(id)); }
  catch (error) { if (request===detailRequest && !state.stopping) throw error; return; }
  finally { if (request===detailRequest) pendingDetailButton=null; }
  if (request!==detailRequest || state.stopping || document.querySelector('dialog[open]')) return;
  const el=$('#detail-content');
  const credit=clip.songlist_credits?.length?`<dt>歌单整理</dt><dd><a href="https://fareeda.songlist.cc/" target="_blank" rel="noopener noreferrer">CLANNADOR · 小法的歌单 ↗</a><br>${clip.songlist_credits.map(song=>`${e(song.song_title)}${song.original_artist?` · 原唱 ${e(song.original_artist)}`:''}`).join('<br>')}</dd>`:'';
  const stats=Object.entries(statLabels).map(([key,label])=>{
    const count=clip.statistics[key];
    return label+'：'+(Number.isSafeInteger(count) && count>=0 ? count.toLocaleString() : '未知');
  }).join(' · ');
  const statsSource=typeof clip.provenance?.details==='string' ? clip.provenance.details.trim() : '';
  el.innerHTML=`<div class="dialog-heading"><h2 id="detail-dialog-title">片段详情</h2><button class="icon-button close-dialog" aria-label="关闭">${icon('x')}</button></div><h3 class="detail-title">${e(clip.display_song_title)}</h3><div class="detail-original">${e(clip.raw_title)}</div><dl class="detail-grid"><dt>UP 主</dt><dd>${e(clip.uploader_name)} · UID ${e(clip.uploader_uid)}</dd><dt>上传时间</dt><dd>${dateTime(clip.published_at)}（当前时区）</dd><dt>分 P 信息</dt><dd>P${e(clip.part_number)} · ${e(clip.raw_part_title)} · CID ${e(clip.cid)}</dd><dt>判断依据</dt><dd data-detail-reason>${e(clip.classification_reason)}${clip.manual_fields.length?' · 含手动修正':''}</dd><dt>来源</dt><dd>${clip.sources.map(s=>e(s.display_name)).join('、')}</dd>${credit}</dl><div class="tag-list">${clip.tags.map(tag=>`<span class="badge">${e(tag)}</span>`).join('')}</div><div class="review-actions"><button class="button primary small" data-classify="included" data-id="${e(id)}">确认收录</button><button class="button secondary small" data-classify="excluded" data-id="${e(id)}">排除此片段</button><button class="button secondary small" data-classify="needs_review" data-id="${e(id)}">保留待确认</button>${clip.playback_url?`<a class="button secondary small" href="${e(clip.playback_url)}" data-open="${e(id)}" target="_blank" rel="noopener noreferrer">${icon('external')}打开原视频</a><button type="button" class="button secondary small" data-copy-clip="${e(id)}">复制链接</button>`:''}</div><p id="detail-feedback" class="field-help" role="status" hidden></p><details><summary>修改歌名、分组与备注</summary><button type="button" class="text-button" id="detail-auto-title" ${clip.manual_fields.includes('display_song_title')?'':'hidden'}>使用自动歌名</button><form id="annotation-form" data-id="${e(id)}"><label class="field">显示歌名<input name="display_song_title" required data-max-chars="500" value="${e(clip.display_song_title)}"></label><label class="field">歌曲分组<input name="song_group" data-max-chars="200" value="${e(clip.song_group)}" placeholder="用于归拢不同演唱版本"></label><label class="field">个人备注<textarea name="notes" rows="3" data-max-chars="5000"></textarea></label><button class="button primary small">保存修正</button></form></details><details><summary>原始描述与数据来源</summary><div class="detail-description">${e(clip.description || '暂无描述')}</div><p class="detail-stats">${stats}<br>以上为整个原视频的统计，不是此分 P 的单独统计。<br>获取于 ${dateTime(clip.stats_fetched_at)}${statsSource?' · '+e(statsSource):''}</p></details>`;
  const form=el.querySelector('#annotation-form');
  form.elements.namedItem('notes').value=clip.notes;
  detailEditor={id,form,original:Object.fromEntries(new FormData(form)),saving:false,returnFocus:catalogFocus(state.clips.page)};
  // A restored title made only of line breaks appears empty in a single-line input.
  form.elements.namedItem('display_song_title').required=!!detailEditor.original.display_song_title;
  detailDialog.showModal();
  clearActionError('detail',id);
  window.addEventListener('beforeunload',guardDetailUnload);
}
async function saveAnnotation(editor, patch, message, {automaticTitle=false}={}) {
  if (!editor || editor!==detailEditor || !detailDialog.open || editor.saving) return;
  const titleInput=editor.form.elements.namedItem('display_song_title'), submittedTitle=titleInput.value;
  if (automaticTitle) {
    const prompt=submittedTitle===editor.original.display_song_title
      ? '使用自动歌名？当前手动歌名将被替换，后续会随采集更新。'
      : '显示歌名还有未保存的修改。放弃这些歌名修改并使用自动歌名？';
    if (!confirm(prompt)) return;
  } else if (!Object.keys(patch).length) { detailDialog.close(); return; }
  editor.saving=true;
  const selection=state.selected.get(editor.id);
  const editorOrder=detailRequest;
  const autoButton=$('#detail-auto-title');
  const buttons=detailDialog.querySelectorAll('[data-classify], #annotation-form button, #detail-auto-title');
  const focusedButton=[...buttons].find(button=>button===document.activeElement);
  buttons.forEach(button=>button.disabled=true);
  const feedback=$('#detail-feedback');
  feedback.hidden=true;
  try {
    const path='/api/clips/'+encodeURIComponent(editor.id);
    const clip=automaticTitle
      ? await api(path+'/automatic-title',{method:'POST'})
      : await api(path+'/annotation',{method:'PATCH',body:JSON.stringify(patch)});
    const renamed=automaticTitle || 'display_song_title' in patch;
    if (renamed || 'song_group' in patch) catalogChannel?.postMessage({titleId:renamed?editor.id:null});
    else if ('inclusion_status' in patch) catalogChannel?.postMessage({reviewed:true});
    if (selection && selection===state.selected.get(editor.id)) {
      if (renamed && editorOrder>=(selection.titleEditorOrder??0)) {
        // A rename can move the song off this page. Existing queues keep their own title.
        selection.clip={...selection.clip,display_song_title:clip.display_song_title};
        selection.titleEditorOrder=editorOrder;
      }
      if (patch.inclusion_status && editorOrder>=(selection.statusEditorOrder??0)) {
        selection.statusEditorOrder=editorOrder;
        if (state.filter!=='all' && state.filter!=='bookmarked' && state.filter!==clip.inclusion_status) state.selected.delete(editor.id);
        else selection.expectedStatus=clip.inclusion_status;
        updateSelection();
      }
    }
    if (detailDialog.open && editor===detailEditor) {
      Object.assign(editor.original,patch);
      if (automaticTitle) {
        // Text inputs strip line breaks; an imported title containing one is still unedited.
        const automaticValue=clip.display_song_title.replace(/[\r\n]/g,'');
        editor.original.display_song_title=automaticValue;
        if (titleInput.value===submittedTitle) titleInput.value=automaticValue;
      }
      if (renamed) titleInput.required=!!editor.original.display_song_title;
      const hasDraft=hasAnnotationChanges(editor);
      if (automaticTitle || hasDraft) {
        // The user can keep typing during a save. Preserve edits newer than the submitted values.
        detailDialog.querySelector('.detail-title').textContent=clip.display_song_title;
        detailDialog.querySelector('[data-detail-reason]').textContent=clip.classification_reason+(clip.manual_fields.length?' · 含手动修正':'');
        autoButton.hidden=!clip.manual_fields.includes('display_song_title');
        if (automaticTitle && (document.activeElement===document.body || document.activeElement===autoButton)) titleInput.focus({preventScroll:true});
        feedback.textContent=(automaticTitle?message:'本次修改已保存。')+(hasDraft?'其他改动仍待保存。':'');
        feedback.hidden=false;
      } else {
        detailDialog.close();toast(message);
      }
    }
    if ('notes' in patch && Object.keys(patch).length===1) {
      // Notes only appear in details. A concurrent edit can still change the visible row.
      const row=state.clips?.items.find(item=>item.id===clip.id);
      if (row && Object.keys(row).every(field=>row[field]===clip[field])) return;
    }
  } catch(error) {
    if (detailDialog.open && editor===detailEditor) {feedback.textContent=error.message;feedback.hidden=false;}
    return;
  } finally {
    editor.saving=false;
    buttons.forEach(button=>button.disabled=false);
    // Disabling the action can drop focus while the dialog stays open for edits or a retry.
    if (focusedButton && detailDialog.open && editor===detailEditor && document.activeElement===document.body)
      focusedButton.focus({preventScroll:true});
  }
  await refresh();
}

document.addEventListener('click',async event=>{
  const button=event.target.closest('button,a');if(!button || button.disabled)return;
  try {
    if(button.matches('.close-dialog'))button.closest('dialog').close();
    if(button.dataset.view)setView(button.dataset.view,true);
    if(button.dataset.group!==undefined)toggleCatalogGroup(button);
    if(button.dataset.playGroup!==undefined){
      const {startIndex,count,title}=state.clips.groups[Number(button.dataset.playGroup)];
      playlistPlayer.start(state.clips.items.slice(startIndex,startIndex+count),title+' · 不同版本');
    }
    if(button.dataset.play && !(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)) {
      event.preventDefault();await playlistPlayer.fromResults(button);
    }
    if(button.dataset.copyClip) {
      if (button.getAttribute('aria-disabled')==='true') return;
      const current=()=>detailDialog.open && button.isConnected;
      $('#detail-copy-fallback')?.remove();
      button.setAttribute('aria-disabled','true');
      try {
        const result=await copyClipLinks(api,[button.dataset.copyClip],current);
        if (result) {
          if (!result.count) toast('这个片段当前不可用，没有可复制的链接。');
          else if (result.copied) toast('已复制原视频链接。');
          else {
            button.closest('.review-actions').insertAdjacentHTML('afterend',
              '<label class="field" id="detail-copy-fallback">请手动复制原视频链接<input readonly></label>');
            const link=$('#detail-copy-fallback input');
            link.value=result.text;
            if (document.activeElement===button || document.activeElement===document.body) {
              link.focus();link.select();
            }
          }
        }
      } catch(error) {if(current())toast(error.message);}
      finally {button.removeAttribute('aria-disabled');}
    }
    if(button.dataset.open && !(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)) {
      event.preventDefault();const result=await api(`/api/clips/${encodeURIComponent(button.dataset.open)}/open`,{method:'POST'});
      if(!result.opened)toast('无法启动默认浏览器，请使用原视频链接。',result.url);
    }
    if(button.dataset.bookmark)await toggleBookmark(button);
    if(button.dataset.detail)await showDetail(button);
    if(button.dataset.classify)await saveAnnotation(detailEditor,{inclusion_status:button.dataset.classify},'已保存你的决定，后续采集会保留。');
    if(button.id==='detail-auto-title')await saveAnnotation(detailEditor,{},'已使用自动歌名。',{automaticTitle:true});
    if(button.dataset.bulk){
      if (button.getAttribute('aria-disabled')==='true') return;
      const selected=[...state.selected.values()].map(selection=>({id:selection.clip.id,selection,expected:selection.expectedStatus}));
      const actions=$$('[data-bulk]');
      actions.forEach(el=>el.setAttribute('aria-disabled','true'));
      let saved=0, skipped=0;
      const resultMessage=()=>`已保存 ${saved} 个片段的决定。`+(skipped?`${skipped} 个片段的状态已改变或已移除，已跳过。`:'');
      try {
        for(let offset=0;offset<selected.length;offset+=100){
          const batch=selected.slice(offset,offset+100);
          const ids=batch.map(item=>item.id),expected_statuses=Object.fromEntries(batch.map(item=>[item.id,item.expected]));
          const result=await api('/api/review/bulk',{method:'PATCH',body:JSON.stringify({ids,inclusion_status:button.dataset.bulk,expected_statuses})});
          saved+=result.updated;skipped+=result.conflicts.length;
          for(const item of batch) if(state.selected.get(item.id)===item.selection) state.selected.delete(item.id);
          updateSelection();
        }
        clearActionError('bulk',button.dataset.bulk);
        await refresh();toast(resultMessage());
      } catch(error) {
        if(saved || skipped){await refresh();error.message=resultMessage()+'其余片段未能处理。'+error.message;}
        throw error;
      } finally {
        actions.forEach(el=>el.removeAttribute('aria-disabled'));
        // Notify once, including when a later batch failed after earlier reviews were saved.
        if (saved) catalogChannel?.postMessage({reviewed:true});
      }
    }
    if(button.dataset.cancel) {
      // Progress updates keep this button. A replacement job gets its own Cancel button.
      if (button.getAttribute('aria-disabled')==='true') return;
      button.setAttribute('aria-disabled','true');
      try {
        await api(`/api/sync/${button.dataset.cancel}/cancel`,{method:'POST'});
        clearActionError('cancel',button.dataset.cancel);
        await refreshAfterChange('已提交取消请求，进度暂时未能刷新。');
      } finally {button.removeAttribute('aria-disabled');}
    }
    if(button.dataset.resume)await startSync({resume:button.dataset.resume});
    if(button.dataset.missingLinks)openMissingLinks(button.dataset.missingLinks);
    if(button.dataset.scanSource)await startSync({sourceIds:[button.dataset.scanSource]});
    if(button.dataset.fullSource)await startSync({mode:'full',sourceIds:[button.dataset.fullSource]});
    if(button.dataset.editSource)showSource(state.overview.sources.find(s=>s.id===button.dataset.editSource));
    if(button.dataset.toggleSource)await toggleSource(button);
  }catch(error){
    const action=['detail','bookmark','cancel','toggleSource','bulk'].find(name=>button.dataset[name]);
    showActionError(error.message,action,button.dataset[action]);
    if(error.status===401)await accountLogin.requireLogin();
  }
});
document.addEventListener('submit',async event=>{
  if(event.target.id!=='annotation-form')return;event.preventDefault();
  if (detailEditor?.form!==event.target) return;
  const changes=annotationChanges(detailEditor);
  if (!validFieldLengths(event.target,changes,$('#detail-feedback'))) return;
  await saveAnnotation(detailEditor,changes,'修正已保存。');
});
document.addEventListener('change',event=>{
  const input=event.target;
  if (!input.matches('[data-select-group],[data-select],#select-page')) return;
  const group=input.dataset.selectGroup,clipId=input.dataset.select,checked=input.checked;
  if (group!==undefined) {
    const {startIndex,count}=state.clips.groups[Number(group)];
    for (let i=startIndex;i<startIndex+count;i++) selectClip(state.clips.items[i],i,checked);
    // Only expanded versions of this song need their checkboxes updated.
    let row=input.closest('tr').nextElementSibling;
    while (row?.matches('[data-row-key^="clip:"]')) {
      row.querySelector('[data-select]').checked=checked;
      row=row.nextElementSibling;
    }
  } else if (clipId!==undefined) {
    const index=Number(input.value),clip=state.clips.items[index];
    if (clip?.id!==clipId) return;
    selectClip(clip,index,checked);
  } else {
    state.clips?.items.forEach((clip,index)=>selectClip(clip,index,checked));
  }
  updateSelection({syncClipCheckboxes:input.id==='select-page',changedInput:input});
});
$('#clear-selection').onclick=clearSelection;
try{state.grouped=localStorage.getItem('farida-grouped')==='true';}catch{}
$('#group-songs').checked=state.grouped;
$('#group-songs').onchange=()=>{state.grouped=$('#group-songs').checked;try{localStorage.setItem('farida-grouped',String(state.grouped));}catch{}filtersChanged();};
$('#filter-button').onclick=()=>{const panel=$('#extra-filters');panel.hidden=!panel.hidden;$('#filter-button').setAttribute('aria-expanded',String(!panel.hidden));};
$('#reset-filters').onclick=()=>{catalogQuery=searchInput.value='';['#source-filter','#uploader-filter','#after','#before'].forEach(s=>$(s).value='');$('#sort').value='newest';$('#clip-filter').value=state.filter='included';saveRoute();renderJob();filtersChanged();};
$('#clip-filter').onchange=()=>{state.filter=$('#clip-filter').value;saveRoute();renderJob();filtersChanged();};
function scheduleSearch() {
  const query=catalogSearchValue();
  if (query===catalogQuery) return;
  catalogQuery=query;
  const scope=catalogScope(parameters());
  // Export can flag a long paste before the search timer runs. Undo may need no new request.
  if (scope!==null && catalogLoadError===searchLimitMessage) clearCatalogError();
  // Keep previous choices inert until the search runs, in case the user undoes the edit.
  guardCatalogResults(scope,{pendingSearch:true});
  clearTimeout(searchTimer);
  if (searchTimer!==undefined && scope===displayedCatalogScope && state.page===state.clips?.page && !catalogLoadError) {
    searchTimer=undefined;
    if (refreshCatalog && !polling) loadClips();
    return;
  }
  searchTimer = setTimeout(filtersChanged, 250);
}
searchInput.addEventListener('compositionstart', () => {
  composingSearch = true;
});
searchInput.addEventListener('compositionend', () => {
  composingSearch = false;
  scheduleSearch();
});
searchInput.addEventListener('input', event => {
  if (!composingSearch && !event.isComposing) scheduleSearch();
});
['#source-filter','#uploader-filter','#after','#before','#sort'].forEach(s=>$(s).onchange=filtersChanged);
function closePageJump(focus=false) {
  $('#page-jump').hidden=true;
  $('#page-controls').hidden=false;
  if(focus)$('#page-number').focus({preventScroll:true});
}
async function goToPage(page) {
  if(!Number.isInteger(page) || page===state.page || page<1 || page>Number($('#page-target').max))return;
  const control=document.activeElement;
  state.page=page;
  const focusBeforeRender=await loadClips();
  // Rendering the first or last page can disable the focused button and move focus to the body.
  const stillPaging=document.activeElement===control || (control?.disabled && document.activeElement===document.body);
  if(state.view==='catalog' && state.page===page && state.clips?.page===page && focusBeforeRender===control && stillPaging) {
    const first=$('#clip-rows input[type=checkbox]');
    if(first) {
      first.focus({preventScroll:true});
      $('.table-scroll').scrollIntoView({block:'start',behavior:'instant'});
    }
  }
}
$('#prev-page').onclick=()=>goToPage(state.page-1);
$('#next-page').onclick=()=>goToPage(state.page+1);
// Until a page loads, the focused Previous or Next button can still receive repeats.
$('.table-footer').onkeydown=preventRepeatedEnter;
$('#page-number').onclick=()=>{
  $('#page-controls').hidden=true;
  $('#page-jump').hidden=false;
  const target=$('#page-target');
  target.value=String(state.clips?.page ?? state.page);target.focus();target.select();
};
$('#page-jump').onsubmit=event=>{
  event.preventDefault();
  const target=$('#page-target').valueAsNumber;
  closePageJump(true);goToPage(target);
};
$('#page-jump').onkeydown=event=>{
  if(event.key==='Escape'){event.preventDefault();closePageJump(true);}
};
$('#page-jump').onfocusout=event=>{
  if(!$('#page-jump').contains(event.relatedTarget))closePageJump();
};
$('#sync-button').onclick=()=>startSync();$('#first-scan').onclick=()=>startSync();$('#full-scan').onclick=()=>startSync({mode:'full'});
let exportFrame;
const exportError='导出失败，请重试。';
$('#export-button').onkeydown=preventRepeatedEnter;
$('#export-button').onclick=async()=>{
  const params=parameters();
  if (!params) return showCatalogError(searchLimitMessage);
  const scope=catalogScope(params);
  if (scope!==displayedCatalogScope) {
    await loadClips();
    if (scope!==displayedCatalogScope || scope!==catalogScope(parameters()) || state.view!=='catalog') return;
  }
  params.delete('page');params.delete('page_size');
  // An attachment starts a native download. An HTTP error loads the frame and keeps the catalog open.
  if ($('#notice').textContent===exportError) notice('');
  exportFrame?.remove();
  exportFrame=document.createElement('iframe');
  exportFrame.hidden=true;
  exportFrame.onload=()=>notice(exportError,true);
  exportFrame.src='/api/export?'+params;
  document.body.append(exportFrame);
};
function applySavedSource(original,saved) {
  const sources=state.overview.sources, index=sources.findIndex(row=>row.id===original.id);
  const current=sources[index];
  if (!current || (current.canonical_url!==original.canonical_url && current.canonical_url!==saved.canonical_url)) return;
  const retargeted=['source_type','uid','collection_id'].some(key=>current[key]!==saved[key]);
  // Keep live collection status for the same target. Open drafts retain their own conflict checks.
  const next=retargeted ? {...saved,id:current.id,enabled:current.enabled} : {...current,canonical_url:saved.canonical_url};
  next.display_name=current.display_name===original.display_name ? saved.display_name : current.display_name;
  if (!retargeted && current.singing_collection===original.singing_collection) next.singing_collection=saved.singing_collection;
  sources[index]=next;
  lastOverview=null;
  if (state.view==='sources') renderSources();
}
$('#add-source').onclick=()=>showSource();
$('#source-form').onsubmit=async event=>{
  event.preventDefault();
  const draft=state.editSource,dialog=$('#source-dialog');
  if(!dialog.open || !draft || draft.saving)return;
  const {source}=draft;
  const data=sourceFormValues();
  if(source){
    const expected={canonical_url:source.canonical_url};
    // Compare with the original inputs but keep exact restored values for conflict checks.
    if(data.url===draft.original.url)delete data.url;
    if(!data.display_name || data.display_name===draft.original.display_name)delete data.display_name;
    else expected.display_name=source.display_name;
    if(data.singing_collection===!!source.singing_collection)delete data.singing_collection;
    else expected.singing_collection=!!source.singing_collection;
    if(!Object.keys(data).length){dialog.close();return;}
    data.expected=expected;
  }
  if (!validFieldLengths(event.target,data,$('#source-form-error'))) return;
  const focusedSave=event.submitter===document.activeElement ? event.submitter : null;
  draft.saving=true;
  setSourceSaving(true);
  $('#source-form-error').textContent='';
  try {
    const saved=await api('/api/sources'+(source?'/'+source.id:''),{method:source?'PATCH':'POST',body:JSON.stringify(data)});
    if(source)applySavedSource(source,saved);
    if(state.editSource===draft && dialog.open)dialog.close();
  }catch(error){
    if(state.editSource===draft && dialog.open)$('#source-form-error').textContent=error.message+(error.category==='source_conflict'?' 当前输入已保留。':'');
    else toast(error.message);
    if(error.category==='source_conflict')await loadOverview().catch(()=>{});
    return;
  }finally{
    draft.saving=false;
    if(state.editSource===draft){
      setSourceSaving(false);
      if(dialog.open && focusedSave && document.activeElement===document.body) focusedSave.focus({preventScroll:true});
    }
  }
  toast('来源已保存。');
  await refreshAfterChange(sourceRefreshWarning);
};
let searchShortcutHeld=false;
document.addEventListener('keydown',event=>{
  if(event.key!=='/')return;
  // Repeats follow focus into Search. A fresh press there should type normally.
  if(!event.repeat)searchShortcutHeld=false;
  if(event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey)return;
  if(searchShortcutHeld){event.preventDefault();return;}
  if(document.activeElement?.matches('input:not([type="checkbox"]), textarea, select') || document.querySelector('dialog[open]'))return;
  event.preventDefault();
  searchShortcutHeld=true;
  if(state.view==='sources')setView('catalog',true);
  searchInput.focus();
});
window.addEventListener('hashchange',readRoute);
async function poll() {
  if (state.stopping || document.hidden || polling) return;
  polling = true;
  const previousOverview = state.overview;
  try {
    // Session state and catalogue statistics come from independent local endpoints.
    const [overview]=await Promise.allSettled([loadOverview(),accountLogin.refresh()]);
    if (overview.status==='rejected') throw overview.reason;
    if (document.hidden || state.stopping) return;
    if (state.view === 'catalog') {
      // Let the pending search or its undo refresh the catalog without applying a partial query.
      if (previousOverview !== state.overview) refreshCatalog=true;
      if (searchTimer!==undefined) return;
      if (refreshCatalog) await loadClips();
      else if (retryCatalog) await loadClips({retry:true});
    }
  } catch {
    if (state.stopping) return;
    showConnection('本地服务未连接','var(--danger)');
  } finally {
    polling = false;
    const active = state.overview?.jobs.some(job=>['running','queued'].includes(job.state));
    schedulePoll(active ? 1500 : 10000);
  }
}
async function initializeApp() {
  if(connecting || state.token || state.stopping)return;
  connecting=true;clearTimeout(sessionRetryTimer);
  const retry=$('#retry-session');
  // Keep keyboard focus on Retry while the connecting guard ignores duplicate attempts.
  retry.setAttribute('aria-disabled','true');
  let session;
  try {
    session=await api('/api/session');
  } catch {
    $('#connection-retry').hidden=false;
    if(!sessionRetried) {
      sessionRetried=true;
      sessionRetryTimer=setTimeout(()=>{if(!document.hidden)initializeApp();},1200);
    }
    return;
  } finally {
    connecting=false;retry.removeAttribute('aria-disabled');
  }
  const retryFocused=document.activeElement===retry;
  $('#connection-retry').hidden=true;
  state.token=session.token;
  if(session.version)$('#app-version').textContent=' 应用版本 v'+session.version;
  state.preview=!!session.preview_mode;
  if(session.close_with_page)appLifetime.start(state.token);
  $('#preview-notice').hidden=!state.preview;
  $$('[data-quit-app]').forEach(button=>button.hidden=!session.can_shutdown);
  accountLogin.initialize(state.preview);
  const overview=loadOverview().catch(error=>{
    if (state.stopping) return;
    showOverviewError('暂时无法读取采集状态，将自动重试。'+error.message);
    showConnection('正在重试本地连接','var(--danger)');
    schedulePoll(1500);
  });
  await Promise.all([overview,playlistPlayer.initialize()]);
  readRoute();
  initialViewReady=true;
  if (retryFocused && (document.activeElement===retry || document.activeElement===document.body))
    $('.nav-item.active').focus({preventScroll:true});
}
// A connection attempt can finish and move focus to a tab before Enter is released.
for (const button of $$('#retry-session,.nav-item')) button.onkeydown=preventRepeatedEnter;
$('#retry-session').onclick=initializeApp;
await initializeApp();

const backupImportLimit=64*1024*1024;
$('#backup-download').onclick=async event=>{
  const button=event.currentTarget;
  if(button.getAttribute('aria-disabled')==='true')return;
  button.setAttribute('aria-disabled','true');
  try {
    await playlistPlayer.persistPreferences();
    await playlistPlayer.remember({includePending:true});
    const file=await api('/api/backup',{asBlob:true});
    const url=URL.createObjectURL(file);
    const today=new Date();
    const month=String(today.getMonth()+1).padStart(2,'0'), day=String(today.getDate()).padStart(2,'0');
    const link=document.createElement('a');link.href=url;
    link.download=`farida-backup-${today.getFullYear()}-${month}-${day}.json`;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    toast(file.size>backupImportLimit?'已导出完整备份。此文件超过应用可恢复的 64 MiB 上限。':'备份已下载，不含登录凭据。');
  }catch(error){toast(error.message);}
  finally{button.removeAttribute('aria-disabled');}
};
$('#backup-restore').onclick=()=>$('#backup-file').click();
$('#backup-file').onchange=async event=>{
  const file=event.target.files[0];event.target.value='';if(!file)return;
  if(file.size>backupImportLimit){toast('可恢复的 JSON 备份上限为 64 MiB。');return;}
  if(!confirm('恢复将替换本机的歌曲目录、来源、收藏、备注和歌单。应用会先保存一份恢复前备份；登录信息不变。继续？'))return;
  $('#backup-restore').disabled=true;
  try {
    await playlistPlayer.persistPreferences();
    await playlistPlayer.remember({includePending:true});
    // Keep the current player intact while validating the file. Once replaced,
    // stale saves from this page must never reach the restored catalog.
    playlistPlayer.persistenceSuspended=true;
    playlistPlayer.updateResumeButton();
    await playlistPlayer.saveChain;
    await api('/api/restore',{method:'POST',body:file});
    if (state.exited) return;
    playlistPlayer.preferencesReady=false;
    clearTimeout(playlistPlayer.preferencesTimer);
    playlistPlayer.stop();
    playlistPlayer.notifyPlaylistChange();
    catalogChannel?.postMessage({restored:true});
    historyChannel?.postMessage('reset');
    alert('恢复完成。你可以在右上角的账号菜单下载上次恢复前的备份。');
    location.reload();
  } catch(error){
    if (state.exited) return;
    playlistPlayer.persistenceSuspended=false;
    playlistPlayer.updateResumeButton();
    playlistPlayer.persistPreferences();
    playlistPlayer.remember();
    if(!playlistPlayer.video.paused)playlistPlayer.recordHistory();
    toast(error.message);
  } finally{$('#backup-restore').disabled=false;}
};


const historyDialog=$('#listening-history-dialog'), historyRefresh=$('#listening-history-refresh');
let listeningHistory=[],historyRequest=0,historyClearing=false,historyChannel;
try { historyChannel=new BroadcastChannel('farida-listening-history'); } catch {}
let pendingHistoryFocus;
function focusedHistoryId() {
  const active=document.activeElement;
  return active===document.body ? pendingHistoryFocus : active?.dataset.historyPlay;
}
function updateHistoryClearButton() {
  const clear=$('#listening-history-clear');
  if (!listeningHistory.length && document.activeElement===clear) {
    historyRefresh.focus({preventScroll:true});
  }
  clear.disabled=!listeningHistory.length;
}
function invalidateHistory(focusedId) {
  ++historyRequest;
  if (heldSpace?.original.dataset.historyPlay) heldSpace=null;
  pendingHistoryFocus=focusedId;
  listeningHistory=[];
  $('#listening-history-list').replaceChildren();
  $('#listening-history-empty').hidden=true;
  updateHistoryClearButton();
  $('#listening-history-count').textContent=historyClearing?'正在清空最近播放…':'';
  $('#listening-history-error').textContent='';
}
async function loadListeningHistory(clearError='') {
  if (!historyDialog.open || document.hidden || historyClearing) return;
  // Show a failed Clear immediately. Its recovery read can finish after a newer retry.
  const request=++historyRequest;$('#listening-history-error').textContent=clearError;
  historyRefresh.setAttribute('aria-disabled','true');
  const count=$('#listening-history-count');
  const awaitingFirstResult=!listeningHistory.length && $('#listening-history-empty').hidden;
  if (awaitingFirstResult) count.textContent='正在读取最近播放…';
  try {
    const result=await api('/api/listening-history');if(request!==historyRequest)return;
    const list=$('#listening-history-list'), focusedId=focusedHistoryId();
    pendingHistoryFocus=undefined;
    const previous=listeningHistory;
    listeningHistory=result.items;
    // Keep playback metadata fresh without replacing buttons when the visible rows are unchanged.
    if (!awaitingFirstResult && previous.length===listeningHistory.length && listeningHistory.every((clip,i)=>{
      const old=previous[i];
      return old.id===clip.id && old.display_song_title===clip.display_song_title &&
        old.uploader_name===clip.uploader_name && !!old.playback_url===!!clip.playback_url &&
        (old.last_played_at_ms ?? old.last_played_at)===(clip.last_played_at_ms ?? clip.last_played_at);
    })) return;
    list.innerHTML=listeningHistory.map(clip=>`<li><button class="history-play" data-history-play="${e(clip.id)}" ${clip.playback_url?'':'disabled'}><span><b>${e(clip.display_song_title)}</b><small>${e(clip.uploader_name)} · ${dateTime(clip.last_played_at_ms ?? clip.last_played_at)}</small></span>${clip.playback_url?icon('play'):'<small>当前不可用</small>'}</button></li>`).join('');
    if (focusedId) {
      const song=list.querySelector(`[data-history-play="${CSS.escape(focusedId)}"]:enabled`);
      (song || historyRefresh).focus({preventScroll:true});
    }
    $('#listening-history-empty').hidden=!!listeningHistory.length;
    updateHistoryClearButton();
    count.textContent=`最近 ${listeningHistory.length} 首 · 仅保存在此电脑`;
  }catch(error){
    if(request!==historyRequest)return;
    if(awaitingFirstResult)count.textContent='';
    if (!clearError) $('#listening-history-error').textContent=error.message;
    if (pendingHistoryFocus && document.activeElement===document.body) {
      historyRefresh.focus({preventScroll:true});
    }
    pendingHistoryFocus=undefined;
  } finally {
    if (request===historyRequest) historyRefresh.removeAttribute('aria-disabled');
  }
}
function reloadVisibleHistory() {
  // Hide stale rows immediately and remember which one had keyboard focus.
  invalidateHistory(focusedHistoryId());
  loadListeningHistory();
}
$('#listening-history-open').onkeydown=preventRepeatedEnter;
historyDialog.onkeydown=preventRepeatedEnter;
$('#listening-history-list').onkeydown=event=>{
  const original=event.target, id=original.dataset.historyPlay;
  if (id && event.key===' ' && !event.repeat && !event.defaultPrevented)
    heldSpace={original,selector:`[data-history-play="${CSS.escape(id)}"]:enabled`};
};
$('#listening-history-open').onclick=()=>{historyDialog.showModal();reloadVisibleHistory();};
historyDialog.addEventListener('close',()=>{if(!historyDialog.open)invalidateHistory();});
document.addEventListener('visibilitychange',()=>{if(historyDialog.open)reloadVisibleHistory();});
catalogChannel?.addEventListener('message',({data})=>{
  if (data?.titleId && !state.stopping) loadListeningHistory();
});
historyChannel?.addEventListener('message',({data})=>{
  if (data==='reset' && historyDialog.open) reloadVisibleHistory();
  else if (data==='played') loadListeningHistory();
});
// Ignore repeat clicks, but let a new play or a change in another tab supersede the pending read.
historyRefresh.onclick=()=>{
  if (!historyRefresh.hasAttribute('aria-disabled')) loadListeningHistory();
};
$('#listening-history-list').onclick=event=>{
  const button=event.target.closest('[data-history-play]');if(!button||button.disabled)return;
  historyDialog.close();playlistPlayer.start(listeningHistory,'最近播放',button.dataset.historyPlay);
};
$('#listening-history-clear').onclick=async()=>{
  if(!confirm('清空最近播放记录？歌曲、歌单和收藏会保留。'))return;
  historyClearing=true;invalidateHistory();
  let failure;
  try {
    await api('/api/listening-history',{method:'DELETE'});
    historyChannel?.postMessage('reset');toast('最近播放记录已清空。');
  } catch(error) { failure=error.message; }
  finally { historyClearing=false; }
  await loadListeningHistory(failure);
};
document.addEventListener('farida-history-change',()=>{
  historyChannel?.postMessage('played');
  loadListeningHistory();
});
