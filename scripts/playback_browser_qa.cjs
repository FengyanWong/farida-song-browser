// Real browser playback with a generated test video; no Bilibili account or traffic.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {spawn,spawnSync}=require('node:child_process');
const {chromium}=require(process.argv[2]||process.env.FARIDA_PLAYWRIGHT_PATH||'playwright');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await check())return;await delay(100);}throw Error('Browser playback check timed out');}

(async()=>{
  const root=path.resolve('.local/playback-qa');fs.mkdirSync(root,{recursive:true});
  const output=fs.mkdtempSync(path.join(root,'run-'));
  const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  const base=`http://127.0.0.1:${port}`;
  const exe=process.argv[3];
  const command=path.resolve(exe||'.venv/Scripts/python.exe');
  const args=[...(exe?[]:['-X','utf8',path.resolve('run.py')]),'--no-browser','--no-startup-scan','--port',String(port),'--data-dir',path.join(output,'数据')];
  const processHandle=spawn(command,args,{cwd:path.resolve('.'),stdio:'ignore'});
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({locale:'zh-CN',viewport:{width:1440,height:1000}});
  const page=await context.newPage(),checks=[],errors=[],requests=[];
  let mode='normal',release=null;
  const pass=message=>{checks.push(message);console.log('Passed: '+message);};
  async function startClick(selector){const before=requests.length;await page.locator(selector).first().click();await page.locator('#music-player').waitFor({state:'visible'});await until(()=>requests.length>before);}
  page.on('pageerror',error=>errors.push(error.message));
  try{
    // Create actual encoded media locally so queue advancement uses real ended events.
    await page.goto('about:blank');
    const encoded=await page.evaluate(async()=>{
      const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;
      const drawing=canvas.getContext('2d'),stream=canvas.captureStream(15),chunks=[];
      const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});
      recorder.ondataavailable=event=>chunks.push(event.data);
      const ended=new Promise(resolve=>recorder.onstop=resolve);
      recorder.start();let frame=0;
      const timer=setInterval(()=>{drawing.fillStyle='#17283d';drawing.fillRect(0,0,320,180);drawing.fillStyle='#a9cdf7';drawing.fillRect(frame++%260,70,50,40);},60);
      await new Promise(resolve=>setTimeout(resolve,1800));clearInterval(timer);recorder.stop();await ended;
      stream.getTracks().forEach(track=>track.stop());
      return new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(new Blob(chunks,{type:'video/webm'}));});
    });
    const media=Buffer.from(encoded,'base64');assert.ok(media.length>1000);
    await until(async()=>{assert.equal(processHandle.exitCode,null);try{return(await fetch(base+'/api/health')).ok;}catch{return false;}});
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==base)return route.abort();
      if(url.pathname.startsWith('/api/auth'))return route.fulfill({json:{state:'connected',stored:true,account:{uid:'123',name:'播放器测试'},message:''}});
      if(url.pathname.match(/^\/api\/clips\/[^/]+\/play$/)){
        const id=decodeURIComponent(url.pathname.split('/')[3]);requests.push(id);
        const key='test_'+requests.length;
        if(mode==='held'){mode='normal';await new Promise(resolve=>release=resolve);}
        if(mode==='restricted')return route.fulfill({status:429,json:{detail:'哔哩哔哩暂时限制了播放请求，已暂停队列，请稍后重试。'}});
        return route.fulfill({json:{quality:64,segments:[{url:'/api/playback/media/'+key},...(mode==='segments'?[{url:'/api/playback/media/'+key+'_part2'}]:[])]}});
      }
      if(url.pathname.startsWith('/api/playback/media/'))return route.fulfill({body:media,contentType:'video/webm',headers:{'Accept-Ranges':'bytes'}});
      return route.continue();
    });
    await page.goto(base);await page.locator('#clip-rows tr').first().waitFor();
    const all=(await(await fetch(base+'/api/play-queue')).json()).items.filter(item=>item.playback_url);
    assert.ok(all.length>40);
    const token=(await(await fetch(base+'/api/session')).json()).token;
    const playlistName='曲'.repeat(79)+'🎵';
    const groupTitle=playlistName+'曲'.repeat(119)+'🎵';
    for (const clip of all.slice(0,2)) {
      const response=await fetch(base+'/api/clips/'+encodeURIComponent(clip.id)+'/annotation',{
        method:'PATCH',headers:{'Content-Type':'application/json','X-Farida-Token':token},
        body:JSON.stringify({display_song_title:groupTitle,song_group:''}),
      });
      assert.equal(response.status,200);
    }
    await page.locator('#group-songs').check();
    const groupSave=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/player-state' && r.request().method()==='PUT');
    await page.getByRole('button',{name:`播放 ${groupTitle} 的所有版本`,exact:true}).click();
    assert.equal((await groupSave).status(),200);
    assert.equal(await page.locator('#player-queue-name').textContent(),groupTitle+' · 不同版本');
    await startClick('#player-next');
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    await page.locator('#song-video').evaluate(video=>{video.currentTime=.5;video.pause();});
    const groupClip=requests.at(-1);
    await until(async()=>{
      const state=await(await fetch(base+'/api/player-state')).json();
      return state.name===groupTitle && state.current_id===groupClip && state.position>=.4;
    });
    const groupOrder=(await(await fetch(base+'/api/player-state')).json()).clip_ids;
    await page.locator('#player-save').click();
    const creating=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/playlists' && r.request().method()==='POST');
    await page.locator('#playlist-save-button').click();
    const created=await creating;assert.equal(created.status(),201);
    const {id}=await created.json();
    const savedGroup=await(await fetch(base+'/api/playlists/'+id)).json();
    assert.equal(savedGroup.name,playlistName);
    assert.deepEqual(savedGroup.items.map(item=>item.id),groupOrder);
    await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    pass('A long queue title suggests a playlist name that saves immediately, preserving the boundary emoji and song order');
    await page.reload();
    await page.locator('#song-video').evaluate(video=>video.addEventListener('seeked',()=>{
      video.dataset.restoredPosition=String(video.currentTime);
    },{once:true}));
    await startClick('#player-remembered');
    assert.equal(requests.at(-1),groupClip);
    await page.waitForFunction(()=>Number(document.querySelector('#song-video').dataset.restoredPosition)>=.4);
    await page.locator('#player-close').click();await page.locator('#group-songs').uncheck();
    pass('Long group titles retain their live label and resume the saved song and position with a whole emoji at the name limit');
    await startClick('#play-all');
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'play-all');
    assert.equal(await page.locator('#player-queue li').count(),all.length);
    assert.equal(await page.locator('#player-position').textContent(),`1 / ${all.length}`);
    await page.locator('#player-toggle').click();const pausedCount=requests.length;
    await delay(2200);assert.equal(requests.length,pausedCount);
    await page.locator('#player-compact').click();
    await page.locator('[data-view=sources]').click();
    assert.equal(await page.locator('#music-player').isVisible(),true);
    await page.locator('#player-toggle').click();
    await until(()=>requests.length===pausedCount+1);
    assert.equal(requests.at(-1),all[1].id);
    await page.locator('#player-toggle').click();
    pass('Play all spans every catalog page; pause and source-tab navigation preserve the queue; real ended advances one song');
    await page.locator('#player-compact').click();
    await page.screenshot({path:path.join(output,'player-desktop.png'),fullPage:true});
    await page.locator('#player-close').click();
    assert.equal(await page.locator('#song-video').getAttribute('src'),null);

    await page.locator('[data-view=catalog]').click();await page.locator('#next-page').click();
    await page.waitForFunction(()=>document.querySelector('#page-number').textContent.startsWith('2 /'));
    await startClick('[data-play]');
    assert.equal(await page.locator('#player-position').textContent(),`41 / ${all.length}`);
    assert.ok(await page.locator('[data-play]').first().evaluate(el=>el===document.activeElement));
    await page.locator('#player-close').click();
    pass('Clicking a song on page two starts at its correct position in the complete queue');

    const queueLookup=url=>url.pathname==='/api/play-queue';
    const mixed=[all[2],{...all[3],playback_url:null},all[40],{...all[4],playback_url:null},all[5]];
    await page.route(queueLookup,route=>route.fulfill({json:{items:mixed}}),{times:1});
    await startClick('[data-play]');
    assert.equal(requests.at(-1),all[40].id);
    assert.equal(await page.locator('#player-position').textContent(),'2 / 3');
    assert.deepEqual(await page.locator('#player-queue button b').allTextContents(),
      [all[2],all[40],all[5]].map(item=>item.display_song_title));
    await page.locator('#player-close').click();
    pass('Skipping unavailable songs before and after a chosen title keeps its position and queue order');

    const selected=await page.locator('[data-select]').evaluateAll(elements=>elements.slice(0,2).map(el=>el.dataset.select));
    for(const id of selected)await page.locator(`[data-select="${id}"]`).check();
    await page.locator('#playlist-add-selected').click();await page.locator('#playlist-name').fill('我的晚安歌单');
    await page.locator('#playlist-items [data-move="1"]').first().click();
    await page.locator('#playlist-save-button').click();await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    const savedId=await page.locator('#playlist-select').inputValue();
    let saved=await(await fetch(base+'/api/playlists/'+savedId)).json();
    assert.deepEqual(saved.items.map(item=>item.id),[selected[1],selected[0]]);
    await page.reload();await page.locator('#playlist-select option',{}).filter({hasText:'我的晚安歌单'}).waitFor({state:'attached'});
    await page.locator('#playlist-select').selectOption(savedId);
    const failLookup=(route,detail)=>route.fulfill({status:503,json:{detail}});
    await page.route(queueLookup,route=>failLookup(route,'当前队列读取失败'),{times:1});
    await page.locator('#play-all').press('Enter');
    await until(async()=>await page.locator('#toast').textContent()==='当前队列读取失败');
    assert.equal(await page.locator('#play-all').isEnabled(),true);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'play-all','Enter should retry a failed Play All lookup');
    await page.route(queueLookup,async route=>{
      await page.locator('#search').focus();
      await failLookup(route,'队列重试失败');
    },{times:1});
    await page.keyboard.press('Enter');
    await until(async()=>await page.locator('#toast').textContent()==='队列重试失败');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'search');
    pass('Enter retries a failed Play All lookup and respects focus moved to Search');

    async function checkSingleLookup(control,url){
      const reads=[];
      await page.route(url,route=>{reads.push(route);});
      await control.dblclick();
      await until(()=>reads.length);
      await failLookup(reads[0],'播放列表读取失败');
      await until(async()=>reads.length>1 || await page.locator('#toast').textContent()==='播放列表读取失败');
      assert.equal(reads.length,1);
      assert.ok(await control.evaluate(el=>el===document.activeElement));
      await page.keyboard.press('Enter');
      await until(()=>reads.length===2);
      await failLookup(reads[1],'播放列表重试失败');
      await until(async()=>await page.locator('#toast').textContent()==='播放列表重试失败');
      await page.unroute(url);
    }
    await checkSingleLookup(page.locator('[data-play]').first(),queueLookup);
    pass('Double-clicking a song title reads the queue once and Enter retries after a failed read');
    await checkSingleLookup(page.locator('#playlist-play'),base+'/api/playlists/'+savedId);
    pass('Double-clicking Play reads the saved playlist once and Enter retries after a failed read');
    await checkSingleLookup(page.locator('#playlist-edit'),base+'/api/playlists/'+savedId);
    pass('Double-clicking Edit reads the saved playlist once and Enter retries after a failed read');

    let releaseLookup;
    const gate=new Promise(resolve=>{releaseLookup=resolve;});
    await page.route(queueLookup,async route=>{await gate;await failLookup(route,'旧队列读取失败');},{times:1});
    await Promise.all([page.waitForRequest(r=>queueLookup(new URL(r.url()))),page.locator('#play-all').click()]);
    await startClick('#playlist-play');
    const staleReply=page.waitForResponse(r=>queueLookup(new URL(r.url())));
    releaseLookup();await (await staleReply).finished();
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    assert.notEqual(await page.locator('#toast').textContent(),'旧队列读取失败');
    pass('Play All reports current lookup failures and ignores a late error after a saved playlist starts');
    assert.equal(await page.locator('#player-position').textContent(),'1 / 2');

    async function playAllDuring(action){
      let releaseResults;
      const hold=new Promise(resolve=>{releaseResults=resolve;});
      await page.route(queueLookup,async route=>{await hold;await route.fulfill({json:{items:all.slice(0,3)}});},{times:1});
      await Promise.all([page.waitForRequest(r=>queueLookup(new URL(r.url()))),page.locator('#play-all').click()]);
      const delivered=page.waitForResponse(r=>queueLookup(new URL(r.url())));
      try {await action();} finally {releaseResults();await (await delivered).finished();}
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    }
    const video=page.locator('#song-video');
    await video.evaluate(v=>{v.loop=true;});
    await page.waitForFunction(()=>document.querySelector('#player-toggle').textContent==='暂停');
    const beforeRestart=requests.length;
    // The pause event is delivered after the newer playlist request starts.
    await page.evaluate(()=>{
      document.querySelector('#song-video').pause();
      document.querySelector('#playlist-play').click();
    });
    await until(()=>requests.length>beforeRestart);
    assert.equal(requests.at(-1),saved.items[0].id);
    await page.waitForFunction(()=>document.querySelector('#player-toggle').textContent==='暂停');
    const beforePause=requests.length;
    await playAllDuring(()=>page.locator('#player-toggle').click());
    assert.equal(await page.locator('#player-position').textContent(),'1 / 2');
    assert.equal(await video.evaluate(v=>v.paused),true);
    assert.equal(requests.length,beforePause);
    assert.equal(await page.locator('#play-all').isEnabled(),true);
    pass('Pause cancels an older Play All lookup and keeps a newer playlist request');
    await playAllDuring(async()=>{
      await page.locator('#player-toggle').press('Enter');
      await page.waitForFunction(()=>!document.querySelector('#song-video').paused);
    });
    assert.equal(await page.locator('#player-position').textContent(),'1 / 2','An older Play All must not replace the resumed song');
    await video.evaluate(v=>v.pause());
    await page.waitForFunction(()=>document.querySelector('#player-status').textContent==='已暂停');
    await playAllDuring(()=>video.evaluate(v=>v.play()));
    assert.equal(await page.locator('#player-position').textContent(),'1 / 2','Native Play should keep the resumed queue');
    assert.equal(requests.length,beforePause);
    assert.equal(await page.locator('#play-all').isEnabled(),true);
    pass('Resuming a paused song overrides an earlier Play All lookup without restarting the song');
    for(const [control,index] of [['[data-queue-index="1"]',1],['#player-prev',0],['#player-next',1]]){
      const before=requests.length;
      await playAllDuring(async()=>{
        await page.locator(control).press('Enter');
        await until(()=>requests.length>before);
      });
      assert.deepEqual(requests.slice(before),[saved.items[index].id]);
      assert.equal(await page.locator('#player-position').textContent(),(index+1)+' / 2');
      const target=control.startsWith('#player-')?'#player-toggle':control;
      assert.ok(await page.locator(target).evaluate(el=>document.activeElement===el),control+' lost keyboard focus');
    }
    pass('Keyboard playback keeps focus on a chosen song and moves to Play/Pause when Previous or Next reaches the end');
    await page.locator('#player-shuffle').click();
    await page.locator('#player-repeat').click();
    const controlChanges=await page.evaluateHandle(()=>{
      let writes=0;
      const observer=new MutationObserver(records=>writes+=records.length);
      for(const id of ['player-shuffle','player-repeat','player-skip-unavailable','player-retry','player-resume'])
        observer.observe(document.getElementById(id),{attributes:true,childList:true,subtree:true});
      return ()=>{observer.disconnect();return writes;};
    });
    for(const index of [0,1,0,1]){
      await startClick('#player-next');
      assert.equal(requests.at(-1),saved.items[index].id);
    }
    assert.equal(await controlChanges.evaluate(stop=>stop()),0);
    await controlChanges.dispose();
    pass('Changing songs leaves playback modes and hidden Retry and Play prompts untouched');
    await page.locator('#player-repeat').click();await page.locator('#player-repeat').click();
    await page.locator('#player-shuffle').click();
    pass('A two-song queue never repeats the current song when starting a new shuffle cycle');
    await startClick('#player-prev');
    await playAllDuring(async()=>{
      await video.evaluate(v=>{v.loop=false;});
      await until(()=>requests.at(-1)===saved.items[1].id);
      await page.locator('#search').focus();
    });
    await until(()=>requests.at(-1)===all[0].id);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'search');
    assert.equal(await page.locator('#player-position').textContent(),'1 / 3');
    pass('Manual queue picks, Previous and Next override an older Play All request; a natural track ending lets the requested queue start');
    await page.locator('#player-close').click();
    await page.locator('#playlist-edit').click();await page.locator('#playlist-items [data-remove]').last().click();
    await page.locator('#playlist-name').fill('晚安 · 一首');await page.locator('#playlist-save-button').click();
    await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    saved=await(await fetch(base+'/api/playlists/'+savedId)).json();
    assert.equal(saved.items.length,1);assert.equal(saved.name,'晚安 · 一首');
    pass('Selected songs form a named playlist; order, rename and removal save to SQLite and survive reload');

    await page.locator('#playlist-select').selectOption(savedId);
    mode='segments';
    await startClick('#playlist-play');
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    const finalSongRequests=requests.length;
    await page.locator('#player-toggle').click();
    await page.waitForFunction(()=>document.querySelector('#player-status').textContent==='已暂停');
    assert.equal(await page.locator('#player-next').isDisabled(),true);
    const groupUrl=base+'/api/playlists/'+id;
    let releaseGroup;
    const heldGroup=new Promise(resolve=>{releaseGroup=resolve;});
    await page.route(groupUrl,async route=>{await heldGroup;await route.fulfill({json:savedGroup});},{times:1});
    await page.locator('#playlist-select').selectOption(String(id));
    await Promise.all([page.waitForRequest(groupUrl),page.locator('#playlist-play').click()]);
    await page.locator('#playlist-edit').click();
    page.once('dialog',dialog=>dialog.accept());await page.locator('#playlist-delete').click();
    await page.locator(`#playlist-select option[value="${id}"]`).waitFor({state:'detached'});
    const lateGroup=page.waitForResponse(groupUrl);
    releaseGroup();await (await lateGroup).finished();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await page.locator('#player-queue-name').textContent(),saved.name);
    assert.equal(requests.length,finalSongRequests);
    assert.equal(await video.evaluate(v=>v.paused),true);
    pass('A delayed Play response for a deleted playlist leaves the paused queue untouched');
    await page.locator('#playlist-select').selectOption(savedId);
    await page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));
    await page.locator('#mini-player').waitFor();
    assert.equal(await page.locator('#mini-player-next').isDisabled(),true);
    assert.equal(await page.locator('#player-status').textContent(),'已暂停');
    await page.locator('#player-toggle').click();
    await page.waitForFunction(()=>document.querySelector('#player-status').textContent==='正在播放');
    assert.equal(await page.locator('#player-next').isDisabled(),true);
    assert.equal(await page.locator('#player-status').textContent(),'正在播放');
    await page.waitForFunction(()=>document.querySelector('#song-video').ended && document.querySelector('#player-status').textContent==='歌单已播放完');
    assert.equal(requests.length,finalSongRequests);
    pass('Next is disabled in the main and mini players on the final song with repeat off');

    assert.ok((await page.locator('#song-video').getAttribute('src')).endsWith('_part2'));
    const replayHistory=page.waitForRequest(request=>new URL(request.url()).pathname==='/api/listening-history'
      && request.method()==='POST' && request.postDataJSON().clip_id===saved.items[0].id);
    await startClick('#player-toggle');
    await page.waitForFunction(key=>{
      const video=document.querySelector('#song-video');
      return video.currentSrc.endsWith('/'+key) && video.currentTime>0;
    },'test_'+(finalSongRequests+1));
    await replayHistory;
    await page.waitForFunction(()=>document.querySelector('#song-video').currentSrc.endsWith('_part2'));
    pass('Replaying a finished song starts at the first segment and records a new listen');

    await page.locator('#song-video').evaluate(video=>{video.loop=true;});
    await page.locator('#player-shuffle').click();
    assert.equal(await page.locator('#player-next').isDisabled(),true);
    await page.locator('#player-repeat').click();
    await startClick('#player-next');
    assert.equal(requests.at(-1),saved.items[0].id);
    await page.locator('#player-repeat').click();
    assert.equal(await page.locator('#player-next').isDisabled(),true);
    await page.locator('#player-repeat').click();await page.locator('#player-shuffle').click();
    await page.locator('#song-video').evaluate(video=>{video.loop=false;});
    pass('List repeat enables Next for a one-song shuffled queue and single-song repeat leaves manual Next disabled');

    const beforeDeletion=requests.length;
    const deleted=await fetch(base+'/api/playlists/'+savedId,{method:'DELETE',headers:{'X-Farida-Token':token}});
    assert.ok(deleted.ok);
    await page.locator('#playlist-play').press('Enter');
    await page.locator(`#playlist-select option[value="${savedId}"]`).waitFor({state:'detached',timeout:5000});
    assert.equal(await page.locator('#playlist-select').evaluate(el=>el.selectedIndex),0,'A removed playlist falls back to the chooser prompt');
    assert.ok(await page.locator('#playlist-select').evaluate(el=>document.activeElement===el),'A missing playlist returns keyboard focus to the chooser');
    assert.equal(await page.locator('#playlist-play').isDisabled(),true);
    assert.equal(await page.locator('#playlist-edit').isDisabled(),true);
    assert.equal(await page.locator('#player-queue-name').textContent(),saved.name);
    assert.equal(requests.length,beforeDeletion);
    await page.locator('#player-close').click();mode='normal';
    pass('Playing a playlist deleted in another session refreshes the chooser and preserves the current queue');

    const filtered=(await(await fetch(base+'/api/play-queue?q='+encodeURIComponent('月亮'))).json()).items.filter(item=>item.playback_url);
    assert.ok(filtered.length>1);
    await page.locator('#search').fill('月亮');
    await page.waitForFunction(ids=>JSON.stringify([...document.querySelectorAll('[data-play]')].map(el=>el.dataset.play))===JSON.stringify(ids),filtered.slice(0,40).map(item=>item.id));
    await startClick('#play-all');assert.equal(await page.locator('#player-queue li').count(),filtered.length);
    await page.locator('#player-save').click();await page.locator('#playlist-name').fill('月亮 · 搜索歌单');
    await page.locator('#playlist-save-button').click();await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    pass('Play all respects search filters and the entire current queue can be saved as a playlist');
    await page.locator('#player-close').click();

    mode='segments';await startClick('#play-all');const initial=requests.length;
    await page.waitForFunction(()=>document.querySelector('#song-video').currentSrc.endsWith('_part2'));
    assert.equal(requests.length,initial);
    await until(()=>requests.length>initial);assert.equal(requests.length,initial+1);
    await page.locator('#player-close').click();mode='normal';
    pass('A song with multiple media segments advances only after its final segment ends');

    mode='restricted';await startClick('#play-all');
    await page.locator('#player-retry').waitFor({state:'visible'});const failedCount=requests.length;
    await delay(1200);assert.equal(requests.length,failedCount);
    assert.ok((await page.locator('#player-status').textContent()).includes('限制'));
    pass('Playback restrictions pause the queue without repeated requests or rapid skipping');

    mode='held';await page.locator('[data-queue-index="1"]').dblclick();await until(()=>!!release);
    release();release=null;
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    assert.deepEqual(requests.slice(failedCount),[filtered[1].id]);
    await page.locator('#player-close').click();
    pass('Double-clicking a queue song while its video loads makes one playback request');

    mode='held';await startClick('#play-all');await until(()=>!!release);
    await page.locator('#player-next').click();await until(()=>requests.at(-1)===filtered[1].id);
    release();release=null;
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    assert.equal(await page.locator('#player-title').textContent(),filtered[1].display_song_title);
    await page.locator('#player-toggle').click();
    pass('An old playback lookup cannot replace the song after Next is pressed');

    await until(async()=>(await(await fetch(base+'/api/player-state')).json()).current_id===filtered[1].id);
    mode='held';await startClick('#player-prev');await until(()=>!!release);
    assert.equal(requests.at(-1),filtered[0].id);
    await page.locator('#player-close').click();
    release();release=null;
    assert.equal(await page.locator('#player-remembered').textContent(),'继续播放：'+filtered[0].display_song_title);
    await page.reload();await page.locator('#player-remembered').waitFor();
    await startClick('#player-remembered');
    assert.equal(requests.at(-1),filtered[0].id,'Reload should resume the song selected before closing during a slow lookup');
    pass('Closing while a song is loading remembers the selected song across reload');
    await page.locator('#player-close').click();
    await page.locator('#search').fill('');
    await delay(500);await startClick('#play-all');
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    await page.evaluate(()=>document.querySelector('#song-video').pause());
    await page.locator('#player-repeat').click();await page.locator('#player-repeat').click();
    const repeated=requests.at(-1),repeatCount=requests.length;
    const trackChanges=await page.evaluateHandle(()=>{
      let writes=0;
      const observer=new MutationObserver(records=>writes+=records.length);
      for(const id of ['player-title','player-position','player-original'])
        observer.observe(document.getElementById(id),{attributes:true,childList:true});
      observer.observe(document.getElementById('player-queue'),{subtree:true,attributeFilter:['aria-current']});
      return ()=>{observer.disconnect();return writes;};
    });
    await page.locator('#player-toggle').click();await until(()=>requests.length>repeatCount);
    assert.equal(requests.at(-1),repeated);
    assert.equal(await trackChanges.evaluate(stop=>stop()),0);
    await trackChanges.dispose();
    assert.equal(await page.locator('#player-queue [aria-current="true"]').getAttribute('data-queue-index'),'0');
    pass('Repeating a song leaves its title, position, original link and current queue marker untouched');
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    await page.evaluate(()=>document.querySelector('#song-video').pause());
    await page.locator('#player-repeat').click();await page.locator('#player-repeat').click();
    const wrapStart=requests.length;
    await page.locator('#player-queue button').last().click();
    await until(()=>requests.length>=wrapStart+2);
    assert.equal(requests.at(-1),all[0].id);
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    await page.evaluate(()=>document.querySelector('#song-video').pause());
    await page.locator('#player-repeat').click();await page.locator('#player-repeat').click();
    pass('List repeat wraps from the last song to the first after a real ended event');
    await page.locator('#player-shuffle').click();
    const beforePick=requests.at(-1);
    await startClick('[data-queue-index="1"]');
    assert.equal(requests.at(-1),all[1].id);
    await startClick('[data-queue-index="1"]');
    assert.equal(await page.locator('#player-prev').isEnabled(),true);
    await startClick('#player-prev');
    assert.equal(requests.at(-1),beforePick);
    assert.equal(await page.locator('#player-prev').isDisabled(),true);
    pass('In shuffle mode Previous returns from a manual queue pick, even after replaying that pick');
    const shuffled=[requests.at(-1)];
    for(let i=0;i<3;i++){
      await startClick('#player-next');
      await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
      await page.evaluate(()=>document.querySelector('#song-video').pause());
      shuffled.push(requests.at(-1));
    }
    assert.equal(new Set(shuffled).size,4);
    await startClick('#player-prev');assert.equal(requests.at(-1),shuffled[2]);
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    await page.evaluate(()=>{const v=document.querySelector('#song-video');v.currentTime=.5;v.pause();});
    const lastId=requests.at(-1);
    await until(async()=>{const saved=await(await fetch(base+'/api/player-state')).json();return saved.current_id===lastId&&saved.position>=.4;});
    const memoryRequests=requests.length;
    await page.reload();await page.locator('#player-remembered').waitFor({state:'visible'});
    assert.equal(requests.length,memoryRequests);
    await startClick('#player-remembered');assert.equal(requests.at(-1),lastId);
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>=.4);
    await page.evaluate(()=>document.querySelector('#song-video').pause());
    assert.equal(await page.locator('#player-shuffle').getAttribute('aria-pressed'),'true');
    pass('Single-song repeat uses real ended events; shuffle visits different songs; Previous follows history; reload remembers song, position and modes without autoplay');

    mode='held';await startClick('#player-next');await until(()=>!!release);
    const pendingId=requests.at(-1);assert.notEqual(pendingId,lastId);
    await page.locator('#account-toggle').click();
    const downloaded=page.waitForEvent('download');await page.locator('#backup-download').click();
    const download=await downloaded;const backupPath=path.join(output,'backup.json');await download.saveAs(backupPath);
    const backup=JSON.parse(fs.readFileSync(backupPath,'utf8'));assert.equal(backup.format,'farida-backup');
    assert.ok(backup.tables.playlists.length>0);assert.ok(!('credentials' in backup.tables));
    const savedPlayer=JSON.parse(backup.tables.playback_state[0].value);
    assert.equal(savedPlayer.current_id,pendingId);assert.equal(savedPlayer.position,0);
    release();release=null;
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    await page.evaluate(()=>document.querySelector('#song-video').pause());
    mode='held';await startClick('#player-prev');await until(()=>!!release);
    assert.equal(requests.at(-1),lastId);
    await fetch(base+'/api/clips/'+encodeURIComponent(lastId)+'/bookmark',{method:'PATCH',headers:{'Content-Type':'application/json','X-Farida-Token':token},body:JSON.stringify({bookmarked:true})});
    page.on('dialog',async dialog=>dialog.accept());
    await page.locator('#backup-file').setInputFiles(backupPath);
    await page.waitForEvent('load');await page.locator('#clip-rows tr').first().waitFor();
    release();release=null;
    const recovery=await(await fetch(base+'/api/backup/recovery')).json();
    assert.equal(JSON.parse(recovery.tables.playback_state[0].value).current_id,lastId);
    const restored=await(await fetch(base+'/api/backup')).json();
    assert.deepEqual(restored.tables.user_state,backup.tables.user_state);
    assert.deepEqual(restored.tables.playlists,backup.tables.playlists);
    pass('Chinese backup download and confirmed restore preserve playlists and restore favorites from an actual file');
    await startClick('#player-remembered');assert.equal(requests.at(-1),pendingId);
    pass('Manual and pre-restore backups remember the song selected while its playback lookup is pending');
    await page.waitForFunction(()=>document.querySelector('#song-video').currentTime>0);
    await page.evaluate(()=>document.querySelector('#song-video').pause());

    await page.setViewportSize({width:390,height:844});
    await page.screenshot({path:path.join(output,'player-mobile.png'),fullPage:true});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(await page.locator('.nav-item').count(),2);
    assert.deepEqual(errors,[]);pass('Compact Chinese UI fits mobile width and retains two tabs without JavaScript errors');
    await page.locator('#player-close').click();await page.close();
    await until(()=>processHandle.exitCode!==null);assert.equal(processHandle.exitCode,0);
    pass('Closing the final page still shuts down the backend after playback');
    const result={checks,errors,output};fs.writeFileSync(path.join(root,'results.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
  }finally{
    if(release)release();await browser.close();
    if(processHandle.exitCode===null)spawnSync('taskkill',['/PID',String(processHandle.pid),'/T','/F'],{stdio:'ignore'});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
