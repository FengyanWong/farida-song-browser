// Grouped catalog, listening history, and manual backup browser regression checks.
// Generates synthetic metadata in a disposable database; no real profile or upstream traffic.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');
const {chromium}=require(process.argv[2]||process.env.FARIDA_PLAYWRIGHT_PATH||'playwright');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await check())return;await delay(100);}throw Error('Catalog groups/history check timed out');}
const windows=process.platform==='win32';
const python=path.resolve(windows?'.venv/Scripts/python.exe':'.venv/bin/python');
const selectAll=process.platform==='darwin'?'Meta+a':'Control+a';
const seed=`
import json,sys
from pathlib import Path
sys.path.insert(0,str(Path('backend').resolve()))
from farida.db import Database
db=Database(Path(sys.argv[1])/'catalog.sqlite3')
db.initialize()
sources=db.sources()[:2]
ids=[]
for index in range(94):
    source=sources[index%2]
    title='同一首歌' if index<50 else '独立歌曲 %02d'%(index-49)
    video={'bvid':'BV%010d'%(index+1),'aid':index+1,'title':'法里达 直播翻唱 '+title,
      'desc':'浏览器测试使用的合成元数据','pubdate':(1800000000 if index<50 else 1700000000)+index,
      'duration':180,'pic':'','owner':{'mid':int(source['uid']),'name':source['display_name']},
      'stat':{'view':0},'pages':[{'cid':1000+index,'page':1,'part':title,'duration':180}]}
    db.save_video(source,video,['法里达','直播切片'])
    clip=video['bvid']+':'+str(1000+index)
    db.annotate([clip],{'display_song_title':title,'inclusion_status':'included'})
    if index>=92:db.annotate([clip],{'song_group':'手工分组'})
    ids.append(clip)
# The newest clip tests an imported automatic title containing an actual line break.
curated = next(source for source in db.sources() if source['source_type']=='songlist')
db.execute("INSERT INTO curated_songs(source_id,id,song_title,original_artist,language,style,bvid,fetched_at) VALUES(?,?,?,'','','',?,?)",
           (curated['id'],1,'自动'+chr(10)+'歌名',ids[49].split(':')[0],'2026-11-18'))
print(json.dumps({'ids':ids,'source_ids':[source['id'] for source in sources]},ensure_ascii=False))
`;
(async()=>{
  const root=path.resolve('.local/catalog-groups-history-qa');fs.mkdirSync(root,{recursive:true});
  const output=fs.mkdtempSync(path.join(root,'run-')),dataDir=path.join(output,'数据');
  const seeded=spawnSync(python,['-X','utf8','-c',seed,dataDir],{cwd:path.resolve('.'),encoding:'utf8',windowsHide:true});
  if(seeded.error)throw seeded.error;
  assert.equal(seeded.status,0,seeded.stderr);const fixture=JSON.parse(seeded.stdout);
  const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  const base=`http://127.0.0.1:${port}`,exe=process.argv[3];
  const args=[...(exe?[]:['-X','utf8',path.resolve('run.py')]),'--no-browser','--no-startup-scan','--port',String(port),'--data-dir',dataDir];
  const browser=await chromium.launch({channel:windows?'msedge':undefined,headless:true});
  let service;
  try{
    const context=await browser.newContext({locale:'zh-CN',timezoneId:'UTC',viewport:{width:1440,height:1000}});
    const page=await context.newPage(),checks=[],errors=[],plays=[],dialogs=[],blocked=[];
    const pass=message=>{checks.push(message);console.log('Passed: '+message);};
    const holdEnter=async()=>{
      await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    };
    page.on('pageerror',error=>errors.push(error.message));
    let dismissNextDialog=false;
    page.on('dialog',async dialog=>{
      dialogs.push(dialog.message());
      if (dismissNextDialog) {dismissNextDialog=false;await dialog.dismiss();}
      else await dialog.accept();
    });
    service=spawn(exe?path.resolve(exe):python,args,{cwd:path.resolve('.'),stdio:'ignore',windowsHide:true});
    await once(service,'spawn');
    await page.goto('about:blank');
    const encoded=await page.evaluate(async()=>{
      const canvas=document.createElement('canvas');canvas.width=160;canvas.height=90;
      const drawing=canvas.getContext('2d'),stream=canvas.captureStream(12),chunks=[];
      const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});
      recorder.ondataavailable=event=>chunks.push(event.data);
      const ended=new Promise(resolve=>recorder.onstop=resolve);recorder.start();let frame=0;
      const timer=setInterval(()=>{drawing.fillStyle='#17283d';drawing.fillRect(0,0,160,90);drawing.fillStyle='#a9cdf7';drawing.fillRect(frame++%120,30,30,30);},80);
      await new Promise(resolve=>setTimeout(resolve,1600));clearInterval(timer);recorder.stop();await ended;
      stream.getTracks().forEach(track=>track.stop());
      return new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(new Blob(chunks,{type:'video/webm'}));});
    });
    const media=Buffer.from(encoded,'base64');assert.ok(media.length>500);
    await until(async()=>{
      if(service.signalCode!==null || service.exitCode!==null){
        throw Error(`Song Browser exited before becoming ready (${service.signalCode || 'exit code '+service.exitCode})`);
      }
      try{return(await fetch(base+'/api/health')).ok;}catch{return false;}
    });
    const token=(await(await fetch(base+'/api/session')).json()).token;
    async function api(endpoint,method='GET',body){
      const response=await fetch(base+endpoint,{method,headers:{'X-Farida-Token':token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
      assert.ok(response.ok,`${method} ${endpoint}: ${response.status} ${await response.clone().text()}`);
      return response.json();
    }
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==base){blocked.push(url.origin);return route.abort();}
      if(url.pathname.startsWith('/api/auth'))return route.fulfill({json:{state:'connected',stored:true,account:{uid:'123',name:'分组与历史测试'},message:''}});
      if(url.pathname.startsWith('/api/sync'))return route.fulfill({status:409,json:{detail:'QA prevents upstream collection'}});
      if(/^\/api\/clips\/[^/]+\/play$/.test(url.pathname)){
        plays.push(decodeURIComponent(url.pathname.split('/')[3]));
        return route.fulfill({json:{quality:64,segments:[{url:'/api/playback/media/catalog-test-'+plays.length}]}});
      }
      if(url.pathname.startsWith('/api/playback/media/'))return route.fulfill({body:media,contentType:'video/webm',headers:{'Accept-Ranges':'bytes'}});
      return route.continue();
    });
    // Keep clipboard writes inside this disposable test page.
    await context.addInitScript(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copiedUrl=text;}}});
    });
    let recoveryChecks=0,backupRequests=0;
    page.on('request',request=>{
      const url=new URL(request.url());
      if(url.pathname==='/api/backup') backupRequests++;
      if(url.pathname==='/api/backup/recovery' && url.searchParams.has('check')) recoveryChecks++;
    });
    await page.goto(base+'/#catalog');await page.locator('#clip-rows tr').first().waitFor();
    assert.equal(await page.locator('nav [data-view]').count(),2);
    const historyPath='/api/listening-history', recent=await context.newPage();
    // An exact URL keeps concurrent catalog polls out of the one-shot history routes.
    const historyURL=base+historyPath;
    const localQueue=(await api('/api/play-queue')).items.slice(0,2);
    let preparedGeneration=0;
    try {
      await recent.route(url=>url.pathname==='/api/play-queue',r=>r.fulfill({json:{items:[localQueue[0]]}}));
      await recent.route(url=>/^\/api\/clips\/[^/]+\/play$/.test(url.pathname),r=>r.fulfill({
        json:{history_generation:preparedGeneration,quality:64,segments:[{url:'/api/playback/media/history-clear-qa'}]}
      }));
      await api(historyPath,'POST',{clip_id:localQueue[1].id});
      await recent.goto(base);
      const openHistory=page.locator('#listening-history-open');
      const closeHistory=page.locator('#listening-history-dialog .close-dialog').first();
      await openHistory.focus();await holdEnter();
      assert.ok(await closeHistory.isVisible(),'Holding Enter must not immediately close listening history');
      assert.ok(await closeHistory.evaluate(el=>el===document.activeElement));
      await page.locator('.history-play').first().waitFor();
      await holdEnter();
      assert.ok(await closeHistory.isHidden(),'Holding Enter on Close must not reopen listening history');
      assert.ok(await openHistory.evaluate(el=>el===document.activeElement));
      pass('Holding Enter opens or closes listening history once and returns focus to the opener');
      await page.route(historyURL,route=>route.fulfill({
        status:503,json:{detail:'History read failed'}
      }),{times:1});
      await openHistory.click();
      await page.getByText('History read failed',{exact:true}).waitFor();
      assert.equal(await page.getByText('正在读取最近播放…',{exact:true}).isVisible(),false);
      assert.equal(await page.locator('#listening-history-empty').isVisible(),false);
      const refresh=page.locator('#listening-history-refresh'),historyReads=[];
      await page.route(historyURL,route=>{historyReads.push(route);});
      await refresh.dblclick();await until(()=>historyReads.length);
      assert.ok(await refresh.isDisabled());
      await page.keyboard.press('Enter');
      await historyReads[0].continue();
      await until(async()=>historyReads.length>1 || await refresh.isEnabled());
      assert.equal(historyReads.length,1);
      await page.unroute(historyURL);
      await page.locator('.history-play').first().waitFor();
      assert.ok(await refresh.evaluate(el=>el===document.activeElement));
      pass('Double-clicking Refresh and pressing Enter during a pending history read loads once and keeps focus');
      assert.equal(await page.locator('#listening-history-error').textContent(),'');
      pass('A failed history read clears the loading message and Refresh loads the saved songs');
      for (const moveFocus of [false,true]) {
        await page.locator('.history-play').first().focus();
        await page.route(historyURL,async route=>{
          if(moveFocus)await closeHistory.focus();
          await route.fulfill({status:503,json:{detail:'History reload failed'}});
        },{times:1});
        await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
        await page.getByText('History reload failed',{exact:true}).waitFor();
        assert.ok(await (moveFocus?closeHistory:refresh).evaluate(el=>el===document.activeElement),
          'A failed history reload should focus Refresh only if the focused song disappeared');
        if(moveFocus)await refresh.click();
        else await page.keyboard.press('Enter');
        await page.locator('.history-play').first().waitFor();
        assert.equal(await page.locator('#listening-history-error').textContent(),'');
      }
      pass('After a failed history reload, Enter retries from Refresh and focus moved to Close stays there');
      let recoveryRead;
      await page.route(historyURL,route=>{
        if(route.request().method()==='DELETE')return route.fulfill({status:503,json:{detail:'Clear failed'}});
        recoveryRead=route;
      },{times:2});
      await page.locator('#listening-history-clear').press('Enter');
      await until(()=>!!recoveryRead);
      assert.equal(await page.locator('#listening-history-error').textContent(),'Clear failed');
      await closeHistory.click();await openHistory.click();await page.locator('.history-play').first().waitFor();
      await recent.locator('#listening-history-open').click();await recent.locator('.history-play').first().waitFor();
      await page.locator('#listening-history-clear').press('Enter');await page.locator('#listening-history-empty').waitFor();preparedGeneration++;
      const recovered=page.waitForResponse(response=>response.request()===recoveryRead.request());
      await recoveryRead.continue();await (await recovered).finished();
      await page.evaluate(()=>new Promise(requestAnimationFrame));
      assert.equal(await page.locator('#listening-history-error').textContent(),'');
      assert.ok(await page.locator('#listening-history-empty').isVisible());
      pass('A late history reload cannot restore a Clear warning after a successful retry');
      assert.equal(await page.evaluate(()=>document.activeElement.id),'listening-history-refresh',
        'Clearing history with the keyboard should keep focus inside the dialog');
      await until(async()=>await recent.locator('.history-play').count()===0);
      await recent.locator('#listening-history-dialog .close-dialog').first().click();
      await api(historyPath,'POST',{clip_id:localQueue[1].id});
      await page.locator('#listening-history-refresh').click();await page.locator('.history-play').first().waitFor();
      let releaseHistory, captured;
      const gate=new Promise(resolve=>{releaseHistory=resolve;});
      const held=new Promise(resolve=>{captured=resolve;});
      await recent.route(historyURL,async route=>{
        if(route.request().method()!=='POST')return route.fallback();
        captured(route.request().postDataJSON());await gate;await route.continue();
      },{times:1});
      await recent.locator('#play-all').click();
      const oldEvent=await held;assert.equal(oldEvent.history_generation,1);assert.ok(Number.isFinite(oldEvent.played_at_ms));
      await recent.locator('#song-video').evaluate(video=>video.pause());
      await page.locator('#listening-history-clear').click();await page.locator('#listening-history-empty').waitFor();preparedGeneration++;
      const isPlayWrite=reply=>new URL(reply.url()).pathname===historyPath && reply.request().method()==='POST';
      const delayed=recent.waitForResponse(isPlayWrite);
      releaseHistory();assert.equal((await(await delayed).json()).saved,false);
      assert.equal((await api(historyPath)).items.length,0);
      const replay=recent.waitForResponse(isPlayWrite);
      await recent.locator('#player-queue [data-queue-index="0"]').click();
      assert.equal((await(await replay).json()).saved,true);
      assert.deepEqual((await api(historyPath)).items.map(item=>item.id),[localQueue[0].id]);
      await recent.locator('#player-close').click();
      await page.locator('.history-play').first().waitFor({timeout:5000});
      assert.deepEqual(await page.locator('.history-play').evaluateAll(rows=>rows.map(row=>row.dataset.historyPlay)),[localQueue[0].id]);
      assert.ok(await page.locator('#listening-history-empty').isHidden());
      pass('A song played in another window appears in the open listening history without a manual refresh');
      const historySong=page.locator('.history-play').first();
      await historySong.focus();
      for (const title of ['另一个窗口修改的歌名',localQueue[0].display_song_title]) {
        await recent.locator(`[data-detail="${localQueue[0].id}"]`).click();
        await recent.getByText('修改歌名、分组与备注',{exact:true}).click();
        await recent.locator('#annotation-form [name=display_song_title]').fill(title);
        await recent.locator('#annotation-form button').click();
        await historySong.getByText(title,{exact:true}).waitFor({timeout:5000});
        assert.ok(await historySong.evaluate(button=>button===document.activeElement));
      }
      pass('Renaming a song in another window updates listening history and keeps the same song focused');
      await page.locator('#listening-history-dialog .close-dialog').first().click();
      await api(historyPath,'DELETE');
    } finally {await recent.close();}
    pass('Clearing history invalidates the other tab, suppresses delayed pre-clear playing events, and records a genuine new replay');
    // Hold replies after the server has processed them to control their arrival order.
    async function holdDetailReply(id, action='') {
      let release, started;
      const delivered=new Promise(resolve=>{release=resolve;});
      const received=new Promise(resolve=>{started=resolve;});
      const target='/api/clips/'+encodeURIComponent(id)+(action?'/'+action:'');
      await page.route(url=>url.pathname===target,async route=>{
        const response=await route.fetch();started();
        await delivered;await route.fulfill({response});
      },{times:1});
      return {received, release:async()=>{
        const result=page.waitForResponse(reply=>new URL(reply.url()).pathname===target);
        release();await(await result).finished();
      }};
    }
    const firstDetails=page.locator('#clip-rows button[data-detail]');
    const [clipA,clipB]=await firstDetails.evaluateAll(buttons=>buttons.slice(0,2).map(b=>b.dataset.detail));
    const openDetail=async id=>{await page.locator(`[data-detail="${id}"]`).click();};
    const dialog=page.locator('#detail-dialog'),form=dialog.locator('#annotation-form');
    const detailUrl=base+'/api/clips/'+encodeURIComponent(clipA),detailReads=[];
    await page.route(detailUrl,route=>{detailReads.push(route);});
    await firstDetails.first().dblclick();await until(()=>detailReads.length);
    await detailReads[0].fulfill({status:503,json:{detail:'片段详情读取失败'}});
    await until(async()=>detailReads.length>1 || await page.locator('#toast').textContent()==='片段详情读取失败');
    assert.equal(detailReads.length,1);
    assert.equal(await page.locator('#notice').textContent(),'片段详情读取失败');
    await page.unroute(detailUrl);
    await page.keyboard.press('Enter');await dialog.waitFor();
    assert.equal(await form.getAttribute('data-id'),clipA);
    await dialog.locator('.close-dialog').click();
    assert.ok(await page.locator('#notice').isHidden());
    assert.ok(await page.locator('#toast').isHidden());
    pass('Reopening the song after a failed Details read clears its warning and toast');
    pass('Double-clicking Details reads the clip once and Enter retries after a failed read');
    async function checkDetailsAfterNavigation(navigate) {
      const id=await firstDetails.first().getAttribute('data-detail'), pending=await holdDetailReply(id);
      await openDetail(id);await pending.received;
      await navigate();
      await pending.release();await page.evaluate(()=>new Promise(requestAnimationFrame));
      assert.equal(await dialog.isVisible(),false,'A late Details response opened over the new catalog');
    }
    await checkDetailsAfterNavigation(async()=>{
      await page.locator('#next-page').click();
      await page.locator(`[data-detail="${clipA}"]`).waitFor({state:'detached'});
    });
    const catalogSearch=page.locator('#search');
    await checkDetailsAfterNavigation(()=>catalogSearch.fill('no-such-clip-for-details'));
    await firstDetails.first().waitFor({state:'detached'});
    await catalogSearch.fill('');await page.locator(`[data-detail="${clipA}"]`).waitFor();
    pass('A delayed Details reply stays closed after paging or committing a new search');
    const expand=async()=>{await dialog.getByText('修改歌名、分组与备注',{exact:true}).click();};
    const note=form.locator('[name=notes]'),group=form.locator('[name=song_group]'),save=form.getByRole('button');
    const unloadGuarded=()=>page.evaluate(()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
    const mutations=[];
    page.on('request',req=>{if(req.method()==='PATCH' && req.url().endsWith('/annotation'))mutations.push(req.postDataJSON());});
    const firstReply=await holdDetailReply(clipA);
    await openDetail(clipA);await firstReply.received;await openDetail(clipB);
    await expand();const originalGroup=await group.inputValue();await note.fill('本地备注');
    assert.ok((await dialog.locator('.detail-stats').textContent()).endsWith(' · https://api.bilibili.com/x/web-interface/view'));
    await firstReply.release();await page.evaluate(()=>new Promise(requestAnimationFrame));
    assert.equal(await form.getAttribute('data-id'),clipB);assert.equal(await note.inputValue(),'本地备注');
    const noteReply=await holdDetailReply(clipB,'annotation');
    await save.click();await noteReply.received;await group.fill('正在编辑的分组');
    await noteReply.release();await until(async()=>await save.isEnabled());
    assert.equal(await group.inputValue(),'正在编辑的分组');
    assert.equal(await group.evaluate(el=>el===document.activeElement),true,'A late save keeps focus in the edited field');
    assert.deepEqual(mutations,[{notes:'本地备注'}]);
    const groupReply=await holdDetailReply(clipB,'annotation');await save.click();await groupReply.received;
    await dialog.locator('.close-dialog').click();await openDetail(clipA);await expand();
    await note.fill('另一个片段的草稿');await groupReply.release();
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    assert.equal(await form.getAttribute('data-id'),clipA);assert.equal(await note.inputValue(),'另一个片段的草稿');
    assert.deepEqual(mutations[1],{song_group:'正在编辑的分组'});
    const include=dialog.locator('[data-classify=included]');
    await include.focus();await page.keyboard.down('Enter');await until(async()=>await save.isEnabled());
    assert.equal(await include.evaluate(el=>el===document.activeElement),true,'An open draft keeps the review button focused');
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    await until(async()=>await save.isEnabled());
    assert.equal(mutations.length,3,'Holding Enter must not submit the same review twice');
    assert.equal(await note.inputValue(),'另一个片段的草稿');assert.deepEqual(mutations[2],{inclusion_status:'included'});
    dismissNextDialog=true;
    await page.keyboard.press('Escape');
    assert.equal(dismissNextDialog,false);assert.equal(await note.inputValue(),'另一个片段的草稿');
    assert.equal(await unloadGuarded(),true);
    dismissNextDialog=true;
    await Promise.all([
      page.waitForEvent('dialog',{predicate:d=>d.type()==='beforeunload'}),
      page.evaluate(()=>{setTimeout(()=>location.reload(),0);})
    ]);
    assert.equal(await note.inputValue(),'另一个片段的草稿');
    await dialog.locator('.close-dialog').click();await openDetail(clipA);await expand();
    const previous=await note.inputValue();assert.notEqual(previous,'另一个片段的草稿');
    assert.equal(await unloadGuarded(),false);
    await note.fill('撤销的编辑');await note.fill(previous);
    assert.equal(await unloadGuarded(),false);
    await save.click();assert.equal(await unloadGuarded(),false);
    assert.equal(await dialog.isVisible(),false);assert.equal(mutations.length,3);
    pass('Cancelling a reload preserves unsaved clip notes; clean, reverted and closed details allow navigation');
    // Preserve the catalog fixture's grouping for the following independent checks.
    await api('/api/clips/'+encodeURIComponent(clipB)+'/annotation','PATCH',{song_group:originalGroup});
    pass('Only edited fields are saved; late detail and save replies preserve newer drafts, and reverting an edit sends no mutation');
    const autoTitle=dialog.getByRole('button',{name:'使用自动歌名',exact:true});
    const titleInput=form.locator('[name=display_song_title]');
    const detailPath=id=>'/api/clips/'+encodeURIComponent(id);
    const multilineNote='\n第一段 & <副歌>\n第二段';
    await api(detailPath(clipB)+'/annotation','PATCH',{notes:multilineNote});
    await openDetail(clipB);await expand();
    assert.equal(await note.inputValue(),multilineNote);
    await note.focus();await note.evaluate(el=>el.setSelectionRange(el.value.length,el.value.length));
    const beforeNewline=mutations.length;
    await holdEnter();await page.keyboard.insertText('第三段');
    const editedNote=multilineNote+'\n\n第三段';
    assert.equal(await note.inputValue(),editedNote);assert.equal(mutations.length,beforeNewline);
    await page.route(url=>url.pathname===detailPath(clipB)+'/annotation',
      route=>route.fulfill({status:503,json:{detail:'备注保存失败'}}),{times:1});
    await save.focus();await page.keyboard.down('Enter');await dialog.getByText('备注保存失败',{exact:true}).waitFor();
    assert.equal(await save.evaluate(el=>el===document.activeElement),true);
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.deepEqual(mutations.slice(beforeNewline),[{notes:editedNote}],'A failed save requires a fresh press to retry');
    await page.keyboard.press('Enter');await dialog.waitFor({state:'hidden'});
    assert.deepEqual(mutations.slice(beforeNewline),[{notes:editedNote},{notes:editedNote}]);
    await openDetail(clipB);await expand();assert.equal(await note.inputValue(),editedNote);
    await dialog.locator('.close-dialog').click();
    pass('Holding Enter preserves blank lines in notes and submits a review or save once, with a fresh press to retry');
    const manualA=await api(detailPath(clipA)),manualB=await api(detailPath(clipB));
    await openDetail(clipB);await expand();
    const beforeLimits=mutations.length,atLimit={};
    for (const [name,field,limit] of [['display_song_title',titleInput,500],['song_group',group,200],['notes',note,5000]]) {
      const value='歌'.repeat(limit-1)+'𠮷';
      atLimit[name]=value;
      await field.fill('');await field.focus();await page.keyboard.insertText(value+'曲');
      assert.equal(await field.inputValue(),value+'曲');
      await save.click();
      assert.match(await dialog.locator('#detail-feedback').textContent(),new RegExp(String(limit)));
      assert.equal(await field.evaluate(el=>document.activeElement===el),true);
      assert.equal(mutations.length,beforeLimits);
      await field.press('End');await field.press('Backspace');
      assert.equal(await field.inputValue(),value);
      assert.equal(await dialog.locator('#detail-feedback').textContent(),'','Correcting the field clears its length warning');
    }
    await save.click();await dialog.waitFor({state:'hidden'});
    assert.deepEqual(mutations.slice(beforeLimits),[atLimit]);
    const stored=await api(detailPath(clipB));
    for(const name of Object.keys(atLimit))assert.equal(stored[name],atLimit[name]);
    await api(detailPath(clipB)+'/annotation','PATCH',{display_song_title:manualB.display_song_title,song_group:manualB.song_group,notes:manualB.notes});
    pass('Song titles, groups and notes preserve supplementary characters at their limits and reject longer drafts before saving');
    let automaticWrites=0;
    page.on('request',req=>{if(req.method()==='POST' && req.url().endsWith('/automatic-title'))automaticWrites++;});
    await openDetail(clipA);await expand();assert.equal(await autoTitle.isVisible(),true);
    await titleInput.fill('修改中的歌名');await group.fill('未保存的分组');await note.fill('自动歌名测试备注');
    dismissNextDialog=true;await autoTitle.click();
    assert.equal(automaticWrites,0);assert.equal(await titleInput.inputValue(),'修改中的歌名');
    await page.route(url=>url.pathname===detailPath(clipA)+'/automatic-title',
      route=>route.fulfill({status:503,json:{detail:'测试请求暂时失败'}}),{times:1});
    await autoTitle.press('Enter');await until(async()=>await dialog.locator('#detail-feedback').textContent()==='测试请求暂时失败');
    assert.equal(await autoTitle.isEnabled(),true);assert.equal(await group.inputValue(),'未保存的分组');
    assert.equal(await autoTitle.evaluate(el=>el===document.activeElement),true,'Enter can retry a failed title reset');

    const restored=await holdDetailReply(clipA,'automatic-title');
    await page.keyboard.press('Enter');await restored.received;assert.equal(await autoTitle.isEnabled(),false);
    await titleInput.fill('请求发出后继续编辑');await restored.release();await until(async()=>await autoTitle.isHidden());
    const automaticA=await api(detailPath(clipA));
    assert.ok(!automaticA.manual_fields.includes('display_song_title'));
    assert.equal(automaticA.display_song_title,'自动\n歌名');
    assert.equal(await dialog.locator('.detail-title').textContent(),automaticA.display_song_title);
    assert.equal(await titleInput.inputValue(),'请求发出后继续编辑');
    assert.equal(await note.inputValue(),'自动歌名测试备注');assert.equal(await group.inputValue(),'未保存的分组');
    assert.equal(automaticA.notes,manualA.notes);assert.equal(automaticA.song_group,manualA.song_group);
    await titleInput.fill('自动歌名');await group.fill(manualA.song_group);await save.click();
    await dialog.waitFor({state:'hidden'});assert.deepEqual(mutations.at(-1),{notes:'自动歌名测试备注'});
    await openDetail(clipA);await expand();assert.equal(await autoTitle.isHidden(),true);
    await dialog.locator('.close-dialog').click();

    await openDetail(clipB);await expand();await titleInput.fill('确认放弃这个歌名草稿');
    await autoTitle.click();await until(async()=>await autoTitle.isHidden());
    assert.equal(await titleInput.inputValue(),(await api(detailPath(clipB))).display_song_title);
    await dialog.locator('.close-dialog').click();
    await api(detailPath(clipB)+'/annotation','PATCH',{display_song_title:manualB.display_song_title});
    await openDetail(clipB);await expand();const lateAuto=await holdDetailReply(clipB,'automatic-title');
    await autoTitle.click();await lateAuto.received;await dialog.locator('.close-dialog').click();
    await openDetail(clipA);await expand();await note.fill('保留新的草稿');await lateAuto.release();
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    assert.equal(await form.getAttribute('data-id'),clipA);assert.equal(await note.inputValue(),'保留新的草稿');
    assert.equal(await autoTitle.isHidden(),true);await dialog.locator('.close-dialog').click();
    assert.equal(automaticWrites,4);
    for (const clip of [manualA,manualB]) {
      await api(detailPath(clip.id)+'/annotation','PATCH',{display_song_title:clip.display_song_title,notes:clip.notes});
    }
    pass('Automatic titles are available only with a saved override and preserve drafts on cancellation, failed requests, retry and late replies');
    const oldLabel='旧歌名筛选测试',newLabel='已修改的选中歌曲';
    await api(detailPath(clipA)+'/annotation','PATCH',{display_song_title:oldLabel});
    await page.locator('#search').fill(oldLabel);
    const selectedRow=page.locator(`[data-select="${clipA}"]`);
    await until(async()=>await firstDetails.count()===1);await selectedRow.check();
    await page.locator('#playlist-add-selected').click();
    await page.locator('#playlist-search').fill(oldLabel);
    assert.equal(await page.locator('#playlist-items li b').count(),1);
    await page.locator('#playlist-dialog .close-dialog').first().click();
    const peer=await context.newPage();
    try {
      await peer.goto(base);
      await peer.locator('#search').fill(oldLabel);
      await until(async()=>await peer.locator('#clip-rows [data-detail]').count()===1);
      await peer.locator(`[data-select="${clipA}"]`).check();
      await peer.locator(`[data-detail="${clipA}"]`).click();
      await peer.getByText('修改歌名、分组与备注',{exact:true}).click();
      const draft=peer.locator('#annotation-form [name=notes]');
      await draft.fill('另一个窗口的草稿');
      await openDetail(clipA);await expand();await titleInput.fill(newLabel);await save.click();
      await until(async()=>await selectedRow.count()===0);
      await peer.locator(`[data-select="${clipA}"]`).waitFor({state:'detached',timeout:15000});
      assert.equal(await draft.inputValue(),'另一个窗口的草稿');
      assert.ok(await draft.evaluate(el=>el===document.activeElement));
      pass('A rename refreshes the other window’s search without disturbing its open draft');
      await draft.fill(manualA.notes);
      await peer.locator('#detail-dialog .close-dialog').click();
      await peer.locator('#playlist-add-selected').click();
      assert.equal(await peer.locator('#playlist-items li b').evaluate(el=>el.firstChild.textContent),newLabel);
      pass('A song selected in another window keeps its new title after leaving the search results');
    } finally {await peer.close();}
    await page.locator('#playlist-add-selected').click();
    await page.locator('#playlist-search').fill(newLabel);
    assert.equal(await page.locator('#playlist-items li b').count(),1,'The previous search must not hide the renamed selection');
    assert.equal(await page.locator('#playlist-items li b').evaluate(el=>el.firstChild.textContent),newLabel);
    await page.locator('#playlist-dialog .close-dialog').first().click();await page.locator('#clear-selection').click();
    await api(detailPath(clipA)+'/annotation','PATCH',{display_song_title:manualA.display_song_title});
    await page.locator('#search').fill('');await selectedRow.waitFor();
    pass('Adding a selected song to a playlist keeps its saved title after a rename removes it from the current search');
    const [clipC,clipD]=await firstDetails.evaluateAll(buttons=>buttons.slice(2,4).map(b=>b.dataset.detail));
    const checkRow=(tab,id)=>tab.locator(`[data-select="${id}"]`);
    const classify=async(tab,id,status)=>{
      await tab.locator(`[data-detail="${id}"]`).click();
      await tab.locator(`[data-classify="${status}"]`).click();
      await tab.locator('#detail-dialog').waitFor({state:'hidden'});
    };
    const revisitCatalog=async()=>{
      await page.locator('[data-view=sources]').click();
      const loaded=page.waitForResponse(reply=>new URL(reply.url()).pathname==='/api/clips');
      await page.locator('[data-view=catalog]').click();await(await loaded).finished();
    };
    const catalogResponse=()=>page.waitForResponse(reply=>new URL(reply.url()).pathname==='/api/clips');
    await Promise.all([catalogResponse(),page.locator('#clip-filter').selectOption('all')]);
    await checkRow(page,clipA).check();
    await openDetail(clipA);
    const lateStatus=await holdDetailReply(clipA,'annotation');
    await dialog.locator('[data-classify=excluded]').click();await lateStatus.received;
    await dialog.locator('.close-dialog').click();
    await Promise.all([catalogResponse(),classify(page,clipA,'needs_review')]);
    await Promise.all([catalogResponse(),lateStatus.release()]);
    const includeSelected=page.locator('[data-bulk=included]');
    const bulkUrl=base+'/api/review/bulk';
    let bulkAttempts=0;
    await page.route(bulkUrl,route=>{
      bulkAttempts++;
      return route.fulfill({status:503,json:{detail:'批量修改失败测试'}});
    });
    await includeSelected.focus();await page.keyboard.down('Enter');
    await page.locator('#toast').filter({hasText:'批量修改失败测试'}).waitFor();
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    await until(()=>includeSelected.isEnabled());
    assert.equal(bulkAttempts,1,'Holding Enter should not retry a failed bulk review');
    assert.equal(await page.locator('#notice').textContent(),'批量修改失败测试');
    assert.ok(await checkRow(page,clipA).isChecked());
    await page.unroute(bulkUrl);
    const bulkReview=page.waitForResponse(bulkUrl);
    await Promise.all([catalogResponse(),page.keyboard.press('Enter')]);
    const reviewed=await bulkReview;
    assert.equal(reviewed.request().postDataJSON().expected_statuses[clipA],'needs_review');
    assert.deepEqual(await reviewed.json(),{updated:1,conflicts:[]});
    assert.equal((await api(detailPath(clipA))).inclusion_status,'included');
    pass('A failed bulk review keeps the selection and only retries on a fresh Enter press');
    await until(async()=>await includeSelected.isEnabled());
    assert.ok(await page.locator('#notice').isHidden());
    assert.equal(await page.locator('#toast').textContent(),'已保存 1 个片段的决定。');
    pass('A successful bulk review retry replaces the failure warning with the saved count');
    assert.ok(await page.locator('#select-page').evaluate(el=>el===document.activeElement),
      'Completing a keyboard bulk review should return focus to Select page');
    await page.keyboard.press('Space');assert.ok(await page.locator('#select-page').isChecked());
    await page.keyboard.press('Space');
    await Promise.all([catalogResponse(),page.locator('#clip-filter').selectOption('included')]);
    pass('A delayed detail response preserves the latest review status for a subsequent bulk action');

    await checkRow(page,clipA).check();await checkRow(page,clipB).check();
    await page.locator(`[data-detail="${clipC}"]`).press('Enter');
    await dialog.waitFor({state:'visible'});
    await dialog.locator('[data-classify=excluded]').press('Enter');
    await until(async()=>await checkRow(page,clipC).count()===0);
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.detail),clipD);
    assert.equal(await checkRow(page,clipA).isChecked(),true);assert.equal(await checkRow(page,clipB).isChecked(),true);
    const secondTab=await context.newPage();
    try {
      const beforeSwap=await api('/api/overview?compact=true');
      await secondTab.goto(base);await classify(secondTab,clipA,'excluded');
      await checkRow(page,clipA).waitFor({state:'detached',timeout:4000});
      await secondTab.locator('#clip-filter').selectOption('excluded');
      await checkRow(secondTab,clipC).check();
      await secondTab.locator('[data-bulk=included]').click();
      await checkRow(page,clipC).waitFor({state:'visible',timeout:4000});
      assert.deepEqual(await api('/api/overview?compact=true'),beforeSwap);
      assert.match(await page.locator('#selected-count').textContent(),/2 项（本页 1 项）/);
      pass('Single and bulk reviews in another window swap the visible songs even when the overview stays identical');
      let releaseBulk, bulkSeen;
      const bulkGate=new Promise(resolve=>{releaseBulk=resolve;});
      const receivedBulk=new Promise(resolve=>{bulkSeen=resolve;});
      await page.route(url=>url.pathname==='/api/review/bulk',async route=>{
        const response=await route.fetch();bulkSeen(await response.json());
        await bulkGate;await route.fulfill({response});
      },{times:1});
      await includeSelected.press('Enter');
      try {
        assert.deepEqual(await receivedBulk,{updated:1,conflicts:[clipA]});
        await checkRow(page,clipB).uncheck();await checkRow(page,clipB).check();await checkRow(page,clipD).check();
        await page.locator('#search').focus();
      } finally {releaseBulk();}
      await until(async()=>await includeSelected.isEnabled());
      assert.ok(await page.locator('#search').evaluate(el=>el===document.activeElement),
        'A pending bulk review should preserve the newer focus');
      assert.match(await page.locator('#toast').textContent(),/已保存 1 个片段.*1 个片段.*已跳过/);
      assert.equal((await api(detailPath(clipA))).inclusion_status,'excluded');
      assert.equal(await checkRow(page,clipB).isChecked(),true);assert.equal(await checkRow(page,clipD).isChecked(),true);
      await classify(page,clipB,'excluded');await until(async()=>await checkRow(page,clipB).count()===0);
      assert.equal(await checkRow(page,clipD).isChecked(),true);assert.match(await page.locator('#selected-count').textContent(),/已选择 1 项/);
    } finally {await secondTab.close();}
    await page.locator('#clear-selection').click();
    await api('/api/review/bulk','PATCH',{ids:[clipA,clipB,clipC],inclusion_status:'included'});
    await revisitCatalog();
    pass('Single-clip review preserves unrelated selections; bulk review skips changes made in another tab and preserves rows selected or reselected during a pending reply');

    const queries=[];
    page.on('request',req=>{
      const target=new URL(req.url());
      if(target.pathname==='/api/clips')queries.push(target.searchParams.get('q'));
    });
    const search=page.locator('#search');
    await page.locator('#next-page').press('Enter');
    await until(async()=>await page.locator('#page-number').textContent()==='2 / 3');
    const selectedId=await page.locator('[data-select]').first().getAttribute('data-select');
    const selectedSong=checkRow(page,selectedId);
    await page.keyboard.press('Space');await page.keyboard.press('Control+/');
    assert.equal(await selectedSong.evaluate(el=>el===document.activeElement),true);
    const holdSlash=async()=>{
      await page.keyboard.down('/');await page.keyboard.down('/');await page.keyboard.up('/');
    };
    const readsBeforeShortcut=queries.length;
    await holdSlash();
    await delay(400);
    assert.equal(await search.evaluate(el=>el===document.activeElement),true);
    assert.equal(await search.inputValue(),'','Holding the shortcut must not type into Search');
    assert.equal(queries.length,readsBeforeShortcut);
    assert.equal(await page.locator('#page-number').textContent(),'2 / 3');
    assert.equal(await selectedSong.isChecked(),true);
    pass('Holding Slash focuses search without starting a query or losing the current page and selection');
    const readsBeforeBlank=queries.length;
    await search.fill(' \u3000');
    await delay(400);
    assert.equal(await search.inputValue(),' \u3000');
    assert.equal(await page.locator('#page-number').textContent(),'2 / 3');
    assert.equal(await checkRow(page,selectedId).isChecked(),true);
    assert.equal(queries.length,readsBeforeBlank);
    await search.fill('');
    pass('Whitespace alone preserves the current catalog page and selected songs without issuing another search');
    const readsBeforeUndo=queries.length;
    const blockedDuringEdit=await search.evaluate(input=>{
      input.value='x';input.dispatchEvent(new Event('input',{bubbles:true}));
      const blocked=document.querySelector('#bulk-bar').inert;
      input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));
      return blocked;
    });
    assert.equal(blockedDuringEdit,true);
    await delay(400);
    assert.equal(await page.locator('#page-number').textContent(),'2 / 3');
    assert.equal(await selectedSong.isChecked(),true);
    assert.equal(await page.locator('#bulk-bar').evaluate(bar=>bar.inert),false);
    assert.equal(queries.length,readsBeforeUndo);
    pass('Undoing a search before it runs keeps the current page and selection without another request');
    const limitWarning=await search.evaluate(input=>{
      input.value='歌'.repeat(2049);input.dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#export-button').click();
      const warning=document.querySelector('#notice').textContent;
      input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));
      return warning;
    });
    assert.match(limitWarning,/2,048/);
    assert.ok(await page.locator('#notice').isHidden());
    assert.equal(await selectedSong.isChecked(),true);
    assert.equal(queries.length,readsBeforeUndo);
    pass('Undoing an oversized paste after an immediate Export clears the warning and keeps the selected song');
    const changedOverview=await api('/api/overview?compact=true');
    changedOverview.included=Number(await page.locator('#nav-included').textContent())+1;
    await page.route(url=>url.pathname==='/api/overview',async route=>{
      await search.fill('temporary');
      await route.fulfill({json:changedOverview});
    },{times:1});
    const refreshed=catalogResponse();
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(n=>document.querySelector('#nav-included').textContent===String(n),changedOverview.included);
    await search.fill('');
    await refreshed;
    await delay(350);
    assert.deepEqual(queries.slice(readsBeforeUndo),[null]);
    assert.equal(await page.locator('#page-number').textContent(),'2 / 3');
    assert.equal(await selectedSong.isChecked(),true);
    pass('A background update during a reverted search refreshes the selected page once without sending the draft');
    const selectedTitle=page.locator(`[data-play="${selectedId}"]`), beforeRename=await selectedTitle.textContent();
    const readsBeforeRename=queries.length;
    await api(detailPath(selectedId)+'/annotation','PATCH',{display_song_title:'另一页的新歌名'});
    await page.route(url=>url.pathname==='/api/clips',async route=>{
      const response=await route.fetch();
      await search.fill('temporary');
      await route.fulfill({response});
    },{times:1});
    const renameRefresh=catalogResponse();
    await page.evaluate(titleId=>{
      const peer=new BroadcastChannel('farida-catalog');
      peer.postMessage({titleId});peer.close();
    },selectedId);
    await (await renameRefresh).finished();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    await search.fill('');
    await selectedTitle.filter({hasText:'另一页的新歌名'}).waitFor({timeout:3000});
    assert.deepEqual(queries.slice(readsBeforeRename),[null,null]);
    assert.equal(await selectedSong.isChecked(),true);
    assert.equal(await page.locator('#page-number').textContent(),'2 / 3');
    await api(detailPath(selectedId)+'/annotation','PATCH',{display_song_title:beforeRename});
    pass('Undoing a search keeps a rename that arrived from another window during typing');
    await search.focus();
    const ime=await context.newCDPSession(page);
    const compose=text=>ime.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length});
    await compose('ton');
    await compose('');
    await delay(400);
    assert.equal(await search.inputValue(),'');
    assert.equal(await page.locator('#page-number').textContent(),'2 / 3');
    assert.equal(await checkRow(page,selectedId).isChecked(),true);
    await compose('ton');
    await delay(400);
    assert.ok(!queries.includes('ton'));
    await ime.send('Input.insertText',{text:'同一首歌'});
    await ime.detach();
    await until(()=>queries.includes('同一首歌'));
    await until(async()=>(await page.locator('#page-number').textContent()).startsWith('1 / '));
    assert.equal(await page.locator('#bulk-bar').isVisible(),false);
    assert.equal(queries.filter(q=>q==='同一首歌').length,1);
    pass('Canceling Chinese input keeps the page and selection. Confirming a new query clears the selection and searches once.');
    await search.press('End');await holdSlash();
    assert.equal(await search.inputValue(),'同一首歌//');
    const wanted=fixture.ids[0],bvid=wanted.split(':')[0];
    const longLink='【分享歌曲】 https://m.bilibili.com/video/'+bvid+'/?tracking='+'x'.repeat(600)+'&p=2';
    await search.focus();await search.press(selectAll);await page.keyboard.insertText(longLink);
    await until(()=>queries.includes(longLink));
    // This fixture has only P1, so losing the P2 suffix would show the wrong recording.
    await until(async()=>await page.locator('#clip-rows [data-play]').count()===0);
    assert.equal(await search.inputValue(),longLink);
    const overlong=longLink.replace('tracking=', 'tracking='+'x'.repeat(2048));
    await search.press(selectAll);await page.keyboard.insertText(overlong);
    await until(async()=>(await page.locator('#notice').textContent()).includes('2,048'));
    assert.equal(await search.inputValue(),overlong);
    assert.equal(queries.includes(overlong),false);
    pass('Long Bilibili share text retains its P2 suffix and overlength input stays editable with a clear error');
    const canonical='https://www.bilibili.com/video/'+bvid+'/?p=1';
    await page.locator('#search').fill(canonical+'&share_source=copy');
    await until(async()=>{
      const ids=await page.locator('#clip-rows [data-play]').evaluateAll(nodes=>nodes.map(node=>node.dataset.play));
      return ids.length===1 && ids[0]===wanted;
    });
    await page.locator('#clip-rows [data-detail]').click();
    await page.locator('[data-copy-clip]').click();
    await until(async()=>await page.evaluate(()=>window.copiedUrl)===canonical);
    await page.locator('#detail-dialog .close-dialog').click();
    pass('Pasting a shared Bilibili link selects the saved clip and Copy Link returns its clean original URL');
    const filterToggle=page.locator('#filter-button');
    await filterToggle.focus();await holdEnter();
    assert.equal(await filterToggle.getAttribute('aria-expanded'),'true');
    const beforeReset=queries.length;
    await page.locator('#reset-filters').focus();await holdEnter();
    await until(async()=>await page.locator('#clip-rows [data-play]').count()===40);
    assert.equal(await search.inputValue(),'');
    assert.equal(queries.length,beforeReset+1);
    await filterToggle.focus();await holdEnter();
    assert.equal(await filterToggle.getAttribute('aria-expanded'),'false');
    pass('Holding Enter toggles filters once and resetting a search sends one catalog request');
    const sortBy=async (column,sort,direction)=>{
      const heading=page.locator('th').filter({has:page.locator('button[data-first="'+column+'"]')});
      const control=heading.getByRole('button');
      await control.focus();await holdEnter();
      assert.equal(await page.locator('#sort').inputValue(),sort,'Holding Enter must change the sort direction only once');
      await until(async()=>await heading.getAttribute('aria-sort')===direction);
      assert.equal(await page.locator('th[aria-sort]').count(),1);
      assert.equal(await control.evaluate(el=>document.activeElement===el),true);
      const rows=(await api('/api/clips?compact=true&sort='+sort)).items.map(row=>row.id);
      assert.deepEqual(await page.locator('#clip-rows [data-select]').evaluateAll(nodes=>nodes.map(node=>node.dataset.select)),rows);
    };
    await sortBy('newest','oldest','ascending');
    await sortBy('title','title','ascending');
    await sortBy('title','title_desc','descending');
    await sortBy('uploader','uploader','ascending');
    await sortBy('uploader','uploader_desc','descending');
    await page.locator('#filter-button').click();
    await page.locator('#sort').selectOption('discovered');
    await until(async()=>await page.locator('th[aria-sort]').count()===0);
    await page.locator('#filter-button').click();
    await sortBy('newest','newest','descending');
    pass('Holding Enter sorts by title, uploader or date once, keeps focus and matches the advanced filter');

    await page.locator('#page-number').click();
    const pageTarget=page.locator('#page-target');
    assert.equal(await pageTarget.inputValue(),'1');
    await pageTarget.fill('4');
    await pageTarget.press('Enter');
    assert.equal(await pageTarget.evaluate(el=>el.validity.rangeOverflow),true);
    await pageTarget.press('Escape');
    assert.equal(await page.locator('#page-number').evaluate(el=>el===document.activeElement),true);
    await page.locator('#page-number').click();
    await pageTarget.fill('3');
    await pageTarget.press('Enter');
    await until(async()=>await page.locator('#page-number').textContent()==='3 / 3');
    assert.equal(await page.locator('#clip-rows [data-select]').first().evaluate(el=>el===document.activeElement),true);
    await page.locator('#clip-rows [data-select]').first().check();
    const firstDocument=await page.evaluate(()=>performance.timeOrigin);
    const initialLength=await page.evaluate(()=>history.length);
    await page.locator('[data-view=sources]').click();
    await page.locator('[data-view=sources]').click();
    assert.equal(await page.evaluate(()=>history.length),initialLength+1);
    await page.goBack();await page.locator('#catalog-view').waitFor({state:'visible'});
    assert.equal(await page.locator('#page-number').textContent(),'3 / 3');
    assert.equal(await page.locator('#clip-rows [data-select]').first().isChecked(),true);
    await page.goForward();await page.locator('#sources-view').waitFor({state:'visible'});
    assert.equal(await page.evaluate(()=>performance.timeOrigin),firstDocument);
    pass('Browser Back and Forward switch between the two app tabs, preserving page and selection without restarting the app');
    await page.locator('[data-view=catalog]').click();
    await until(async()=>await page.locator('#page-number').textContent()==='3 / 3');
    assert.equal(await page.locator('#clip-rows [data-select]').first().isChecked(),true);
    await page.locator('#clear-selection').click();
    await page.locator('#page-number').click();await pageTarget.fill('1');
    await page.locator('#page-jump [type=submit]').click();
    await until(async()=>await page.locator('#page-number').textContent()==='1 / 3');
    pass('Direct page jump validates the number, supports keyboard or touch, and keeps the current page and selection across Sources');
    const catalogPattern='**/api/clips?**';
    const onPage=number=>until(async()=>await page.locator('#page-number').textContent()===number+' / 3');
    // Hold exactly one request while allowing subsequent navigation to finish.
    async function holdCatalogResponse(matches) {
      let signal, release;
      const started=new Promise(resolve=>{signal=resolve;});
      const held=new Promise(resolve=>{release=resolve;});
      let captured=false;
      const handler=async route=>{
        const params=new URL(route.request().url()).searchParams;
        if (!captured && matches(params)) {captured=true;signal();await held;}
        await route.continue();
      };
      await page.route(catalogPattern,handler);
      return {started, async finish(){
        const response=page.waitForResponse(res=>{
          const url=new URL(res.url());
          return url.pathname==='/api/clips' && matches(url.searchParams);
        });
        release();await (await response).finished();await page.unroute(catalogPattern,handler);
      }};
    }
    const jump=await holdCatalogResponse(params=>params.get('page')==='2');
    await page.locator('#page-number').focus();await holdEnter();
    assert.ok(await pageTarget.isVisible(),'Holding Enter to open the page picker must not submit it');
    await pageTarget.fill('2');await holdEnter();await jump.started;
    assert.ok(await pageTarget.isHidden(),'Holding Enter to submit must not reopen the page picker');
    await jump.finish();await onPage(2);
    assert.ok(await page.locator('#clip-rows [data-select]').first().evaluate(el=>el===document.activeElement));
    pass('Holding Enter opens or submits the page picker only once while the next page loads');
    const exportQuery='独立歌曲 02', exportPages=[];
    const slowSearch=async route=>{
      const params=new URL(route.request().url()).searchParams;
      if(params.get('q')===exportQuery){
        exportPages.push(params.get('page'));
        await delay(400); // Keep each read pending beyond the search timer.
      }
      await route.continue();
    };
    await page.route(catalogPattern,slowSearch);
    const filteredDownload=page.waitForEvent('download',{timeout:8000});
    await search.evaluate((input,query)=>{
      input.value=query;input.dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#export-button').click();
    },exportQuery);
    const filteredFile=await filteredDownload;
    const csv=fs.readFileSync(await filteredFile.path(),'utf8');
    await page.unroute(catalogPattern,slowSearch);
    assert.deepEqual(exportPages,['1']);
    assert.ok(csv.includes(exportQuery) && !csv.includes('独立歌曲 01'));
    await search.fill('');await onPage(1);
    pass('Export immediately after typing runs one search from page one and downloads the matching songs');

    async function holdToMiddlePage(selector) {
      const pending=await holdCatalogResponse(params=>params.get('page')==='2');
      await page.locator(selector).focus();await holdEnter();await pending.started;
      await pending.finish();await onPage(2);
      assert.ok(await firstSong.evaluate(el=>el===document.activeElement));
    }
    const firstSong=page.locator('#clip-rows [data-select]').first();
    await page.route(catalogPattern,route=>route.fulfill({status:503,json:{detail:'分页读取失败测试'}}),{times:1});
    await page.locator('#next-page').click();await until(async()=>await page.locator('#notice').textContent()==='分页读取失败测试');
    await onPage(1);await holdToMiddlePage('#next-page');
    assert.ok(await page.locator('#notice').isHidden());
    await page.locator('#prev-page').press('Enter');await onPage(1);
    assert.ok(await firstSong.evaluate(el=>el===document.activeElement));
    const delayedPage=await holdCatalogResponse(params=>params.get('page')==='2');
    await page.locator('#next-page').click();await delayedPage.started;
    await page.locator('#next-page').press('Enter');await onPage(3);
    assert.ok(await firstSong.evaluate(el=>el===document.activeElement));
    const page3First=await page.locator('[data-select]').first().getAttribute('data-select');
    await delayedPage.finish();await onPage(3);
    assert.equal(await page.locator('[data-select]').first().getAttribute('data-select'),page3First);
    pass('Retrying a failed Next loads the missing page; two rapid clicks still reach page three when page two arrives last');

    await holdToMiddlePage('#prev-page');
    pass('Holding Enter on Next or Previous moves only one page while the catalog loads');
    const lastPage=await holdCatalogResponse(params=>params.get('page')==='3');
    await page.locator('#next-page').press('Enter');await lastPage.started;
    await search.focus();await lastPage.finish();await onPage(3);
    assert.ok(await search.evaluate(el=>el===document.activeElement));
    pass('Previous and Next focus the first song at either end of the catalog and respect focus moved during loading');

    const delayedFilter=await holdCatalogResponse(params=>params.get('bookmarked')==='true');
    await page.locator('#clip-filter').selectOption('bookmarked');await delayedFilter.started;
    const oldBox=page.locator('[data-select]').first();
    await oldBox.scrollIntoViewIfNeeded();
    const rect=await oldBox.boundingBox();
    await page.mouse.click(rect.x+rect.width/2,rect.y+rect.height/2);
    assert.equal(await oldBox.isChecked(),false);
    await delayedFilter.finish();await until(async()=>await page.locator('#clip-rows tr').count()===0);
    assert.equal(await page.locator('#bulk-bar').isVisible(),false);
    assert.equal(await page.locator('#select-page').isDisabled(),true);
    await page.locator('#clip-filter').selectOption('included');await onPage(1);
    assert.equal(await page.locator('#select-page').isEnabled(),true);
    await page.locator('[data-view=sources]').click();
    const sameFilter=await holdCatalogResponse(params=>params.get('page')==='1');
    await page.locator('[data-view=catalog]').click();await sameFilter.started;
    await page.locator('[data-select]').first().check();await sameFilter.finish();
    assert.equal(await page.locator('[data-select]').first().isChecked(),true);
    async function clearAndReselectPage(count){
      await page.locator('#clear-selection').press('Enter');
      const selectPage=page.locator('#select-page');
      assert.equal(await selectPage.evaluate(input=>input===document.activeElement),true);
      assert.equal(await page.locator('#bulk-bar').isHidden(),true);
      await page.keyboard.press('Space');
      assert.equal(await selectPage.isChecked(),true);
      assert.equal(await page.locator('#selected-count').textContent(),'已选择 '+count+' 项');
      await page.keyboard.press('Space');
      assert.equal(await page.locator('#bulk-bar').isHidden(),true);
    }
    await clearAndReselectPage(40);
    pass('Pending filters reject clicks on obsolete rows; refreshing the same filter preserves the ability to select songs');

    // Pick in reverse page order. Playback and the saved playlist follow catalog order.
    await page.locator('#next-page').click();
    await until(async()=>await page.locator('#page-number').textContent()==='2 / 3');
    const pageTwoBox=page.locator('#clip-rows [data-select]').first();
    const secondId=await pageTwoBox.getAttribute('data-select');
    await pageTwoBox.check();
    await page.locator('#prev-page').click();
    await until(async()=>await page.locator('#page-number').textContent()==='1 / 3');
    assert.match(await page.locator('#selected-count').textContent(),/1 项（本页 0 项）/);
    await page.locator('#select-page').check();
    assert.match(await page.locator('#selected-count').textContent(),/41 项（本页 40 项）/);
    await page.locator('#select-page').uncheck();
    const pageOneBox=page.locator('#clip-rows [data-select]').nth(1);
    const firstId=await pageOneBox.getAttribute('data-select');
    await pageOneBox.check();
    await page.locator('#playlist-add-selected').click();
    await page.locator('#playlist-name').fill('跨页选歌');
    await page.locator('#playlist-save-button').click();
    await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    const multiId=await page.locator('#playlist-select').inputValue();
    assert.deepEqual((await api('/api/playlists/'+multiId)).items.map(item=>item.id),[firstId,secondId]);
    await page.locator('#playlist-select').selectOption('');
    await page.locator('#next-page').click();
    await until(async()=>await page.locator('#page-number').textContent()==='2 / 3');
    assert.equal(await pageTwoBox.isChecked(),true);
    const bulkRequest=page.waitForRequest(req=>new URL(req.url()).pathname==='/api/review/bulk' && req.method()==='PATCH');
    await page.locator('[data-bulk=included]').click();
    assert.deepEqual((await bulkRequest).postDataJSON().ids.sort(),[firstId,secondId].sort());
    await page.locator('#bulk-bar').waitFor({state:'hidden'});
    await pageTwoBox.check();
    await page.locator('#group-songs').check();await until(async()=>await page.locator('.song-group-row').count()===40);
    assert.equal(await page.locator('#bulk-bar').isVisible(),false);
    pass('Across pages, selecting and deselecting the current page preserves other choices, orders the saved playlist, and applies bulk review to the chosen clips');
    const first=await api('/api/clips?grouped=true&page=1&page_size=40');
    const second=await api('/api/clips?grouped=true&page=2&page_size=40');
    assert.equal(first.total,44);assert.equal(first.total_clips,94);assert.equal(first.groups[0].count,50);
    const allIds=[...first.items,...second.items].map(item=>item.id);
    assert.equal(allIds.length,94);assert.equal(new Set(allIds).size,94);
    assert.match(await page.locator('[data-group="0"]').textContent(),/同一首歌.*50 个版本/s);
    const uploaders=[...new Set(first.items.slice(0,50).map(clip=>clip.uploader_name))].join('、');
    const groupSummary=page.locator('[data-group="0"] small');
    assert.equal(await groupSummary.getAttribute('title'),uploaders);
    assert.equal(await groupSummary.textContent(),'50 个版本 · '+uploaders);
    assert.equal(await page.locator('#clip-rows [data-select]').count(),0);
    assert.match(await page.locator('#clip-rows').textContent(),/手工分组.*2 个版本/s);
    const groupedPage=await holdCatalogResponse(params=>params.get('grouped')==='true' && params.get('page')==='2');
    await page.locator('#next-page').click();await groupedPage.started;
    try {
      await page.locator('[data-group="0"]').click();
      assert.equal(await page.locator('#page-number').textContent(),'1 / 2');
      assert.match(await page.locator('#result-count').textContent(),/显示 1–40/);
      assert.equal(await page.locator('#prev-page').isDisabled(),true);
      assert.equal(await page.locator('#next-page').isEnabled(),true);
      await page.getByRole('button',{name:/^第 1 页，共 2 页/}).click();
      assert.equal(await pageTarget.inputValue(),'1');
      await pageTarget.press('Escape');
      await page.locator('[data-group="0"]').click();
    } finally {await groupedPage.finish();}
    await until(async()=>await page.locator('#page-number').textContent()==='2 / 2');
    assert.equal(await page.locator('.song-group-row').count(),4);
    assert.match(await page.locator('#result-count').textContent(),/显示 41–44/);
    pass('Expanding groups during navigation keeps the page number and range aligned with the visible songs');
    await page.locator('#prev-page').click();await until(async()=>await page.locator('#page-number').textContent()==='1 / 2');
    pass('Grouping paginates complete groups: all 50 recordings stay together, all 94 clips appear once, and explicit song groups combine differently named recordings');

    await page.locator('[data-select-group="0"]').check();
    assert.match(await page.locator('#selected-count').textContent(),/50/);
    assert.equal(await page.locator('#select-page').evaluate(el=>el.indeterminate),true);
    await page.locator('#next-page').click();await until(async()=>await page.locator('#page-number').textContent()==='2 / 2');
    assert.equal(await page.locator('#selected-count').textContent(),'已选择 50 项（本页 0 项）');
    await page.locator('#select-page').check();
    assert.equal(await page.locator('#selected-count').textContent(),`已选择 ${50+second.items.length} 项（本页 ${second.items.length} 项）`);
    await page.locator('#select-page').uncheck();
    const lastRecording=first.items[first.groups[0].count-1];
    const annotation=detailPath(lastRecording.id)+'/annotation';
    await api(annotation,'PATCH',{display_song_title:'最后一个版本的新歌名',song_group:first.groups[0].title});
    await page.locator('#prev-page').click();await until(async()=>await page.locator('#page-number').textContent()==='1 / 2');
    assert.equal(await page.locator('[data-select-group="0"]').isChecked(),true);
    pass('Grouped page counts include collapsed versions and distinguish selections on other pages');
    await page.locator('#playlist-add-selected').click();assert.equal(await page.locator('#playlist-items li').count(),50);
    assert.equal(await page.locator('#playlist-items li b').last().evaluate(el=>el.firstChild.textContent),'最后一个版本的新歌名');
    await api(annotation,'PATCH',{display_song_title:lastRecording.display_song_title,song_group:lastRecording.song_group});
    pass('Returning to a collapsed group refreshes the title of its last selected recording in the playlist editor');
    await page.locator('#playlist-name').fill('隐藏版本完整歌单');await page.locator('#playlist-save-button').click();
    await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    const playlistId=await page.locator('#playlist-select').inputValue();
    const saved=await api('/api/playlists/'+playlistId);
    assert.deepEqual(saved.items.map(item=>item.id),first.groups[0].clip_ids);
    await page.locator('[data-group="0"]').click();assert.equal(await page.locator('#clip-rows [data-select]').count(),50);
    const firstVersion=await page.locator('#clip-rows [data-select]').first().elementHandle();
    const otherGroup=page.locator('[data-group="1"]');
    for (const expanded of [true,false]) {
      await otherGroup.focus();await holdEnter();
      assert.equal(await otherGroup.getAttribute('aria-expanded'),String(expanded));
      assert.match(await otherGroup.getAttribute('aria-label'),expanded?/^收起/:/^展开/);
      assert.equal(await otherGroup.evaluate(button=>button===document.activeElement),true);
      assert.equal(await page.locator('#clip-rows [data-select]').count(),50+(expanded?first.groups[1].count:0));
      const selectOther=page.locator('[data-select-group="1"]');
      await selectOther.check();
      assert.equal(await page.locator('#clip-rows [data-select]:checked').count(),50+(expanded?first.groups[1].count:0));
      await selectOther.uncheck();
      assert.equal(await page.locator('#clip-rows [data-select]:checked').count(),50);
      assert.ok(await firstVersion.evaluate(el=>el.isConnected && el.checked),'A neighboring group rebuilt a selected recording');
    }
    pass('Holding Enter toggles a song group once and preserves selected recordings in the neighboring group');
    await page.locator('#clip-rows [data-select]').first().uncheck();
    assert.equal(await page.locator('[data-select-group="0"]').evaluate(input=>input.indeterminate),true);
    assert.match(await page.locator('#selected-count').textContent(),/49/);
    await page.locator('#clear-selection').click();
    await firstVersion.check();
    const lastVersion=page.locator('#clip-rows [data-select]').last();
    await lastVersion.check();
    assert.equal(await page.locator('#selected-count').textContent(),'已选择 2 项');
    await lastVersion.uncheck();
    assert.equal(await page.locator('#selected-count').textContent(),'已选择 1 项');
    assert.ok(await page.locator('[data-select-group="0"]').evaluate(input=>input.indeterminate));
    pass('Selecting the first and last of 50 recordings and removing the last keeps the group partially selected');
    await page.locator('[data-group="0"]').click();assert.equal(await page.locator('#clip-rows [data-select]').count(),0);
    await clearAndReselectPage(first.items.length);
    pass('Clearing a flat or grouped catalog selection with Enter returns focus to Select page so Space can select every recording');
    await page.evaluate(()=>document.querySelector('#song-video').addEventListener('playing',event=>event.target.pause(),{once:true}));
    const playVersions=page.locator('[data-play-group="0"]');
    async function refreshDuringPlayPress(){
      await playVersions.focus();await page.keyboard.down('Space');
      const previous=await playVersions.elementHandle();
      await page.evaluate(()=>{
        const peer=new BroadcastChannel('farida-catalog');
        peer.postMessage({reviewed:true});peer.close();
      });
      await until(()=>previous.evaluate(button=>!button.isConnected));
      assert.ok(await playVersions.evaluate(button=>button===document.activeElement));
      assert.equal(plays.length,0);
      await page.keyboard.up('Space');
    }
    for (const change of ['reorder','unavailable']) {
      await page.route(catalogPattern,async route=>{
        const response=await route.fetch(),json=await response.json(),ids=json.groups[0].clip_ids;
        if (change==='reorder') {
          [ids[0],ids[1]]=[ids[1],ids[0]];
          [json.items[0],json.items[1]]=[json.items[1],json.items[0]];
        } else json.items[0].playback_url=null;
        await route.fulfill({response,json});
      },{times:1});
      // Both the changed response and the return to the original order change what would play.
      for (let i=0;i<2;i++) {
        await refreshDuringPlayPress();
        assert.ok(await page.locator('#music-player').isHidden(),'A different first recording must cancel the press');
      }
    }
    await refreshDuringPlayPress();
    assert.ok(await page.locator('#music-player').isVisible(),'Space should start the unchanged song group after refresh');
    await until(()=>plays.length===1);
    await until(async()=>await page.locator('#player-queue [data-queue-index]').count()===50);
    assert.equal(plays[0],first.groups[0].clip_ids[0]);
    await until(async()=>(await api('/api/listening-history')).items.length===1);
    assert.equal(await page.locator('#player-position').textContent(),'1 / 50');
    assert.equal(plays.length,1);
    pass('Space plays the refreshed group once and cancels if recording order or availability changes');
    const beforeInvalidRestore = await page.locator('#song-video').getAttribute('src');
    const rejected=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/restore');
    await page.locator('#backup-file').setInputFiles({name:'invalid.json',mimeType:'application/json',buffer:Buffer.from('{}')});
    assert.equal((await rejected).status(),400);
    await until(async()=>await page.locator('#backup-restore').isEnabled());
    assert.equal(await page.locator('#music-player').isVisible(),true);
    assert.equal(await page.locator('#song-video').getAttribute('src'),beforeInvalidRestore);
    assert.equal(await page.locator('#player-position').textContent(),'1 / 50');
    pass('A rejected backup preserves the current player, video, and queue position');
    await page.locator('#player-close').click();
    pass('Collapsed group selection includes hidden recordings; indeterminate selection stays correct; saved playlist and group playback use all 50 real queue IDs');

    const orderedView=await context.newPage();
    try {
      // Keep each chosen position stable while inspecting the real playback queue.
      await orderedView.addInitScript(()=>{HTMLMediaElement.prototype.play=async()=>{};});
      await orderedView.goto(base+'/#catalog');
      await orderedView.locator('.song-group-row').first().waitFor();
      await orderedView.locator('#filter-button').click();
      const sorted=orderedView.waitForResponse(r=>{const url=new URL(r.url());return url.pathname==='/api/clips' && url.searchParams.get('sort')==='uploader';});
      await orderedView.locator('#sort').selectOption('uploader');await sorted;
      const grouped=await api('/api/clips?sort=uploader&grouped=true&page_size=100');
      const flat=await api('/api/clips?sort=uploader&page_size=100');
      const ids=grouped.items.map(item=>item.id);
      assert.notDeepEqual(ids,flat.items.map(item=>item.id));
      async function playOnce(selector){
        const button=orderedView.locator(selector);
        await button.focus();
        const started=orderedView.waitForRequest(r=>new URL(r.url()).pathname.endsWith('/play'));
        await orderedView.keyboard.down('Enter');await started;
        assert.ok(await button.evaluate(el=>el===document.activeElement));
        await orderedView.keyboard.down('Enter');await orderedView.keyboard.up('Enter');
      }
      const starts=[];
      orderedView.on('request',r=>{
        const path=new URL(r.url()).pathname;
        if(path.endsWith('/play')||path==='/api/play-queue'||path==='/api/playlists/'+playlistId)starts.push(path);
      });
      await playOnce('#play-all');
      const link=orderedView.locator('#player-original'), position=orderedView.locator('#player-position');
      await until(async()=>await link.getAttribute('href')===grouped.items[0].playback_url);
      assert.equal(await position.innerText(),'1 / '+ids.length);
      await orderedView.locator('#player-close').click();
      const later=grouped.groups[1];
      await playOnce('[data-play-group="1"]');
      await until(async()=>await link.getAttribute('href')===grouped.items[grouped.groups[0].count].playback_url);
      assert.equal(await position.innerText(),'1 / '+later.count);
      await orderedView.locator('#player-close').click();
      for(const i of [1,0]) await orderedView.locator('[data-select-group="'+i+'"]').check();
      await playOnce('#play-selected');
      await until(async()=>await link.getAttribute('href')===grouped.items[0].playback_url);
      assert.equal(await position.innerText(),'1 / '+(grouped.groups[0].count+later.count));
      await orderedView.locator('#player-close').click();
      await orderedView.locator('#clear-selection').click();
      pass('A later collapsed group plays its own recordings and groups selected in reverse still start in catalog order');
      await orderedView.locator('#playlist-select').selectOption(playlistId);
      await playOnce('#playlist-play');
      assert.equal(await position.innerText(),'1 / '+saved.items.length);
      await orderedView.locator('#player-close').click();
      assert.equal(starts.filter(path=>path==='/api/play-queue').length,1);
      assert.equal(starts.filter(path=>path==='/api/playlists/'+playlistId).length,1);
      assert.equal(starts.filter(path=>path.endsWith('/play')).length,4);
      pass('Holding Enter starts Play All, a group, a selection and a saved playlist just once each');
      const index=ids.findIndex((id,i)=>i>0 && id!==flat.items[i].id && i+1<ids.length);
      assert.ok(index>0);
      const group=grouped.groups.findIndex(g=>g.clip_ids.includes(ids[index]));
      await orderedView.locator('[data-group="'+group+'"]').click();
      await orderedView.locator('[data-play="'+ids[index]+'"]').click();
      await until(async()=>await link.getAttribute('href')===grouped.items[index].playback_url);
      assert.equal(await position.innerText(),(index+1)+' / '+ids.length);
      if(await orderedView.locator('#player-shuffle').getAttribute('aria-pressed')==='true')
        await orderedView.locator('#player-shuffle').click();
      await orderedView.locator('#player-next').click();
      await until(async()=>await link.getAttribute('href')===grouped.items[index+1].playback_url);
      await orderedView.locator('#player-close').click();
      // Selected versions follow their displayed order even when checked in reverse.
      const pair=grouped.groups[group].clip_ids.slice(0,2);
      assert.equal(pair.length,2);
      for(const id of [...pair].reverse()) await orderedView.locator('[data-select="'+id+'"]').check();
      await orderedView.locator('#play-selected').click();
      await until(async()=>await position.innerText()==='1 / 2');
      assert.equal(await link.getAttribute('href'),grouped.items.find(i=>i.id===pair[0]).playback_url);
      await orderedView.locator('#player-next').click();
      await until(async()=>await link.getAttribute('href')===grouped.items.find(i=>i.id===pair[1]).playback_url);
      await orderedView.locator('#player-close').click();
      await orderedView.locator('#playlist-new').click();
      await orderedView.locator('#playlist-add-results').click();
      await until(async()=>await orderedView.locator('#playlist-items [data-remove]').count()===ids.length);
      await orderedView.locator('#playlist-name').fill('按显示顺序');
      await orderedView.locator('#playlist-save-button').click();
      await orderedView.locator('#playlist-dialog').waitFor({state:'hidden'});
      const savedOrder=await api('/api/playlists/'+await orderedView.locator('#playlist-select').inputValue());
      assert.deepEqual(savedOrder.items.map(item=>item.id),ids);
    }finally{await orderedView.close();}
    pass('Grouped Play All, playback from a chosen version, selected versions, and adding filtered results to a playlist follow the displayed order');

    await page.locator('#search').fill('同一首歌');await until(async()=>await page.locator('.song-group-row').count()===1);
    await page.locator('#source-filter').selectOption(String(fixture.source_ids[0]));
    await until(async()=>(await page.locator('[data-group="0"]').textContent()).includes('25 个版本'));
    assert.match(await page.locator('#result-count').textContent(),/1 首歌 · 25 个版本/);
    await page.locator('[data-group="0"]').click();
    const filtered=await api('/api/clips?grouped=true&q='+encodeURIComponent('同一首歌')+'&source_id='+fixture.source_ids[0]);
    assert.deepEqual(await page.locator('#clip-rows [data-select]').evaluateAll(inputs=>inputs.map(input=>input.dataset.select)),filtered.groups[0].clip_ids);
    await page.locator('#source-filter').selectOption('');
    await until(async()=>(await page.locator('[data-group="0"]').textContent()).includes('50 个版本'));
    await page.locator('#search').fill('');await until(async()=>await page.locator('.song-group-row').count()===40);
    if(await page.locator('#clip-rows [data-select]').count())await page.locator('[data-group="0"]').click();
    pass('Search and source filters operate before grouping and display only the complete matching set of recordings');

    await api('/api/listening-history','DELETE');
    const historyIds=[fixture.ids[0],fixture.ids[51],fixture.ids[2]];
    for(const id of historyIds)await api('/api/listening-history','POST',{clip_id:id});
    const alter=spawnSync(python,['-X','utf8','-c',"import sqlite3,sys; con=sqlite3.connect(sys.argv[1]); con.execute(\"UPDATE videos SET availability_status='unavailable' WHERE bvid=?\",(sys.argv[2],)); con.commit(); con.close()",path.join(dataDir,'catalog.sqlite3'),historyIds[1].split(':')[0]],{encoding:'utf8',windowsHide:true});
    assert.equal(alter.status,0,alter.stderr);
    await page.locator('#listening-history-open').click();await until(async()=>await page.locator('.history-play').count()===3);
    let history=await api('/api/listening-history');assert.deepEqual(history.items.map(item=>item.id),[...historyIds].reverse());
    assert.equal(await page.locator('.history-play:disabled').count(),1);
    assert.match(await page.locator('.history-play:disabled').textContent(),/当前不可用/);
    const focusedClip=history.items[0].id;
    await page.locator('.history-play').first().focus();
    const firstHistoryButton=await page.locator('.history-play').first().elementHandle();
    const unchangedHistory=page.waitForResponse(response=>new URL(response.url()).pathname===historyPath);
    await page.evaluate(()=>document.dispatchEvent(new Event('farida-history-change')));
    await (await unchangedHistory).finished();
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    assert.ok(await firstHistoryButton.evaluate(button=>button===document.activeElement));
    await firstHistoryButton.dispose();
    pass('Refreshing unchanged listening history keeps the original focused button');
    await api(historyPath,'POST',{clip_id:historyIds[0]});
    await page.evaluate(()=>document.dispatchEvent(new Event('farida-history-change')));
    await page.locator('#listening-history-list li:last-child .history-play:disabled').waitFor();
    history=await api(historyPath);
    assert.deepEqual(history.items.map(item=>item.id),[historyIds[0],focusedClip,historyIds[1]]);
    assert.equal(await page.locator('.history-play').nth(1).evaluate(button=>button===document.activeElement),true);
    pass('Refreshing reordered listening history keeps keyboard focus on the same recording');
    await page.evaluate(()=>{
      Object.defineProperty(document,'hidden',{configurable:true,value:true});
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await api(historyPath,'POST',{clip_id:focusedClip});
    await page.evaluate(()=>{
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(id=>document.querySelector('.history-play')?.dataset.historyPlay===id,focusedClip);
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.historyPlay),focusedClip);
    const refreshHistory=page.locator('#listening-history-refresh');
    await page.route(historyURL, async route=>{
      await refreshHistory.focus();
      await route.continue();
    },{times:1});
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await page.locator('.history-play').first().waitFor();
    assert.equal(await refreshHistory.evaluate(button=>button===document.activeElement),true);
    pass('Returning to the tab preserves focus on a reordered history song and respects focus moved while the list reloads');
    await page.screenshot({path:path.join(output,'history-desktop.png'),fullPage:false});
    const beforeHistoryPlay=plays.length;
    await page.locator('.history-play').first().focus();await page.keyboard.down('Space');
    await api(historyPath,'POST',{clip_id:historyIds[0]});
    await page.evaluate(()=>document.dispatchEvent(new Event('farida-history-change')));
    await page.locator(`#listening-history-list li:nth-child(2) [data-history-play="${focusedClip}"]:focus`).waitFor();
    await page.keyboard.up('Space');
    await until(()=>plays.length>beforeHistoryPlay);
    await page.locator('#player-close').click();
    assert.deepEqual(plays.slice(beforeHistoryPlay),[focusedClip]);
    pass('Space across a listening history reorder plays the focused recording once');
    assert.equal(recoveryChecks,0);
    const emptyRecovery=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/backup/recovery');
    const accountToggle=page.locator('#account-toggle');
    await accountToggle.focus();await holdEnter();
    assert.deepEqual(await(await emptyRecovery).json(),{available:false});
    assert.equal(await accountToggle.getAttribute('aria-expanded'),'true','Holding Enter must leave the account menu open');
    assert.equal(await page.locator('#backup-recovery').isHidden(),true);
    const backupButton=page.locator('#backup-download');
    let delayedBackup;
    await page.route(base+'/api/backup',route=>{delayedBackup=route;},{times:1});
    await backupButton.dblclick();await until(()=>delayedBackup);
    assert.ok(await backupButton.isDisabled());
    await page.keyboard.press('Enter');
    await delayedBackup.fulfill({status:503,json:{detail:'备份失败测试'}});
    await until(()=>backupButton.isEnabled());
    assert.ok(await backupButton.evaluate(el=>el===document.activeElement));
    assert.equal(backupRequests,1);
    pass('Double-clicking Backup and pressing Enter during a slow request starts one backup and leaves focus ready to retry after failure');
    const downloadPromise=page.waitForEvent('download');await holdEnter();
    const download=await downloadPromise;assert.match(download.suggestedFilename(),/^farida-backup-\d{4}-\d{2}-\d{2}\.json$/);
    const backupFile=path.join(output,'manual-history-backup.json');await download.saveAs(backupFile);
    assert.equal(backupRequests,2,'Holding Enter must retry the manual backup only once');
    assert.ok(await backupButton.isEnabled());
    pass('Holding Enter on the backup button requests one file');
    let restorePrompts=0;
    const countPrompt=()=>restorePrompts++;
    page.on('filechooser',countPrompt);
    await page.locator('#backup-restore').focus();
    for (const expected of [1,2]) {
      const picker=page.waitForEvent('filechooser');
      await page.keyboard.down('Enter');
      await (await picker).setFiles([]);
      await holdEnter(); // Repeat before releasing the key after cancelling the picker.
      assert.equal(restorePrompts,expected,'Restore must open once per Enter press');
    }
    page.off('filechooser',countPrompt);
    pass('Cancelling Restore keeps the file picker closed until a fresh Enter press');
    const snapshot=JSON.parse(fs.readFileSync(backupFile,'utf8'));
    assert.equal(snapshot.version,2);assert.equal(snapshot.tables.listening_history.length,3);
    await accountToggle.focus();await holdEnter();
    assert.equal(await accountToggle.getAttribute('aria-expanded'),'false','Holding Enter must leave the account menu closed');
    assert.equal(recoveryChecks,1);
    pass('Holding Enter opens or closes the account menu once and checks for a recovery backup only on open');
    const beforeOverview=await api('/api/overview'),beforePlaylist=await api('/api/playlists/'+playlistId);
    await page.locator('#listening-history-open').click();await page.locator('#listening-history-clear').click();
    await page.locator('#listening-history-empty').waitFor({state:'visible'});
    assert.equal((await api('/api/listening-history')).items.length,0);
    assert.equal((await api('/api/overview')).entries,beforeOverview.entries);
    assert.deepEqual((await api('/api/playlists/'+playlistId)).items,beforePlaylist.items);
    assert.equal(await page.locator('#listening-history-clear').isDisabled(),true);
    await page.locator('#listening-history-dialog .close-dialog').first().click();
    pass('Recent history uses actual POST/GET/DELETE APIs, orders unique songs, disables unavailable recordings, and clearing preserves catalog and playlists');

    async function restoreFromUI(data,name){
      const loaded=page.waitForEvent('load');
      await page.locator('#backup-file').setInputFiles({name,mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
      await loaded;await page.locator('.song-group-row').first().waitFor();
      assert.equal(await page.locator('#group-songs').isChecked(),true);
    }
    const restoredPlay=snapshot.tables.listening_history[0];
    restoredPlay.last_played_at='19700101T010000,000+0100';
    await api('/api/playlists/'+playlistId,'DELETE');
    const temporary=await api('/api/playlists','POST',{name:'仅恢复前存在',clip_ids:[]});
    const temporaryTitle='仅恢复前的歌名';
    await api(detailPath(clipA)+'/annotation','PATCH',{display_song_title:temporaryTitle});
    const otherWindow=await context.newPage();
    try {
      await otherWindow.goto(base);
      const chooser=otherWindow.locator('#playlist-select');
      await chooser.selectOption(String(temporary.id));
      const restoredOption=chooser.locator('option[value="'+playlistId+'"]');
      assert.equal(await restoredOption.count(),0);
      const search=otherWindow.locator('#search');
      const results=otherWindow.waitForResponse(response=>new URL(response.url()).searchParams.get('q')===temporaryTitle);
      await search.fill(temporaryTitle);
      assert.equal((await (await results).json()).total,1);
      await otherWindow.locator('#select-page').check();
      assert.ok(await otherWindow.locator('#bulk-bar').isVisible());
      await restoreFromUI(snapshot,'history-v2.json');
      await restoredOption.waitFor({state:'attached',timeout:5000});
      assert.equal(await chooser.locator('option[value="'+temporary.id+'"]').count(),0);
      assert.equal(await chooser.inputValue(),'');
      assert.ok(await otherWindow.locator('#playlist-play').isDisabled());
      pass('A successful restore updates playlists in another window and clears a selection missing from the backup');
      await otherWindow.locator('#empty-state').waitFor({state:'visible',timeout:5000});
      assert.equal(await search.inputValue(),temporaryTitle);
      assert.ok(await otherWindow.locator('#bulk-bar').isHidden());
      pass('Restoring a backup refreshes the other window’s search and clears stale song selections even when catalog counts match');
    } finally {await otherWindow.close();}
    assert.equal((await api('/api/listening-history')).items.length,3);
    await page.locator('#listening-history-open').click();
    const restoredSong=page.locator(`[data-history-play="${restoredPlay.clip_id}"]`);
    assert.match(await restoredSong.textContent(),/1970.*00:00/);
    await page.locator('#listening-history-dialog .close-dialog').first().click();
    assert.equal((await api('/api/playlists/'+playlistId)).items.length,50);
    const legacy=structuredClone(snapshot);legacy.version=1;delete legacy.tables.listening_history;
    legacy.tables.annotations.find(row=>row.clip_id===clipA).display_song_title='\r\n';
    const legacyStats={view:4200,like:0,coin:-1,favorite:null,share:{count:5},reply:true,legacy:['旧统计']};
    const legacyVideo=legacy.tables.videos.find(row=>row.bvid===clipA.split(':')[0]);
    legacyVideo.statistics=JSON.stringify(legacyStats);
    const legacySource={details:{toString:'旧来源'}};
    legacyVideo.provenance=JSON.stringify(legacySource);
    await restoreFromUI(legacy,'legacy-v1.json');
    assert.equal((await api('/api/listening-history')).items.length,0);
    assert.equal((await api('/api/overview')).entries,94);
    assert.equal((await api('/api/playlists/'+playlistId)).items.length,50);
    assert.equal(dialogs.filter(text=>text.startsWith('恢复完成')).length,2);
    const recoveryFiles=fs.readdirSync(path.join(dataDir,'backups')).filter(name=>name.startsWith('before-restore-'));
    assert.equal(recoveryFiles.length,2);
    const recoveryHistory=recoveryFiles.map(name=>JSON.parse(fs.readFileSync(path.join(dataDir,'backups',name),'utf8')).tables.listening_history.length);
    assert.deepEqual(recoveryHistory.sort(),[0,3]);
    pass('Manual v2 backup download/restoration preserves history; legacy v1 restores without foreign-key errors and keeps a recovery copy of previous history');
    assert.equal(recoveryChecks,1);  // Reloads and catalog polling perform no recovery checks.
    await page.locator('#account-toggle').click();await page.locator('#backup-recovery').waitFor();
    const priorDownload=page.waitForEvent('download');await page.locator('#backup-recovery').click();
    const priorFile=await priorDownload;assert.ok(recoveryFiles.includes(priorFile.suggestedFilename()));
    const priorPath=path.join(output,'downloaded-before-restore.json');await priorFile.saveAs(priorPath);
    assert.equal(JSON.parse(fs.readFileSync(priorPath,'utf8')).tables.listening_history.length,3);
    assert.equal((await api('/api/listening-history')).items.length,0);
    assert.equal(recoveryChecks,2);await page.locator('#account-toggle').click();
    pass('Restoring exposes the latest pre-restore backup in the account menu only on demand; downloading preserves the current catalog');

    await page.locator('[data-group="0"]').click();
    await openDetail(clipA);await expand();
    const statsLine=await dialog.locator('.detail-stats').evaluate(el=>el.firstChild.textContent);
    assert.equal(statsLine,'播放：4,200 · 点赞：0 · 投币：未知 · 收藏：未知 · 分享：未知 · 评论：未知 · 弹幕：未知');
    pass('Details show zero and valid counts, mark invalid or missing statistics unknown and ignore legacy fields');
    assert.match(await dialog.locator('.detail-stats').evaluate(el=>el.lastChild.textContent),/^获取于 [^·]+$/);
    assert.equal(await titleInput.inputValue(),'');
    await note.fill('恢复后添加的备注');
    assert.ok(await form.evaluate(el=>el.checkValidity()),'An unchanged imported title must allow note edits');
    await save.click();await dialog.waitFor({state:'hidden'});
    assert.deepEqual(mutations.at(-1),{notes:'恢复后添加的备注'});
    const annotated=await api(detailPath(clipA));
    assert.deepEqual(annotated.statistics,legacyStats);
    assert.deepEqual(annotated.provenance,legacySource);
    pass('Details omit non-text sources while preserving the original metadata when saving notes');
    assert.equal(annotated.notes,'恢复后添加的备注');
    assert.equal(annotated.display_song_title,'\r\n');
    await openDetail(clipA);await expand();await autoTitle.click();await autoTitle.waitFor({state:'hidden'});
    await titleInput.fill('');
    assert.ok(await titleInput.evaluate(el=>el.validity.valueMissing),'Clearing the replacement title must still be invalid');
    await dialog.locator('.close-dialog').click();
    pass('Notes save without changing a restored line-break-only title and a replacement title is required again');

    await page.screenshot({path:path.join(output,'groups-desktop.png'),fullPage:false});
    await api('/api/listening-history','POST',{clip_id:historyIds[0]});
    await page.setViewportSize({width:390,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Grouped catalog overflows mobile viewport');
    assert.equal(await page.locator('nav [data-view]').count(),2);
    await page.screenshot({path:path.join(output,'groups-mobile.png'),fullPage:false});
    await page.locator('#listening-history-open').click();await until(async()=>await page.locator('.history-play').count()===1);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'History dialog overflows mobile viewport');
    assert.ok(await page.locator('#listening-history-dialog').isVisible());
    await page.screenshot({path:path.join(output,'history-mobile.png'),fullPage:false});
    assert.deepEqual(errors,[]);pass('Grouped catalog and history fit a 390px viewport, retain two navigation tabs, and produce no JavaScript errors');
    await page.locator('#listening-history-dialog .close-dialog').first().click();
    await page.locator('#filter-button').click();
    const range = page.getByRole('group',{name:'上传日期（本地时间）'});
    for (const width of [320,360,390]) {
      await page.setViewportSize({width,height:844});
      for (const label of ['起始上传日期','结束上传日期']) {
        const input = range.getByLabel(label);
        await input.scrollIntoViewIfNeeded();
        assert.ok(await input.evaluate(element=>{
          const rect=element.getBoundingClientRect();
          const picker=document.elementFromPoint(rect.right-6,rect.top+rect.height/2);
          return rect.left>=0 && rect.right<=innerWidth && picker===element;
        }), width+'px: '+label+' calendar edge must be fully reachable');
      }
    }
    await range.getByLabel('起始上传日期').focus();
    for (let step=0;step<6 && !(await page.locator('#before').evaluate(el=>el===document.activeElement));step++)
      await page.keyboard.press('Tab');
    assert.equal(await page.locator('#before').evaluate(el=>el===document.activeElement),true);
    await range.getByLabel('起始上传日期').fill('2020-01-01');
    const filteredDates = page.waitForRequest(request=>{
      const url=new URL(request.url());
      return url.pathname==='/api/clips' && url.searchParams.get('after')==='2020-01-01T00:00:00.000Z' && url.searchParams.has('before');
    });
    await range.getByLabel('结束上传日期').fill('2030-01-01');
    const upperBound=new URL((await filteredDates).url()).searchParams;
    assert.equal(upperBound.get('before'),'2030-01-02T00:00:00.000Z');
    assert.equal(upperBound.get('before_exclusive'),'true');
    pass('Both upload dates and picker edges fit 320–390px widths; keyboard navigation and combined range requests work');
    let exportRequests=0, catalogReads=0;
    const countExports=request=>{
      const url=new URL(request.url());
      if(url.pathname==='/api/export') exportRequests++;
      if(url.pathname==='/api/clips') catalogReads++;
    };
    page.on('request',countExports);
    await range.getByLabel('结束上传日期').fill('2019-01-01');
    const invalidDate='起始上传日期不能晚于结束日期';
    await until(async()=>(await page.locator('#notice').innerText()).includes(invalidDate));
    const invalidAgain=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/clips' && response.status()===400);
    await page.locator('#export-button').click();await invalidAgain;
    assert.equal(exportRequests,0);assert.equal(new URL(page.url()).pathname,'/');
    await range.getByLabel('结束上传日期').fill('2030-01-01');
    await until(()=>page.locator('#notice').isHidden());
    const reads=catalogReads;
    const downloading=page.waitForEvent('download');await page.locator('#export-button').focus();await holdEnter();
    const catalogFile=await downloading;assert.equal(catalogFile.suggestedFilename(),'farida-clips.csv');
    assert.equal(await catalogFile.failure(),null);assert.equal(catalogReads,reads);
    assert.equal(exportRequests,1,'Holding Enter on Export must only request one file');
    pass('Holding Enter on Export downloads the filtered catalog once');
    await page.route(url=>url.pathname==='/api/export',route=>route.fulfill({status:500,body:'temporary error'}),{times:1});
    await page.locator('#export-button').click();
    await until(async()=>(await page.locator('#notice').innerText()).includes('导出失败'));
    assert.equal(new URL(page.url()).pathname,'/');assert.equal(exportRequests,2);
    const retry=page.waitForEvent('download');await page.locator('#export-button').click();
    assert.equal(await (await retry).failure(),null);assert.equal(await page.locator('#notice').isHidden(),true);
    page.off('request',countExports);
    pass('Invalid date ranges stay in the catalog, valid filters download without rereading, and export errors keep the app open');
    async function checkLocalDays(zone, boundaries) {
      const local=await browser.newContext({locale:'zh-CN',timezoneId:zone});
      const view=await local.newPage();
      try {
        await local.route('**/*',route=>{
          const url=new URL(route.request().url());
          if(url.origin!==base)return route.abort();
          if(url.pathname.startsWith('/api/auth'))return route.fulfill({json:{state:'connected',stored:true,account:{uid:'123',name:'日期测试'},message:''}});
          return route.continue();
        });
        await view.goto(base+'/#catalog');
        await view.locator('#filter-button').click();
        const firstDay=view.waitForResponse(response=>{
          const url=new URL(response.url());
          return url.pathname==='/api/clips' && url.searchParams.has('after');
        });
        await view.locator('#after').fill('0001-01-01');
        const earliest=await firstDay;
        assert.equal(earliest.status(),200,zone+' '+earliest.url());
        assert.ok((await earliest.json()).total>0);
        for(const [day,start,end,exclusive=true] of boundaries){
          const filtered=view.waitForRequest(request=>{
            const url=new URL(request.url());
            return url.pathname==='/api/clips' && url.searchParams.get('after')===start && url.searchParams.get('before')===end;
          });
          await view.locator('#after').fill(day);
          await view.locator('#before').fill(day);
          const params=new URL((await filtered).url()).searchParams;
          assert.equal(params.get('before_exclusive'),exclusive?'true':null,zone+' '+day);
        }
        const [localDay,midnight]=boundaries[0];
        await view.clock.setFixedTime(new Date(midnight));
        await view.locator('#account-toggle').click();
        const downloading=view.waitForEvent('download');
        await view.locator('#backup-download').click();
        assert.equal((await downloading).suggestedFilename(),`farida-backup-${localDay}.json`);
      }finally{await local.close();}
    }
    await checkLocalDays('Asia/Shanghai',[
      ['2026-03-02','2026-03-01T16:00:00.000Z','2026-03-02T16:00:00.000Z'],
      ['9999-12-31','9999-12-30T16:00:00.000Z','9999-12-31T16:00:00.000Z']
    ]);
    await checkLocalDays('Europe/London',[
      ['2026-03-29','2026-03-29T00:00:00.000Z','2026-03-29T23:00:00.000Z'],
      ['2026-10-25','2026-10-24T23:00:00.000Z','2026-10-26T00:00:00.000Z'],
      ['9999-12-31','9999-12-31T00:00:00.000Z','9999-12-31',false]
    ]);
    pass('Upload filters accept the first and last calendar dates and use local midnight across clock changes. Backup filenames follow local dates.');
    await page.close();await until(()=>service.exitCode!==null || service.signalCode!==null);assert.equal(service.exitCode,0);
    fs.writeFileSync(path.join(root,'results.json'),JSON.stringify({checks,errors,output,packaged:!!exe,blockedExternalRequests:blocked.length},null,2));
  }finally{
    if(service?.pid && service.exitCode===null && service.signalCode===null){
      if(windows)spawnSync('taskkill',['/PID',String(service.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});
      else service.kill('SIGTERM');
    }
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
