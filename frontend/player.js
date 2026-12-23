import { $, escape as e, icon, toast, copyClipLinks, preventRepeatedEnter } from './ui.js';
import { bindPlaylistDrag, playlistControl } from './playlist-drag.js';

const maxPlaylistItems = 20000;
const maxPlaylistNameLength = 80;
const searchText = Symbol('searchText');

function hidePlaybackPrompt(button) {
  if (button.hidden) return;
  if (document.activeElement===button) $('#player-toggle').focus({preventScroll:true});
  button.hidden=true;
}

function revealQueueButton(list, button) {
  // The positioned queue is already the button's offset parent.
  list.scrollTop=button.offsetTop-45;
}

function playlistOption(id) {
  return $('#playlist-select option[value="'+id+'"]');
}

function samePlaylistOrder(items, ids) {
  if (items.length!==ids.length) return false;
  for (let i=0; i<items.length; i++) {
    if (items[i].id!==ids[i]) return false;
  }
  return true;
}

function playlistNameForSave(edit,inputName) {
  if (inputName!==edit.savedInputName) return inputName;
  return edit.id==null || edit.conflict ? edit.savedName.trim() : null;
}

function namePrefix(name,limit) {
  if (name.length<=limit) return name;
  // Count only the code points we keep, without splitting a surrogate pair.
  let end=0;
  for (let i=0;i<limit && end<name.length;i++) end+=name.codePointAt(end)>0xffff ? 2 : 1;
  return name.slice(0,end);
}

function playlistNameError(name) {
  if (name===null) return '';
  if (!name) return '请输入歌单名称。';
  // The API counts Unicode code points. A browser input's maxlength counts UTF-16 units.
  if (name.length > 2 * maxPlaylistNameLength || Array.from(name).length > maxPlaylistNameLength)
    return `歌单名称最多 ${maxPlaylistNameLength} 个字符。`;
  return '';
}

function normalizeSearchText(value) {
  return String(value??'').normalize('NFKC').toLowerCase()
    .replace(/fareeda|farida|法里達/g,'法里达');
}

function normalizeSearchQuery(value) {
  const query=normalizeSearchText(value).trim();
  // Each term only needs to occur once, even in titles like “Ring Ring Ring”.
  return /\s/.test(query)?[...new Set(query.split(/\s+/))].join(' '):query;
}

function matchesTerms(text, terms) {
  // Avoid creating a callback for each song on every keystroke.
  for (let i=0; i<terms.length; i++) {
    if (!text.includes(terms[i])) return false;
  }
  return true;
}

function songRows(items, indexes, rowMarkup) {
  const rows=indexes ? indexes.map(index=>rowMarkup(items[index],index)) : items.map(rowMarkup);
  return rows.join('');
}

function updateLabel(label, text) {
  // Avoid repeated live announcements and mini-player updates when the text hasn't changed.
  if (label.textContent!==text) label.textContent=text;
}

function updateModeToggle(button, label, enabled) {
  const pressed=String(enabled);
  if (button.getAttribute('aria-pressed')===pressed) return;
  button.setAttribute('aria-pressed',pressed);
  button.textContent=label+(enabled?'：开':'：关');
}

function sameMatches(previous, next) {
  // Null means every song is visible. An empty array means no songs matched.
  if (previous===next) return true;
  if (!previous || !next || previous.length!==next.length) return false;
  for (let i=0; i<next.length; i++) {
    if (previous[i]!==next[i]) return false;
  }
  return true;
}

function showsPlaylistResults(list, indexes, total) {
  const count = indexes?.length ?? total;
  let row = list.firstElementChild;
  if (!count) return row?.classList.contains('playlist-search-empty');
  if (list.childElementCount !== count) return false;
  // Search preserves order. If every song is visible, only the empty hint can mimic a one-song list.
  if (count === total) return !row.classList.contains('playlist-search-empty');
  for (const index of indexes) {
    if (row.firstElementChild?.dataset.dragIndex !== String(index)) return false;
    row = row.nextElementSibling;
  }
  return true;
}

export class PlaylistPlayer {
  constructor(api, parameters, selectedClips, canPlay, onEditRequested) {
    this.canPlay=canPlay;
    this.onEditRequested=onEditRequested;
    this.api=api;this.parameters=parameters;this.selectedClips=selectedClips;
    this.queue=[];this.index=-1;this.generation=0;this.queueRequest=0;this.segments=[];this.segment=0;this.editing=null;
    this.playlistListRequest=0;this.pendingEdit=null;
    this.video=$('#song-video');this.preferencesReady=false;this.compact=false;
    this.shuffle=false;this.repeat='off';this.skipUnavailable=false;this.unavailable=new Set();this.logicalPlay=null;this.recoveryAttempts=0;this.resumePoint=null;this.visited=new Set();this.history=[];this.saveChain=Promise.resolve();
    $('#player-shuffle').onclick=()=>{
      this.shuffle=!this.shuffle;this.visited.clear();this.history=[];
      if(this.shuffle && this.index>=0)this.visited.add(this.index);
      this.modeButtons();this.remember();
    };
    $('#player-skip-unavailable').onclick=()=>{this.skipUnavailable=!this.skipUnavailable;this.modeButtons();this.remember();};
    $('#player-repeat').onclick=()=>{this.repeat={off:'all',all:'one',one:'off'}[this.repeat];this.modeButtons();this.remember();};
    for (const selector of ['#player-shuffle','#player-repeat','#player-skip-unavailable','#player-prev','#player-next','#player-resume'])
      $(selector).onkeydown=preventRepeatedEnter;
    const remembered=$('#player-remembered');
    remembered.onclick=()=>this.resumeRemembered();
    remembered.onkeydown=preventRepeatedEnter;
    this.video.addEventListener('timeupdate',()=>{if(Date.now()-(this.lastSave||0)>5000)this.remember();});
    this.video.addEventListener('pause',()=>this.remember());
    this.video.addEventListener('volumechange',()=>this.schedulePreferences());
    window.addEventListener('pagehide',()=>{this.cancelResumeLoad();this.remember({keepalive:true});this.persistPreferences();});
    $('#play-all').onclick=()=>this.fromResults();
    $('#play-selected').onclick=()=>this.start(this.selectedClips(),'选中片段');
    $('#playlist-new').onclick=()=>this.edit();
    $('#playlist-edit').onclick=()=>this.editSelected();
    $('#playlist-play').onclick=()=>this.playSaved();
    $('#playlist-select').onchange=()=>{
      this.cancelPendingEdit();
      this.updatePlaylistButtons();
    };
    $('#playlist-add-selected').onclick=()=>this.editSelected(this.selectedClips());
    $('#playlist-add-results').onclick=()=>this.addResults();
    $('#playlist-copy-links').onclick=()=>this.copyPlaylistLinks();
    $('#playlist-import-add').onclick=()=>this.importPlaylistLinks();
    $('#playlist-import-text').oninput=()=>{
      if(this.editing)this.editing.linksChecked=false;
      $('#playlist-import-status').textContent='';
    };
    // A held Enter can follow focus or retry an action as soon as its button is enabled again.
    for (const selector of ['#playlist-name','#player-save','#playlist-new','#playlist-edit','#playlist-add-selected',
                            '#playlist-save-button','#playlist-save-copy','#playlist-reload','#playlist-delete',
                            '#playlist-add-results','#playlist-import summary','#playlist-import-add','#playlist-copy-links'])
      $(selector).onkeydown=preventRepeatedEnter;
    $('#playlist-name').oninput=event=>{
      const error=$('#playlist-name-error');
      if (!error.textContent) return;
      const message=playlistNameError(playlistNameForSave(this.editing,event.target.value.trim()));
      if (message!==error.textContent) error.textContent=message;
    };
    $('#playlist-save').onsubmit=event=>{event.preventDefault();this.save();};
    $('#playlist-delete').onclick=()=>this.remove();
    $('#playlist-save-copy').onclick=()=>this.save(true);
    $('#playlist-reload').onclick=()=>this.reloadPlaylist();
    const editor = $('#playlist-dialog');
    const hasDraft = () => this.hasPlaylistChanges() || !!$('#playlist-import-text').value.trim();
    this.warnBeforeUnload = event => {
      if (editor.open && (this.editing?.saving || hasDraft())) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    const discard = () => {
      if (this.editing?.saving) return confirm('歌单操作尚未完成，关闭编辑器？');
      return !hasDraft() || confirm('放弃未保存的歌单修改？');
    };
    editor.addEventListener('cancel', event => { if (!discard()) event.preventDefault(); });
    editor.addEventListener('click', event => {
      if (event.target.closest('.close-dialog') && !discard()) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
    editor.addEventListener('close', () => {
      if (!editor.open) {
        window.removeEventListener('beforeunload', this.warnBeforeUnload);
        this.editing = null;
        $('#playlist-items').replaceChildren();
        $('#playlist-copy-text').value='';
        $('#playlist-import-text').value='';
        if (this.refreshListsOnClose) {
          this.playlistRetry=this.loadPlaylists(this.refreshListsOnClose.selectId).catch(error=>toast(error.message));
        }
      }
    });
    $('#player-save').onclick=()=>{
      const name=namePrefix(this.name ?? '',maxPlaylistNameLength);
      this.edit({name,items:this.queue});
    };
    $('#player-close').onclick=()=>this.stop(true);
    $('#player-prev').onclick=()=>this.previous();
    $('#player-next').onclick=()=>this.next(false);
    $('#player-retry').onclick=()=>this.retry();
    $('#player-resume').onclick=()=>this.resume(this.generation);
    const toggle=$('#player-toggle');
    toggle.onclick=()=>{if(this.failed){this.retry();return;}if(this.video.getAttribute('src'))this.video.paused?this.resume(this.generation):this.pause();};
    toggle.onkeydown=preventRepeatedEnter;
    const compact=$('#player-compact');
    compact.onclick=()=>this.setCompact(!this.compact);
    compact.onkeydown=preventRepeatedEnter;
    const queueList = $('#player-queue');
    queueList.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown Home End');
    queueList.addEventListener('focusin', event => this.setQueueTabStop(event.target.closest('[data-queue-index]')));
    queueList.onkeydown = event => {
      const row = event.target.closest('[data-queue-index]')?.parentElement;
      if (!row || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      let next;
      switch (event.key) {
        case 'Enter':
          // A held key would restart the song and request its media on every repeat.
          if (event.repeat) event.preventDefault();
          return;
        case 'ArrowUp': next = row.previousElementSibling; break;
        case 'ArrowDown': next = row.nextElementSibling; break;
        case 'Home': next = queueList.firstElementChild; break;
        case 'End': next = queueList.lastElementChild; break;
        default: return;
      }
      event.preventDefault();
      next?.querySelector('button')?.focus();
    };
    queueList.onclick=event=>{
      const button=event.target.closest('[data-queue-index]');
      if(!button||!this.canPlay())return;
      const target=Number(button.dataset.queueIndex);
      this.beginQueueRequest();
      // A second click can reuse a pending start, but a saved position must restart at the beginning.
      if(this.loading && target===this.index && !this.resumePoint.segment && !this.resumePoint.position)return;
      this.playWithHistory(target);
    };
    const playlistItems=$('#playlist-items');
    playlistItems.onclick=event=>this.editItem(event);
    playlistItems.onkeydown=event=>{
      if(event.key!=='Enter' || !event.repeat)return;
      // Focus follows a removal to another song, or a move at either end to the opposite direction.
      const index=Number(event.target.dataset.item);
      if(event.target.matches('[data-remove]') || index===0 || index===this.editing.items.length-1)event.preventDefault();
    };
    this.playlistDrag=bindPlaylistDrag(playlistItems,{
      getItems:()=>this.editing?.items||[],
      onMove:(from,to)=>this.moveItem(from,to)
    });
    this.queueSearch=this.bindSearch('player-queue-search','player-queue-clear',()=>this.renderQueue(true));
    this.playlistSearch=this.bindSearch('playlist-search','playlist-search-clear',()=>this.renderEditing({searchOnly:true}));
    this.video.addEventListener('ended',()=>{
      if(!this.video.ended||!this.segments.length)return;
      if(this.segment+1<this.segments.length){this.segment++;this.resumePoint={segment:this.segment,position:0};this.loadSegment(this.generation);}
      else this.next(true);
    });
    // Native controls can seek within the last segment before starting a new listen.
    this.video.addEventListener('seeking',()=>{
      if(!this.logicalPlay && this.segments.length && this.video.paused && !this.video.ended)
        this.resumePoint={segment:this.segment,position:this.video.currentTime};
    });
    this.video.addEventListener('play',()=>{
      if(this.video.paused)return;
      // Native video controls can resume without going through the page's Play button.
      if(this.queueRequestedWhilePaused)this.beginQueueRequest();
      this.queueRequestedWhilePaused=false;
      if(!this.logicalPlay && this.segments.length)this.play(this.index,this.resumePoint);
    });
    this.video.addEventListener('playing',()=>{
      if(!this.segments.length||this.loading||this.handlingFailure===this.generation)return;
      if(this.unavailable.delete(this.index))this.updateNavigation();
      if (this.logicalPlay) this.logicalPlay.playedAt ??= Date.now();
      this.status('正在播放');updateLabel(toggle,'暂停');
      hidePlaybackPrompt($('#player-resume'));this.recordHistory();
    });
    this.video.addEventListener('pause',()=>{
      if(this.segments.length && this.video.paused && !this.video.ended && !this.loading && this.handlingFailure!==this.generation && !this.failed){
        // A pause event can arrive after the user has already requested a new queue.
        if(!this.queueRequestedWhilePaused)this.beginQueueRequest();
        this.status('已暂停');
      }
      updateLabel(toggle,'播放');
    });
    this.video.addEventListener('waiting',()=>{if(this.segments.length&&!this.failed&&this.handlingFailure!==this.generation)this.status('正在缓冲…');});
    this.video.addEventListener('error',()=>{
      if(this.video.getAttribute('src')&&this.segments.length)this.mediaFailure(this.generation);
    });
  }

  setCompact(compact,persist=true) {
    this.compact=!!compact;$('#music-player').classList.toggle('compact',this.compact);
    $('#player-compact').textContent=this.compact?'展开播放器':'收起播放器';
    $('#player-compact').setAttribute('aria-expanded',String(!this.compact));
    const list=$('#player-queue');
    if (this.compact) this.releaseQueueRows();
    else if (!$('#music-player').hidden && this.queue.length && !list.childElementCount) {
      this.renderQueue();
    }
    if(persist){
      if(this.startupPreferences)delete this.startupPreferences.compact;
      this.persistPreferences();
    }
  }
  preferences() {return {volume:this.video.volume,muted:this.video.muted,compact:this.compact};}
  schedulePreferences() {
    // A listener can change a setting and return to its default before the saved values arrive.
    const initial=this.startupPreferences;
    if(initial){
      if(this.video.volume!==initial.volume)delete initial.volume;
      if(this.video.muted!==initial.muted)delete initial.muted;
    }
    if(!this.preferencesReady)return;
    clearTimeout(this.preferencesTimer);this.preferencesTimer=setTimeout(()=>this.persistPreferences(),180);
  }
  persistPreferences() {
    clearTimeout(this.preferencesTimer);
    if(!this.preferencesReady||this.persistenceSuspended)return Promise.resolve();
    const values=this.preferences(), sent=this.sentPreferences;
    const fields=Object.keys(values).filter(key=>values[key]!==sent[key]?.value);
    if(!fields.length)return this.saveChain;
    const sequence=++this.preferenceSequence;
    for(const key of fields)sent[key]={value:values[key],sequence};
    const headers=this.preferenceWriter?{
      'X-Farida-Preference-Writer':this.preferenceWriter,
      'X-Farida-Preference-Sequence':String(sequence),
      'X-Farida-Preference-Fields':fields.join(',')
    }:{};
    // Start the small request immediately so closing the page cannot strand it
    // behind a pending queue save. The backend rejects older sequence numbers.
    const request=this.api('/api/player-preferences',{method:'PATCH',body:JSON.stringify(values),headers,keepalive:true}).catch(()=>{
      // Retry only the fields this failed request is still responsible for.
      for(const key of fields)if(sent[key]?.sequence===sequence)delete sent[key];
    });
    this.saveChain=Promise.all([this.saveChain,request]).then(()=>{});
    return this.saveChain;
  }

  bindSearch(inputId,clearId,render) {
    const input=$('#'+inputId),clear=$('#'+clearId);
    let composing=false,appliedQuery='';
    const update=()=>{
      clear.hidden=!input.value;
      render();
    };
    input.addEventListener('compositionstart',()=>{composing=true;});
    input.addEventListener('compositionend',()=>{composing=false;update();});
    input.oninput=event=>{if(!composing&&!event.isComposing)update();};
    input.onkeydown=event=>{
      if(composing||event.isComposing||event.keyCode===229)return;
      if(event.key==='Enter')event.preventDefault();
      // Holding Escape to clear search must not also dismiss the playlist editor.
      if(event.key==='Escape' && (input.value || event.repeat)){
        event.preventDefault();event.stopPropagation();
        if(input.value){input.value='';update();}
      }
    };
    clear.onclick=()=>{input.value='';update();input.focus();};
    return {
      get appliedQuery() {return appliedQuery;},
      read(searchOnly) {
        // Equivalent edits can skip the scan. A changed list still needs the current filter.
        const query=composing?appliedQuery:normalizeSearchQuery(input.value);
        if(searchOnly && query===appliedQuery)return null;
        appliedQuery=query;
        return appliedQuery;
      },
      reset() {
        composing=false;
        input.value=appliedQuery='';
        clear.hidden=true;
      }
    };
  }
  matchingIndexes(items,query,previousQuery,candidates,start=0) {
    // An unfiltered list can use the original items directly. An empty array means no matches.
    if(!query)return null;
    // Null means every song matched. Undefined means the list changed and needs a full scan.
    if (candidates!==undefined && previousQuery) {
      // Shortening a search that already showed every song cannot reveal any more rows.
      if (candidates===null && !start && previousQuery.includes(query)) return null;
      // Previous matches already contain every complete term before the one being extended.
      if (query.startsWith(previousQuery)) query=query.slice(query.lastIndexOf(' ',previousQuery.length)+1);
      // Edits anywhere in the query can reuse the matches if every old term is still required.
      else if (candidates && !matchesTerms(query,previousQuery.split(' '))) candidates=null;
      // The remaining songs already contain every old term, even after a reorder.
      else if (!start && query.includes(' ')) {
        query=query.split(' ').filter(term=>!previousQuery.includes(term)).join(' ');
        if (!query) return candidates;
      }
    }
    // Typing usually leaves just one term to check, even in a longer search.
    const remaining=query.includes(' ') ? query.split(' ') : null;
    const first=remaining ? remaining.shift() : query;
    // Keep the original list until the first miss. Appends always need explicit indexes.
    let matches=start ? [] : null;
    const count=candidates?.length ?? items.length;
    for (let i=start;i<count;i++) {
      const index=candidates ? candidates[i] : i;
      const item=items[index];
      let text=item[searchText];
      if(text===undefined){
        text=normalizeSearchText([item.display_song_title,item.uploader_name,item.raw_title,item.raw_part_title].join(' '));
        // A renamed selection is a spread copy. Keep the cached text non-enumerable.
        if(Object.isExtensible(item))Object.defineProperty(item,searchText,{value:text});
      }
      if (text.includes(first) && (!remaining || matchesTerms(text,remaining))) matches?.push(index);
      else if (!matches) {
        matches=candidates ? candidates.slice(0,i) : [];
        if (!candidates) for (let j=0;j<i;j++) matches.push(j);
      }
    }
    return matches ?? candidates ?? null;
  }
  setQueueTabStop(button) {
    if (this.queueTabStop === button) return;
    if (this.queueTabStop) this.queueTabStop.tabIndex = -1;
    if (button) button.tabIndex = 0;
    this.queueTabStop = button;
  }
  releaseQueueRows() {
    this.setQueueTabStop(null);
    this.queueMatches=undefined;
    $('#player-queue').replaceChildren();
  }
  queueButton(list,index) {
    if (index<0) return null;
    const matches=this.queueMatches;
    if (!matches) return list.children[index]?.firstElementChild ?? null;
    // Filtering preserves order and can only move a song to an earlier row.
    let low=0,high=Math.min(index,matches.length-1);
    while (low<=high) {
      const mid=Math.floor((low+high)/2);
      if (matches[mid]===index) return list.children[mid]?.firstElementChild ?? null;
      if (matches[mid]<index) low=mid+1;
      else high=mid-1;
    }
    return null;
  }
  renderQueue(searchOnly=false) {
    if (this.compact) return;
    const previousQuery=this.queueSearch.appliedQuery;
    const query=this.queueSearch.read(searchOnly);
    if(query===null)return;
    const matches=this.matchingIndexes(this.queue,query,previousQuery,searchOnly ? this.queueMatches : undefined);
    updateLabel($('#player-queue-count'),query?`${matches?.length ?? this.queue.length} / ${this.queue.length} 首`:`共 ${this.queue.length} 首`);
    const list = $('#player-queue'), hadFocus = list.contains(document.activeElement);
    if (searchOnly && sameMatches(this.queueMatches,matches)) {
      // Clearing a search can leave every row intact while the playing song is offscreen.
      const current=!query && !hadFocus && this.queueButton(list,this.index);
      if (current) revealQueueButton(list,current);
      return;
    }
    this.queueMatches=matches;
    list.innerHTML=songRows(this.queue,matches,(item,index)=>{
      return `<li><button tabindex="-1" data-queue-index="${index}" ${index===this.index?'aria-current="true"':''} title="${e(item.raw_title||item.display_song_title)}"><span>${index+1}</span><b>${e(item.display_song_title)}</b><small>${e(item.uploader_name)}</small></button></li>`;
    }) || '<li class="playlist-search-empty">没有匹配的歌曲</li>';
    const selected=this.queueButton(list,this.index);
    this.setQueueTabStop(selected || list.querySelector('button'));
    if (hadFocus) (this.queueTabStop || $('#player-queue-search')).focus();
    else if (selected && (!searchOnly || !query)) revealQueueButton(list,selected);
  }
  status(message) {updateLabel($('#player-status'),message);}
  failure(message) {
    this.loading=false;this.failed=true;this.video.pause();this.status(message);$('#player-retry').hidden=false;
    updateLabel($('#player-toggle'),'播放');hidePlaybackPrompt($('#player-resume'));this.remember();
  }
  position() {
    if(this.resumePoint)return {...this.resumePoint};
    return {segment:this.segment,position:Number.isFinite(this.video.currentTime)?this.video.currentTime:0};
  }
  retry(automatic=false) {
    if(!this.canPlay()||!this.queue[this.index])return;
    const position=this.position();
    if(!automatic){
      this.beginQueueRequest();
      this.recoveryAttempts=0;
    }
    return this.play(this.index,position,true);
  }
  async handleFailure(error,generation) {
    if(generation!==this.generation||error.name==='AbortError')return;
    this.handlingFailure=generation;this.resumePoint=this.position();this.video.pause();
    const category=error.category||(error.status===401?'authentication':error.status===429?'restricted':error instanceof TypeError?'network':'upstream');
    if(category==='network'&&this.recoveryAttempts<1){
      this.recoveryAttempts++;this.status('连接中断，正在恢复播放…');return this.retry(true);
    }
    if(this.skipUnavailable&&['unavailable','unsupported'].includes(category)){
      this.unavailable.add(this.index);
      const target=this.nextIndex(false,true);
      if(target!==undefined)return this.playWithHistory(target);
      this.updateNavigation();
      this.failure('队列中已没有可继续播放的歌曲。可重试当前歌曲，或打开原视频。');return;
    }
    this.failure(error.message||'暂时无法播放，请重试或打开原视频。');
  }
  async mediaFailure(generation) {
    if(generation!==this.generation||this.handlingFailure===generation)return;
    this.handlingFailure=generation;this.resumePoint=this.position();this.video.pause();
    const code=this.video.error?.code,key=this.video.getAttribute('src')?.split('/').pop();
    let detail={};
    try {if(key)detail=await this.api('/api/playback/status/'+encodeURIComponent(key),{signal:this.abort.signal});}
    catch(error){if(error.name==='AbortError')return;detail={category:'network',message:'视频连接中断，请重试或打开原视频。'};}
    if(generation!==this.generation)return;
    const error=new Error(detail.message||((code===3||code===4)?'此视频格式暂不支持页面内播放，请打开原视频。':'视频连接中断，请重试或打开原视频。'));
    error.category=detail.category||((code===3||code===4)?'unsupported':'network');
    return this.handleFailure(error,generation);
  }
  async recordHistory() {
    const logical=this.logicalPlay;
    if(this.persistenceSuspended||!logical?.playedAt||logical.recorded||logical.pending)return;
    logical.pending=true;
    try {
      // Capture playback time at the first playing event, even if restore defers this write.
      const event={clip_id:logical.id,history_generation:logical.historyGeneration,played_at_ms:logical.playedAt};
      const result=await this.api('/api/listening-history',{method:'POST',body:JSON.stringify(event)});
      logical.recorded=true;
      if (result.saved) document.dispatchEvent(new Event('farida-history-change'));
    } catch { /* A history write must not interrupt playback. */ }
    finally {logical.pending=false;}
  }
  async initialize() {
    try {this.playlistChannel=new BroadcastChannel('farida-playlists');} catch {}
    this.playlistChannel?.addEventListener('message',async()=>{
      // Let a retried save refresh select the local playlist before fetching other changes.
      if (this.playlistRetry) await this.playlistRetry;
      if (!this.persistenceSuspended) this.refreshAfterPlaylistChange().catch(error=>toast(error.message));
    });
    // Retry only the initial reads. Later playlist edits have their own recovery paths.
    const startupRead=read=>read().catch(error=>{
      if(this.persistenceSuspended || error.name==='AbortError' || (error.status && error.status<500))throw error;
      return read();
    });
    const lists=startupRead(()=>this.loadPlaylists()).catch(()=>toast('暂时无法读取本地歌单。刷新页面可重试。'));
    try {
      const initial=this.preferences();
      this.startupPreferences=initial;
      const summary=await startupRead(()=>this.api('/api/player-state?summary=true'));
      this.preferenceWriter=summary.preference_writer;this.preferenceSequence=0;
      // A saved playlist can start while the playback summary is still loading.
      const stored={volume:summary.volume??1,muted:!!summary.muted,compact:!!summary.compact};
      if(this.video.volume===initial.volume)this.video.volume=stored.volume;
      if(this.video.muted===initial.muted)this.video.muted=stored.muted;
      if(this.compact===initial.compact)this.setCompact(stored.compact,false);
      this.sentPreferences={};
      for(const [key,value] of Object.entries(stored))this.sentPreferences[key]={value};
      this.preferencesReady=true;
      this.persistPreferences();
      if (!this.queue.length) {
        this.saved=summary;this.applySavedModes(summary);
      }
      this.updateResumeButton();
    } catch { /* Playback memory must not prevent opening the library. */ }
    finally {this.startupPreferences=null;}
    await lists;
  }
  applySavedModes(saved) {
    this.shuffle=saved.shuffle;this.repeat=saved.repeat;this.skipUnavailable=!!saved.skip_unavailable;
    this.modeButtons();
  }
  cancelResumeLoad() {
    if (!this.resumeLoad) return;
    this.resumeLoad.abort();
    this.resumeLoad=null;
    $('#player-remembered').disabled=false;
  }
  beginQueueRequest(control=null) {
    // A refreshed catalog or playlist chooser has fresh controls even when IDs match.
    this.pendingQueueControl=control;
    this.cancelResumeLoad();$('#play-all').disabled=false;
    this.queueRequestedWhilePaused=this.video.paused;
    return ++this.queueRequest;
  }
  updateResumeButton() {
    const button=$('#player-remembered');
    const canShow=this.saved && !this.persistenceSuspended && this.canPlay() && $('#music-player').hidden;
    const clip=canShow && (this.saved.items===this.queue ? this.queue[this.index] : this.saved.current_item);
    if (!clip) this.cancelResumeLoad();
    button.hidden=!clip;button.disabled=!!this.resumeLoad;
    if (clip) button.textContent='继续播放：'+clip.display_song_title;
  }
  async resumeRemembered() {
    const saved=this.saved;
    if (!saved || this.resumeLoad || this.persistenceSuspended || !this.canPlay()) return;
    const button=$('#player-remembered'), hadFocus=document.activeElement===button;
    // Disabling Resume drops focus to the page. Respect any control chosen during the read.
    const keepFocus=()=>hadFocus && (document.activeElement===button || document.activeElement===document.body);
    this.beginQueueRequest();
    if (saved.items===this.queue) {
      // Keep the original queue and its progress key. Rebuild its visible rows on demand.
      this.saved=null;
      button.hidden=true;
      $('#music-player').hidden=false;
      this.logicalPlay=saved.logicalPlay;
      this.renderQueue();
      this.recoveryAttempts=0;
      this.play(this.index,saved,!!this.logicalPlay);
    } else {
      const load=new AbortController();this.resumeLoad=load;this.updateResumeButton();
      try {
        const full=await this.api('/api/player-state?compact=true&resume=true',{signal:load.signal});
        if (this.resumeLoad!==load || this.saved!==saved || this.persistenceSuspended || !this.canPlay()) return;
        const current=full.items.find(item=>item.id===full.current_id && item.playback_url);
        if (!current || full.current_id!==saved.current_id || full.resume_queue_key!==saved.resume_queue_key) {
          this.saved=current?{current_id:current.id,current_item:current,resume_queue_key:full.resume_queue_key}:null;
          toast(current?`播放记录已更新为「${full.name}」中的「${current.display_song_title}」，请再次点击继续播放。`:'已保存的歌曲当前无法播放。');
          return;
        }
        this.resumeLoad=null;
        this.applySavedModes(full);
        this.start(full.items,full.name,full.current_id,full);
      } catch(error) {
        if (this.resumeLoad===load) toast('未能读取上次播放的队列，可再次点击「继续播放」。'+error.message);
        return;
      } finally {
        if (this.resumeLoad===load) {
          this.resumeLoad=null;this.updateResumeButton();
          // A missing song removes Resume. The active tab stays available in either view.
          if (keepFocus()) (button.hidden ? $('.nav-item.active') : button).focus({preventScroll:true});
        }
      }
    }
    if (keepFocus() && !$('#music-player').hidden) $('#player-compact').focus({preventScroll:true});
  }
  modeButtons() {
    updateModeToggle($('#player-shuffle'),'随机',this.shuffle);
    updateLabel($('#player-repeat'),{off:'循环：关',all:'列表循环',one:'单曲循环'}[this.repeat]);
    updateModeToggle($('#player-skip-unavailable'),'跳过失效',this.skipUnavailable);
    this.updateNavigation();
  }
  updateNavigation() {
    const prev=$('#player-prev'),next=$('#player-next'),focused=document.activeElement;
    prev.disabled=this.previousPosition()<0;
    next.disabled=!this.hasManualNext();
    if ((focused===prev || focused===next) && focused.disabled) $('#player-toggle').focus({preventScroll:true});
  }
  hasManualNext() {
    const skipped=this.skipUnavailable?this.unavailable.size:0;
    if(this.repeat==='all')return this.queue.length>skipped;
    if(!this.shuffle)return this.nextIndex(false)!==undefined;
    // Checking the button must not draw a random song or start a new shuffle cycle.
    const remaining=this.queue.length-this.visited.size;
    if(!remaining)return false;
    if(remaining>skipped)return true;
    return this.queue.some((_,index)=>!this.visited.has(index)&&!this.unavailable.has(index));
  }
  nextIndex(ended,skipping=false) {
    const allowed=index=>!(this.skipUnavailable&&this.unavailable.has(index));
    if(ended&&this.repeat==='one'&&!skipping&&allowed(this.index))return this.index;
    if(this.shuffle){
      // Even the last unplayed song takes one queue length of draws on average.
      // Bound the search there before falling back to a scan of eligible songs.
      const hasUnvisited=this.visited.size<this.queue.length;
      const attempts=hasUnvisited?this.queue.length:0;
      for(let i=0;i<attempts;i++){
        const index=Math.floor(Math.random()*this.queue.length);
        if(!this.visited.has(index)&&allowed(index))return index;
      }
      const choices=[];
      if(hasUnvisited){
        for(let i=0;i<this.queue.length;i++){
          if(!this.visited.has(i)&&allowed(i))choices.push(i);
        }
      }
      if(!choices.length&&this.repeat==='all'){
        this.visited=new Set([this.index]);
        // With no skipped songs, draw directly from every position except the current one.
        if(this.queue.length>1&&(!this.skipUnavailable||!this.unavailable.size)){
          const pick=Math.floor(Math.random()*(this.queue.length-1));
          return pick<this.index?pick:pick+1;
        }
        for(let i=0;i<this.queue.length;i++){
          if(i!==this.index&&allowed(i))choices.push(i);
        }
        if(!choices.length&&allowed(this.index)&&!skipping)choices.push(this.index);
      }
      return choices.length?choices[Math.floor(Math.random()*choices.length)]:undefined;
    }
    for(let i=this.index+1;i<this.queue.length;i++)if(allowed(i))return i;
    if(this.repeat==='all')for(let i=0;i<=this.index;i++)if(allowed(i))return i;
    return undefined;
  }
  next(ended) {
    if(!this.canPlay()||!this.queue.length)return;
    const target=this.nextIndex(ended);
    if(target===undefined){
      if(ended){
        this.logicalPlay=null;
        this.resumePoint={segment:0,position:0};
        this.status('歌单已播放完');
      }
      this.remember();return;
    }
    // A manual track choice supersedes a pending playlist load. An ended event does not.
    if(!ended)this.beginQueueRequest();
    this.playWithHistory(target);
  }
  playWithHistory(target) {
    if(this.shuffle && this.index>=0 && target!==this.index)this.history.push(this.index);
    return this.play(target);
  }
  previousPosition() {
    // Skipping unavailable songs can bring shuffle back to the current track.
    const end=this.shuffle?this.history.length:this.index;
    for(let position=end-1;position>=0;position--){
      const index=this.shuffle?this.history[position]:position;
      if(index!==this.index && (!this.skipUnavailable || !this.unavailable.has(index)))return position;
    }
    return -1;
  }
  previous() {
    if (!this.canPlay()) return;
    const position=this.previousPosition();
    if(position<0)return;
    this.beginQueueRequest();
    const target=this.shuffle?this.history[position]:position;
    if(this.shuffle){
      this.history.length=position;
      this.visited.delete(this.index);
    }
    this.play(target);
  }
  remember({keepalive=false,includePending=keepalive}={}) {
    const current=this.queue[this.index];
    // Closing or backing up saves the selected song and position even before its URL arrives.
    const pending=includePending && this.loading && this.resumePoint;
    if(this.persistenceSuspended||!current||(!this.segments.length&&!this.failed&&!pending)){
      return this.saveChain;
    }
    this.lastSave=Date.now();
    let queueSave=this.queueSave, replacingSavedWindow=false;
    // Keep every song live. Persist one contiguous window containing the current song.
    if (this.index<queueSave.start || this.index>=queueSave.start+maxPlaylistItems) {
      replacingSavedWindow=!!queueSave.key;
      const block=Math.floor(this.index/maxPlaylistItems)*maxPlaylistItems;
      const start=Math.min(block,this.queue.length-maxPlaylistItems);
      queueSave=this.queueSave={key:null,sequence:0,start};
    }
    const sequence=++queueSave.sequence;
    const progress={current_id:current.id,...this.position(),shuffle:this.shuffle,
      repeat:this.repeat,skip_unavailable:this.skipUnavailable};
    const queue=this.queue,name=this.name,preferences=this.preferences();
    const save=async()=>{
      if(this.persistenceSuspended)return;
      if(queueSave.key){
        const body=JSON.stringify({...progress,queue_key:queueSave.key,sequence});
        await this.api('/api/player-state',{method:'PATCH',body,keepalive});
      }else{
        // Send the full order only when establishing a queue (including a resumed queue).
        const ids=new Array(Math.min(queue.length-queueSave.start,maxPlaylistItems));
        for(let i=0;i<ids.length;i++)ids[i]=queue[queueSave.start+i].id;
        // PlayerState allows 200 Unicode code points; generated group labels can be longer.
        const savedName=namePrefix(name,200);
        const body=JSON.stringify({name:savedName,clip_ids:ids,...progress,...preferences});
        const headers=this.preferenceWriter?{'X-Farida-Preference-Writer':this.preferenceWriter}:{};
        // Checkpoint early playback without replacing unread preferences with defaults.
        const path=this.preferencesReady?'/api/player-state':'/api/player-state?preserve_preferences=true';
        const result=await this.api(path,{method:'PUT',body,headers,keepalive:keepalive&&body.length<50000});
        queueSave.key=result.queue_key;
      }
    };
    // Old checkpoints are scoped to their key. They cannot overwrite a replacement window.
    // An unacknowledged full write still has to finish before another full write starts.
    if(replacingSavedWindow || (keepalive&&queueSave.key)){
      const immediate=save().catch(()=>{});
      this.saveChain=Promise.all([this.saveChain,immediate]).then(()=>{});
      return immediate;
    }
    this.saveChain=this.saveChain.then(save).catch(()=>{});
    return this.saveChain;
  }
  async results() {
    const params=this.parameters();params.delete('page');params.delete('page_size');
    return (await this.api('/api/play-queue?'+params)).items;
  }
  async fromResults(link) {
    if (!this.canPlay() || (link && link===this.pendingQueueControl)) return;
    const id=link?.dataset.play, request=this.beginQueueRequest(link);
    const button=$('#play-all'), hadFocus=id===undefined && document.activeElement===button;
    button.disabled=true;
    let items;
    try {
      items=await this.results();
    } catch(error) {
      if(request===this.queueRequest)toast(error.message);
      return;
    } finally {
      if(request===this.queueRequest) {
        this.pendingQueueControl=null;
        button.disabled=false;
        if (hadFocus && document.activeElement===document.body) button.focus({preventScroll:true});
      }
    }
    if(request!==this.queueRequest)return;
    try {this.start(items,'当前筛选结果',id);}
    catch(error) {toast(error.message);}
  }
  start(items,name,id,resume=null) {
    if (!this.canPlay()) return;
    this.beginQueueRequest();
    // Catalog results, playlists, history and selections have unique clip IDs.
    // Only a restored playback queue can contain repeats.
    const seen=resume ? new Set() : null;
    let playable=items, count=0, startIndex=id?-1:0;
    // Keep the snapshot intact. Only copy and compact it when a song is skipped.
    for(const item of items){
      if(!item.playback_url || seen?.has(item.id)){
        if(playable===items)playable=items.slice();
        continue;
      }
      if(startIndex<0 && item.id===id)startIndex=count;
      seen?.add(item.id);
      if(playable!==items)playable[count]=item;
      count++;
    }
    if(playable!==items)playable.length=count;
    if(!playable.length){toast('这个列表中还没有可播放的片段。');return;}
    if(startIndex<0){toast('此片段当前不可播放。');return;}
    this.remember();this.segments=[];
    this.queueSave={key:null,sequence:0,start:0};
    this.saved=null;
    this.queue=playable;this.name=name;this.visited=new Set();this.history=[];this.unavailable=new Set();
    $('#player-remembered').hidden=true;
    $('#player-queue-name').textContent=name;
    this.queueSearch.reset();
    this.index=-1;this.renderQueue();
    $('#music-player').hidden=false;
    const messages=[];
    if(items.length>playable.length)messages.push(`已跳过 ${items.length-playable.length} 个不可用或重复片段。`);
    if(playable.length>maxPlaylistItems)messages.push('本次可播放全部歌曲。重新打开时将恢复上次位置及附近最多 20,000 首。');
    if(messages.length)toast(messages.join(''));
    this.play(startIndex,resume);
  }
  async play(index,resume=null,recovering=false) {
    if(!this.canPlay()||index<0||index>=this.queue.length)return;
    this.remember();
    const generation=++this.generation;
    this.abort?.abort();this.abort=new AbortController();
    const previousIndex=this.index;
    this.index=index;this.segments=[];this.loading=true;this.failed=false;this.handlingFailure=null;
    if(this.shuffle)this.visited.add(index);
    if(!recovering){this.logicalPlay={id:this.queue[index].id,recorded:false,pending:false};this.recoveryAttempts=0;}
    this.resumePoint={segment:resume?.segment||0,position:resume?.position||0};
    this.video.pause();this.video.removeAttribute('src');this.video.load();
    const clip=this.queue[index], list=$('#player-queue');
    const selected=this.queueButton(list,index);
    // New queues start at -1. A retry or repeat keeps the current song and its marker.
    if (previousIndex!==index) {
      this.trackGeneration=generation;
      $('#player-title').textContent=clip.display_song_title;
      $('#player-position').textContent=`${index+1} / ${this.queue.length}`;
      $('#player-original').href=clip.playback_url;$('#player-original').dataset.open=clip.id;
      this.queueButton(list,previousIndex)?.removeAttribute('aria-current');
      selected?.setAttribute('aria-current','true');
    }
    this.updateNavigation();
    hidePlaybackPrompt($('#player-retry'));hidePlaybackPrompt($('#player-resume'));
    // When browsing with the keyboard, automatic playback keeps the focused row in view.
    if (selected && !list.contains(document.activeElement)) {
      this.setQueueTabStop(selected);
      revealQueueButton(list,selected);
    }
    this.status('正在读取视频…');
    try {
      const result=await this.api(`/api/clips/${encodeURIComponent(clip.id)}/play`,{method:'POST',signal:this.abort.signal});
      if(generation!==this.generation)return;
      if(!result.segments?.length||result.segments.some(part=>!/^\/api\/playback\/media\/[A-Za-z0-9_-]+$/.test(part.url)))throw Object.assign(new Error('播放地址异常，请打开原视频。'),{category:'upstream'});
      if (!this.logicalPlay.playedAt) this.logicalPlay.historyGeneration=result.history_generation;
      this.segments=result.segments;this.segment=Math.min(resume?.segment||0,this.segments.length-1);
      this.seekPosition=resume?.position||0;
      this.loadSegment(generation);
    } catch(error) {
      if(generation!==this.generation||error.name==='AbortError')return;
      this.handleFailure(error,generation);
    }
  }
  loadSegment(generation) {
    if(generation!==this.generation)return;
    this.loading=false;
    const position=this.seekPosition||0;this.seekPosition=0;
    this.video.onloadedmetadata=()=>{
      if(generation!==this.generation)return;
      if(position>0){
        const maximum=Number.isFinite(this.video.duration)?Math.max(0,this.video.duration-0.1):position;
        this.video.currentTime=Math.min(position,maximum);
      }
      this.resumePoint=null;this.remember();
    };
    this.video.src=this.segments[this.segment].url;
    this.resume(generation,true);
  }
  pause() {
    this.video.pause();
    // Cancel an older queue lookup now, before the browser delivers the pause event.
    this.beginQueueRequest();
  }
  async resume(generation,automatic=false) {
    if (generation!==this.generation || !this.canPlay()) return;
    // Manual Play supersedes a pending queue. Loading the next segment does not.
    if (!automatic) this.beginQueueRequest();
    this.queueRequestedWhilePaused=false;
    if (!this.logicalPlay && this.segments.length) return this.play(this.index,this.resumePoint);
    try {await this.video.play();}
    catch(error) {
      if(generation!==this.generation||error.name==='AbortError')return;
      if(error.name==='NotAllowedError'){
        this.status('点击播放，开始连续播放歌单');$('#player-resume').hidden=false;
      } else if(this.video.error)this.mediaFailure(generation);
      else this.handleFailure(Object.assign(new Error('暂时无法播放，请重试或打开原视频。'),{category:error.name==='NotSupportedError'?'unsupported':'network'}),generation);
    }
  }
  stop(keepResume=false) {
    const panel=$('#music-player'), remembered=$('#player-remembered'), current=this.queue[this.index];
    if (keepResume && !this.persistenceSuspended) {
      if (current && !panel.hidden)
        this.saved={items:this.queue,current_id:current.id,logicalPlay:this.logicalPlay,...this.position()};
    } else if (!panel.hidden || this.saved?.items===this.queue) {
      this.saved=null;
    }
    this.persistPreferences();
    // Closing removes the media source, so pagehide cannot capture this checkpoint later.
    this.remember({keepalive:keepResume});
    this.loading=false;
    ++this.generation;this.beginQueueRequest();this.abort?.abort();this.segments=[];this.logicalPlay=null;this.handlingFailure=null;this.failed=false;
    this.video.pause();this.video.removeAttribute('src');this.video.load();
    panel.hidden=true;$('#play-all').disabled=false;
    this.releaseQueueRows();
    if (!keepResume) {
      this.queue=[];this.index=-1;this.history=[];this.visited.clear();this.unavailable.clear();
    }
    if (keepResume) {
      this.updateResumeButton();
      if (!remembered.hidden) remembered.focus({preventScroll:true});
    } else remembered.hidden=true;
  }
  async loadPlaylists(id, editor) {
    this.refreshListsOnClose=null;
    const select=$('#playlist-select'), initial=select.value, request=++this.playlistListRequest;
    const result=await this.api('/api/playlists').catch(error=>{
      // A newer refresh supersedes this failure too. Don't retry or warn over its selection.
      if(request===this.playlistListRequest)throw error;
    });
    if (request!==this.playlistListRequest) return;
    const previous=id!=null && (editor ? this.currentEditor(editor) : !$('#playlist-dialog').open) && initial===select.value ? id : select.value;
    select.innerHTML='<option value="">我的歌单</option>'+result.items.map(list=>`<option value="${e(list.id_text ?? list.id)}">${e(list.name)} (${list.count})</option>`).join('');
    if (previous!=='') {
      select.value=String(previous);
      if (select.selectedIndex<0) select.selectedIndex=0;
    }
    this.updatePlaylistButtons();
  }
  updatePlaylistButtons() {
    const select=$('#playlist-select'), play=$('#playlist-play'), edit=$('#playlist-edit');
    const empty=!select.value;
    if (empty && (document.activeElement===play || document.activeElement===edit)) select.focus({preventScroll:true});
    play.disabled=empty;edit.disabled=empty;
  }
  async playSaved() {
    if (!this.canPlay()) return;
    const option=$('#playlist-select').selectedOptions[0];
    if (!option?.value || option===this.pendingQueueControl) return;
    const id=option.value, request=this.beginQueueRequest(option);
    // Deleting a playlist can finish before its earlier Play request returns.
    const current=()=>request===this.queueRequest && !!playlistOption(id);
    try {
      const result=await this.api('/api/playlists/'+id);
      if(current()) this.start(result.items,result.name);
    } catch(error) {
      if(!current())return;
      if(error.status===404){
        toast('这个歌单已不存在。');
        this.loadPlaylists().catch(error=>toast(error.message));
      }else toast(error.message);
    } finally {
      if (request===this.queueRequest) this.pendingQueueControl=null;
    }
  }
  cancelPendingEdit() { this.pendingEdit=null; }
  async editSelected(add=[]) {
    const select=$('#playlist-select'), option=select.selectedOptions[0], id=select.value;
    if (!id) return this.edit(null,add);
    // Edit and Add Selected share a read, but the latest click decides what to add.
    if (this.pendingEdit?.option===option) {
      this.pendingEdit.add=add;
      return;
    }
    this.onEditRequested();
    const request={option,add};
    this.pendingEdit=request;
    const current=()=>request===this.pendingEdit && id===select.value &&
      !document.querySelector('dialog[open]');
    try {
      const result=await this.api('/api/playlists/'+id);
      if(current()) this.edit(result,request.add);
    } catch(error) {
      if (!current()) return;
      toast(error.message);
      if (error.status===404) this.loadPlaylists().catch(error=>toast(error.message));
    } finally {
      if (request===this.pendingEdit) this.cancelPendingEdit();
    }
  }
  notifyPlaylistChange() {this.playlistChannel?.postMessage('changed');}
  async refreshAfterPlaylistChange(edit) {
    // A change from another window must not replace a draft or its pending selection.
    if (this.editing!==edit && $('#playlist-dialog').open) this.refreshListsOnClose??={};
    else await this.loadPlaylists();
  }
  currentEditor(edit) {return edit===this.editing && $('#playlist-dialog').open;}
  updateEditorActions() {
    const edit=this.editing, busy=!!(edit.saving || edit.resolving);
    $('#playlist-import-text').readOnly=busy;
    // Keep focus on the active lookup for keyboard retries. Both handlers guard against repeat clicks.
    for (const [button,action] of [[$('#playlist-import-add'),'links'],[$('#playlist-add-results'),'results']]) {
      const pending=edit.resolving===action;
      button.disabled=busy && !pending;
      if (pending) button.setAttribute('aria-disabled','true');
      else button.removeAttribute('aria-disabled');
    }
    $('#playlist-add-results').textContent=edit.resolving==='results'?'正在加入…':'加入当前筛选结果';
    $('#playlist-save-button').disabled=busy;
    $('#playlist-save-button').hidden=!!edit.conflict;
    $('#playlist-delete').hidden=edit.id==null || !!edit.conflict;
    $('#playlist-delete').disabled=busy;
    $('#playlist-save-copy').hidden=!edit.conflict;
    $('#playlist-save-copy').disabled=busy;
    $('#playlist-reload').hidden=!edit.conflict || !!edit.deleted;
    $('#playlist-reload').disabled=busy;
  }
  hasPlaylistChanges() {
    const edit = this.editing;
    if (!edit) return false;
    if (edit.deleted) return true; // The draft is the only remaining copy, even after undo.
    return $('#playlist-name').value.trim() !== edit.savedInputName || !samePlaylistOrder(edit.items,edit.savedIds);
  }
  edit(list=null,add=[]) {
    if ($('#playlist-dialog').open) return;
    this.cancelPendingEdit();
    this.onEditRequested();
    this.setDraft(list,add);
    $('#playlist-dialog').showModal();$('#playlist-name').focus();
    window.addEventListener('beforeunload', this.warnBeforeUnload);
  }
  setDraft(list, add=[]) {
    const original=list?.items ?? [], id=list?.id_text ?? list?.id ?? null;
    const items=id===null ? original.slice(0,maxPlaylistItems) : original.slice();
    const savedName=list?.name ?? '', nameInput=$('#playlist-name');
    nameInput.value=savedName;
    $('#playlist-name-error').textContent='';
    // A single-line input can display a stored name differently, or even as an empty string.
    nameInput.required=id===null || !!nameInput.value;
    this.editing = {id, revision:list?.revision, savedName, savedInputName:nameInput.value.trim(),
                    savedIds:items.map(item=>item.id), items};
    const overflow=original.length-items.length+this.addItems(add).overflow;
    $('#playlist-import').open=false;
    $('#playlist-import-text').value='';
    $('#playlist-import-status').textContent='';
    this.updateEditorActions();
    this.playlistSearch.reset();
    $('#playlist-error').textContent=overflow?`歌单最多 20,000 首，另有 ${overflow} 首未加入。`:'';
    $('#playlist-dialog-title').textContent=id===null?'新建歌单':'编辑歌单';
    this.renderEditing();
  }
  addItems(items) {
    if (!items.length) return {added:0,existing:0,overflow:0};
    const current=this.editing.items;
    // A few direct lookups cost less than building a set of up to 20,000 playlist IDs.
    let ids;
    if (items.length>4) {
      ids=new Set();
      for (const song of current) ids.add(song.id);
    }
    let added=0, existing=0, overflow=0;
    for (const item of items) {
      if (ids ? ids.has(item.id) : current.some(song=>song.id===item.id)) { existing++; continue; }
      if (current.length>=maxPlaylistItems) { overflow++; continue; }
      current.push(item);ids?.add(item.id);added++;
    }
    return {added,existing,overflow};
  }
  async importPlaylistLinks() {
    const edit=this.editing, input=$('#playlist-import-text'), status=$('#playlist-import-status');
    if (!edit || edit.resolving || edit.saving) return;
    // A failed retry must not let Save discard text left by an earlier partial import.
    edit.linksChecked=false;
    const text=input.value, links=[], breakBefore=[], maxLineLength=2048;
    // Textareas normalize CRLF, but pasted Unicode line and paragraph breaks survive.
    const lineBreak=/[\n\u0085\u2028\u2029]/g;
    let start=0, separated=false;
    // Read one line at a time so an oversized paste can stop at the first limit.
    while (start<text.length) {
      const end=lineBreak.test(text) ? lineBreak.lastIndex-1 : text.length;
      const line=text.slice(start,end).trim();
      start=end+1;
      if (!line) {separated=true;continue;}
      // A Unicode code point occupies at most two UTF-16 units.
      if (links.length===maxPlaylistItems || line.length>2*maxLineLength ||
          (line.length>maxLineLength && Array.from(line).length>maxLineLength)) {
        status.textContent='每次最多添加 20,000 行，每行最多 2,048 个字符。';return;
      }
      // Blank lines separate shares without counting towards the import limit.
      if (separated && links.length) breakBefore.push(links.length);
      separated=false;
      links.push(line);
    }
    if (!links.length) {
      status.textContent='请先粘贴视频链接或 BV 号。';input.focus();return;
    }
    edit.resolving='links';
    this.updateEditorActions();
    status.textContent='正在查找本机片段…';
    try {
      const result=await this.api('/api/playlists/resolve-links',{
        method:'POST',body:JSON.stringify({links,break_before:breakBefore})
      });
      if (edit!==this.editing || !$('#playlist-dialog').open) return;
      const {added,existing,overflow}=this.addItems(result.items);
      if (added) this.renderEditing({added});
      const counts=[`已加入 ${added} 首`];
      if (existing) counts.push(`歌单已有 ${existing} 首`);
      if (result.duplicates) counts.push(`重复输入 ${result.duplicates} 行`);
      if (result.invalid) counts.push(`格式无效 ${result.invalid} 行`);
      if (result.missing) counts.push(`本机未找到 ${result.missing} 行`);
      if (result.unavailable) counts.push(`不可播放 ${result.unavailable} 行`);
      if (overflow) counts.push(`歌单已满，另有 ${overflow} 首未加入`);
      status.textContent=counts.join('，')+'。';
      if (!overflow && !result.invalid && !result.missing && !result.unavailable) input.value='';
      edit.linksChecked=true;
    } catch (error) {
      if (edit===this.editing && $('#playlist-dialog').open) status.textContent=error.message;
    } finally {
      edit.resolving=false;
      if (this.currentEditor(edit)) this.updateEditorActions();
    }
  }
  async addResults() {
    const edit=this.editing;
    if (!edit || edit.resolving || edit.saving) return;
    edit.resolving='results';this.updateEditorActions();
    $('#playlist-item-count span')?.remove();
    this.showEditorMessage(edit);
    try {
      const items=await this.results();
      if (!this.currentEditor(edit)) return;
      const {added,existing,overflow}=this.addItems(items);
      if (added) this.renderEditing({added});
      if(overflow) this.showEditorMessage(edit,`歌单最多 20,000 首，另有 ${overflow} 首未加入。`);
      else if (!added) {
        // Keep the count and any save conflict visible until the next lookup or list update.
        const status=document.createElement('span');
        status.textContent=existing ? ` · 筛选出的 ${existing} 首歌已全部在歌单中` : ' · 当前筛选没有匹配的歌曲';
        $('#playlist-item-count').append(status);
      }
    } catch(error) {if(this.currentEditor(edit))this.showEditorMessage(edit,error.message);}
    finally {
      edit.resolving=false;
      if (this.currentEditor(edit)) this.updateEditorActions();
    }
  }
  updateCopyButton() {
    const button=$('#playlist-copy-links');
    button.disabled=!this.editing.items.length;
    if(this.editing.pendingCopyIds)button.setAttribute('aria-disabled','true');
    else button.removeAttribute('aria-disabled');
  }
  async copyPlaylistLinks() {
    const edit=this.editing;
    if (!edit || edit.pendingCopyIds || !edit.items.length) return;
    const ids=edit.items.map(item=>item.id);
    const current=()=>this.currentEditor(edit) && edit.pendingCopyIds===ids;
    const button=$('#playlist-copy-links'),status=$('#playlist-copy-status'),fallback=$('#playlist-copy-text');
    edit.pendingCopyIds=ids;this.updateCopyButton();fallback.hidden=true;
    status.textContent='正在读取当前链接…';
    try {
      const result=await copyClipLinks(this.api,ids,current);
      if (!result) return;
      const {text,count,skipped,copied}=result;
      const suffix=skipped?`，跳过 ${skipped} 个不可用片段`:'';
      if (!count) status.textContent='没有可复制的链接'+suffix+'。';
      else if (copied) status.textContent=`已复制 ${count} 个链接${suffix}。`;
      else {
        status.textContent=`请手动复制以下 ${count} 个链接${suffix}。`;
        fallback.value=text;fallback.hidden=false;
        // Keep a cursor placed elsewhere during the lookup.
        if (document.activeElement===document.body || document.activeElement===button) {
          fallback.focus();fallback.select();
        }
      }
    } catch(error) {if(current())status.textContent=error.message;}
    finally {
      if (current()) {
        edit.pendingCopyIds=null;
        this.updateCopyButton();
      }
    }
  }
  renderEditing({searchOnly=false,added=0,move,removed}={}) {
    this.playlistDrag?.cancel();
    if (!searchOnly) {
      // Even edits that update only a few rows can shift the previous search positions.
      this.editing.matches=undefined;
      // A changed song list can be copied immediately, even while an older lookup finishes.
      this.editing.pendingCopyIds=null;
      this.updateCopyButton();
      $('#playlist-copy-status').textContent = '';
      $('#playlist-copy-text').hidden = true;
      $('#playlist-copy-text').value = '';
    }
    const previousQuery=this.playlistSearch.appliedQuery;
    const query=this.playlistSearch.read(searchOnly);
    if(query===null)return;
    const items=this.editing.items, list=$('#playlist-items');
    const rowMarkup=(item,index)=>{
      const title=e(item.display_song_title);
      return `<li><button type="button" class="playlist-drag-handle" data-drag-index="${index}" aria-label="拖动调整 ${title} 的顺序" title="拖动调整顺序">⠿</button><span>${index+1}</span><b title="${item.raw_title?e(item.raw_title):title}">${title}${item.playback_url?'':' · 当前不可用'}<small>${e(item.uploader_name)}</small></b><button type="button" class="icon-button" data-move="-1" data-item="${index}" aria-label="上移 ${title}" ${index===0?'disabled':''}>↑</button><button type="button" class="icon-button" data-move="1" data-item="${index}" aria-label="下移 ${title}" ${index===items.length-1?'disabled':''}>↓</button><button type="button" class="icon-button" data-remove="${index}" aria-label="移除 ${title}">${icon('x')}</button></li>`;
    };
    const count=(visible=items.length)=>query?`${visible} / ${items.length} 首 · 仅筛选显示`:`${items.length} 首 · 按此顺序播放`;
    const rangeMarkup=(first,end)=>items.slice(first,end).map((item,i)=>rowMarkup(item,first+i)).join('');
    const append=added && query===previousQuery;
    const down=append && list.lastElementChild?.querySelector('[data-move="1"]');
    // With every previous song visible, only the new rows need rendering.
    if (down && !query && list.childElementCount===items.length-added) {
      down.disabled=false;
      list.insertAdjacentHTML('beforeend',rangeMarkup(items.length-added));
      $('#playlist-item-count').textContent=count();
      return;
    }
    // With every song visible, row positions still match playlist indexes.
    if ((move || removed) && query===previousQuery && items.length && list.childElementCount===items.length+(removed?1:0)) {
      const [from,to]=move ?? [removed.index,items.length],first=Math.min(from,to),end=Math.max(from,to)+1;
      const markup=rangeMarkup(first,end);
      // Remove the focused row first so dropping focus doesn't force layout midway through.
      let row=list.children[from];
      for (let i=first+1;i<end;i++) {
        const next=from<to?row.nextElementSibling:row.previousElementSibling;
        row.remove();row=next;
      }
      row.outerHTML=markup;
      if (removed) {
        $('#playlist-item-count').textContent=count();
        if (removed.index===items.length) list.lastElementChild.querySelector('[data-move="1"]').disabled=true;
      }
      return;
    }
    const removedMatch=removed && query===previousQuery;
    if (removedMatch && list.childElementCount>1) {
      // Only later matches shift, each by one position in the full playlist.
      const suffix=[];
      let row=removed.row;
      while (row.nextElementSibling) {
        const next=row.nextElementSibling;
        const index=Number(next.firstElementChild.dataset.dragIndex)-1;
        suffix.push(rowMarkup(items[index],index));
        row.remove();row=next;
      }
      row.outerHTML=suffix.join('');
      $('#playlist-item-count').textContent=count(list.childElementCount);
      if (removed.index===items.length) {
        const lastDown=list.lastElementChild.querySelector('[data-move="1"]');
        lastDown.disabled=Number(lastDown.dataset.item)===items.length-1;
      }
      return;
    }
    // A one-step move can cross a hidden song. Only replace the neighbor if it also matched.
    if (move && query && query===previousQuery && Math.abs(move[0]-move[1])===1) {
      const [from,to]=move;
      const row=playlistControl(list,from,`[data-drag-index="${from}"]`)?.parentElement;
      if (row) {
        const neighbor=from<to?row.nextElementSibling:row.previousElementSibling;
        if (neighbor?.firstElementChild?.dataset.dragIndex===String(to)) {
          row.remove();
          neighbor.outerHTML=rangeMarkup(Math.min(from,to),Math.max(from,to)+1);
        } else row.outerHTML=rowMarkup(items[to],to);
        return;
      }
    }
    // With the same filter, only newly appended songs can add matches. An empty hint counts as zero.
    const keep=query && down;
    const previous=this.editing.matches;
    // If the only match was removed, the unchanged search has no results left.
    const start=append && query ? items.length-added : 0;
    const indexes=removedMatch ? [] : this.matchingIndexes(items,query,previousQuery,previous,start);
    const visible=(indexes?.length ?? items.length)+(keep?list.childElementCount:0);
    updateLabel($('#playlist-item-count'),count(visible));
    if (searchOnly) {
      this.editing.matches=indexes;
      if (previous ? sameMatches(previous,indexes) : showsPlaylistResults(list,indexes,items.length)) return;
    }
    if (keep) {
      down.disabled=false; // The new last song may be hidden by the search.
      if (!indexes.length) return;
    }
    const markup=songRows(items,indexes,rowMarkup) || `<li class="playlist-search-empty">${items.length?'没有匹配的歌曲':'在列表中勾选歌曲后加入歌单，或添加当前筛选结果。'}</li>`;
    if (keep) list.insertAdjacentHTML('beforeend',markup);
    else list.innerHTML=markup;
  }
  moveItem(from,to) {
    const items=this.editing?.items;
    if(!items||from===to||from<0||to<0||from>=items.length||to>=items.length)return;
    if (Math.abs(from-to)===1) {
      [items[from],items[to]]=[items[to],items[from]];
    } else {
      items.splice(to,0,items.splice(from,1)[0]);
    }
    this.renderEditing({move:[from,to]});
  }
  editItem(event) {
    const button=event.target.closest('button[data-move], button[data-remove]');
    if (!button || button.disabled) return;
    const list=$('#playlist-items'), items=this.editing.items;
    const keepFocus=document.activeElement===button, scroll=list.scrollTop;
    let targetIndex, targetSelector;
    if (button.dataset.remove!==undefined) {
      const index=Number(button.dataset.remove), row=button.closest('li');
      const neighbor=row.nextElementSibling || row.previousElementSibling;
      if (neighbor) {
        const previousIndex=Number(neighbor.querySelector('[data-remove]').dataset.remove);
        targetIndex=previousIndex > index ? previousIndex-1 : previousIndex;
        targetSelector=`[data-remove="${targetIndex}"]`;
      }
      items.splice(index,1);
      this.renderEditing({removed:{index,row}});
    } else {
      const from=Number(button.dataset.item), to=from+Number(button.dataset.move);
      this.moveItem(from,to);
      const direction=(to===0 || to===items.length-1) ? -Number(button.dataset.move) : Number(button.dataset.move);
      targetIndex=to;
      targetSelector=`[data-item="${to}"][data-move="${direction}"]`;
    }
    list.scrollTop=scroll;
    if (keepFocus) {
      const next=targetSelector && playlistControl(list,targetIndex,targetSelector);
      (next || $('#playlist-search')).focus({preventScroll:event.detail!==0});
    }
  }
  showEditorMessage(edit,message) {
    // Recovery instructions remain valid across failed lookups, reloads and copy attempts.
    const alert=$('#playlist-error'), text=[edit.conflict,message].filter(Boolean).join(' ');
    if (alert.textContent!==text) alert.textContent=text;
  }
  showEditorError(edit,error) {
    if (!this.currentEditor(edit)) return;
    if (error.status===409 && error.category==='playlist_conflict') {
      edit.conflict='原歌单已被其他页面修改或删除。本页修改已保留，可另存为新歌单或载入已保存版本。';
      this.showEditorMessage(edit);
      $('#playlist-error').focus();
    } else this.showEditorMessage(edit,error.message);
  }
  revisionHeaders(edit) {
    if (!edit.revision) throw Error('无法确认歌单版本，请重新打开歌单。');
    return {'X-Farida-Playlist-Revision':edit.revision};
  }
  beginEditorAction(edit,selector) {
    const button=$(selector), hadFocus=document.activeElement===button;
    if (edit.conflict) this.showEditorMessage(edit);
    edit.saving=true;this.updateEditorActions();
    return ()=>{
      edit.saving=false;
      if (!this.currentEditor(edit)) return;
      this.updateEditorActions();
      // Disabling a focused button drops focus to the body. Respect any newer focus.
      if (!hadFocus || document.activeElement!==document.body) return;
      const target=button.hidden ? $(edit.conflict?'#playlist-error':'#playlist-save-button') : button;
      target.focus({preventScroll:true});
    };
  }
  async reloadPlaylist() {
    const edit=this.editing;
    if (!edit?.conflict || edit.saving || edit.resolving) return;
    const finish=this.beginEditorAction(edit,'#playlist-reload');
    try {
      const result=await this.api('/api/playlists/'+edit.id);
      if (this.currentEditor(edit) && confirm('放弃本页歌单修改，载入已保存版本？')) {
        this.setDraft(result);$('#playlist-name').focus();
      }
    } catch(error) {
      if (!this.currentEditor(edit)) return;
      if (error.status===404) {
        edit.deleted=true;this.refreshListsOnClose={};
        edit.conflict='原歌单已被删除。本页修改已保留，可另存为新歌单。';
        this.showEditorMessage(edit);
      } else this.showEditorError(edit,error);
    } finally {finish();}
  }
  async save(asCopy=false) {
    const edit=this.editing,inputName=$('#playlist-name').value.trim();
    if (!edit || edit.saving || edit.resolving || asCopy!==!!edit.conflict) return;
    if (!edit.linksChecked && $('#playlist-import-text').value.trim()) {
      $('#playlist-import').open=true;
      $('#playlist-import-status').textContent='请先点击「加入歌单」查找这些链接，或清空后保存。';
      $('#playlist-import-add').focus();
      return;
    }
    const updating=edit.id!=null && !asCopy, name=playlistNameForSave(edit,inputName);
    const data={};
    if (name!==null) {
      const message=playlistNameError(name);
      if (message) {
        $('#playlist-name-error').textContent=message;
        $('#playlist-name').focus();return;
      }
      data.name=name;
    }
    if (!updating || !samePlaylistOrder(edit.items,edit.savedIds)) data.clip_ids=edit.items.map(item=>item.id);
    const finish=this.beginEditorAction(edit,asCopy?'#playlist-save-copy':'#playlist-save-button');
    try {
      const result=await this.api('/api/playlists'+(updating?'/'+edit.id:'')+'?summary=true',{
        method:updating?'PATCH':'POST',headers:updating?this.revisionHeaders(edit):{},body:JSON.stringify(data)});
      this.notifyPlaylistChange();
      if (!this.currentEditor(edit)) {await this.refreshAfterPlaylistChange(edit);return;}
      edit.id=result.id_text ?? result.id;edit.revision=result.revision;
      if (data.clip_ids) edit.savedIds=data.clip_ids;
      edit.conflict='';edit.deleted=false;
      edit.savedName=data.name ?? edit.savedName;edit.savedInputName=inputName;
      $('#playlist-error').textContent='';$('#playlist-dialog-title').textContent='编辑歌单';
      try {
        await this.loadPlaylists(edit.id,edit);
      } catch {
        if (!this.currentEditor(edit)) {
          await this.refreshAfterPlaylistChange(edit);
          return;
        }
        this.refreshListsOnClose={selectId:edit.id};
        if (this.hasPlaylistChanges()) {
          $('#playlist-error').textContent='歌单已保存，之后的修改尚未保存。歌单列表暂时无法刷新，关闭编辑器后会重试。';
          return;
        }
      }
      if (!this.currentEditor(edit)) return;
      const hasPendingChanges=this.hasPlaylistChanges();
      if (!hasPendingChanges) $('#playlist-dialog').close();
      toast(hasPendingChanges?'已保存。之后的修改请再次保存。':asCopy?'已另存为新歌单。':'歌单已保存在此电脑。');
    } catch(error) {this.showEditorError(edit,error);}
    finally {finish();}
  }
  async remove() {
    const edit=this.editing;
    if (edit?.id==null || edit.conflict || edit.saving || edit.resolving || !confirm('删除这个歌单并放弃本页修改？已采集的片段和收藏会保留。')) return;
    const name=$('#playlist-name').value, ids=edit.items.map(item=>item.id);
    const finish=this.beginEditorAction(edit,'#playlist-delete');
    try {
      await this.api('/api/playlists/'+edit.id,{method:'DELETE',headers:this.revisionHeaders(edit)});
      this.notifyPlaylistChange();
      // A list read started before the deletion can still contain this option.
      ++this.playlistListRequest;
      playlistOption(edit.id)?.remove();
      if (this.currentEditor(edit)) {
        if (name!==$('#playlist-name').value || !samePlaylistOrder(edit.items,ids)) {
          edit.deleted=true;
          edit.conflict='原歌单已删除。删除期间的修改已保留，可另存为新歌单。';
          this.showEditorMessage(edit);
        } else $('#playlist-dialog').close();
      }
      // Let the dialog return focus to its opener before disabling it.
      this.updatePlaylistButtons();
      toast('歌单已删除，片段仍然保留。');
      try {await this.refreshAfterPlaylistChange(edit);}
      catch {if (this.currentEditor(edit)) this.refreshListsOnClose={};}
    } catch(error) {this.showEditorError(edit,error);}
    finally {finish();}
  }
}
