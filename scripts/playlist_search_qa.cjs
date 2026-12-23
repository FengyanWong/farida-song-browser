// Playlist search browser regression checks. Uses an isolated local database and
// intercepted playback responses; never reads a real login or contacts Bilibili.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {spawn,spawnSync}=require('node:child_process');
const {chromium}=require(process.argv[2]||process.env.FARIDA_PLAYWRIGHT_PATH||'playwright');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await check())return;await delay(100);}throw Error('Playlist search check timed out');}
(async()=>{
  const root=path.resolve('.local/playlist-search-qa');fs.mkdirSync(root,{recursive:true});
  const output=fs.mkdtempSync(path.join(root,'run-'));
  const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  const base=`http://127.0.0.1:${port}`,exe=process.argv[3];
  const args=[...(exe?[]:['-X','utf8',path.resolve('run.py')]),'--no-browser','--no-startup-scan','--port',String(port),'--data-dir',path.join(output,'数据')];
  const service=spawn(path.resolve(exe||'.venv/Scripts/python.exe'),args,{cwd:path.resolve('.'),stdio:'ignore'});
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({locale:'zh-CN',viewport:{width:1440,height:1000}});
  const page=await context.newPage(),checks=[],errors=[],plays=[];
  const pass=message=>{checks.push(message);console.log('Passed: '+message);};
  page.on('pageerror',error=>errors.push(error.message));
  try{
    await until(async()=>{assert.equal(service.exitCode,null);try{return(await fetch(base+'/api/health')).ok;}catch{return false;}});
    const all=(await(await fetch(base+'/api/play-queue')).json()).items.filter(item=>item.playback_url);
    assert.ok(all.length>=6);
    assert.ok(Object.hasOwn(all[0],'raw_title'),'Queue must include original video title');
    assert.ok(Object.hasOwn(all[0],'raw_part_title'),'Queue must include original part title');
    const fixtures=all.slice(0,6).map((clip,index)=>({...clip,display_song_title:['第一首','月亮 Café','第三首','第四首','月亮之上','<夜色> ＭＯＯＮ'][index],uploader_name:index===4?'阿见':'CLANNADOR',raw_title:index===3?'隐藏标题 古典 2026':index===0?'Fareeda 歌切':index===5?'法里達 歌切':'原始标题 '+index,raw_part_title:index===2?'独特分P名称':'分P '+index}));
    fixtures[2].display_song_title='第三首 "星星" & 月光';fixtures[2].raw_title='';
    const fixtureById=new Map(fixtures.map(item=>[item.id,item]));
    let useFullQueue=false;
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==base)return route.abort();
      if(url.pathname.startsWith('/api/auth'))return route.fulfill({json:{state:'connected',stored:true,account:{uid:'123',name:'歌单搜索测试'},message:''}});
      if(url.pathname==='/api/play-queue')return route.fulfill({json:{items:useFullQueue?all:fixtures}});
      if(/^\/api\/playlists\/\d+$/.test(url.pathname)&&route.request().method()==='GET'){
        const response=await route.fetch();if(!response.ok())return route.fulfill({response});
        const result=await response.json();
        result.items=result.items.map(item=>({...item,...fixtureById.get(item.id),playback_url:item.playback_url}));return route.fulfill({response,json:result});
      }
      if(/^\/api\/clips\/[^/]+\/play$/.test(url.pathname)){
        plays.push(decodeURIComponent(url.pathname.split('/')[3]));
        return route.fulfill({status:503,json:{detail:'测试视频已暂停'}});
      }
      return route.continue();
    });
    await page.addInitScript(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{
        if(window.__denyClipboard)throw Error('Clipboard unavailable');
        window.__copied=value;
      }}});
    });
    const backup=await(await fetch(base+'/api/backup')).json();
    const stamp='2026-01-01T00:00:00Z';
    // SQLite accepts decimal strings when restoring integer keys; converting these to Number merges the two IDs.
    const neighbors=['9007199254740992','9007199254740993'];
    for(const [i,id] of neighbors.entries()){
      backup.tables.playlists.push({id,name:'相邻歌单 '+i,created_at:stamp,updated_at:stamp});
      backup.tables.playlist_items.push({playlist_id:id,clip_id:fixtures[i].id,position:0});
    }
    const listCount=backup.tables.playlists.length;
    const restoredName='  恢复的\r\n歌单  ', restoredIds=fixtures.slice(0,2).map(item=>item.id);
    backup.tables.playlists.push({id:0,name:restoredName,created_at:stamp,updated_at:stamp});
    restoredIds.forEach((clip_id,position)=>backup.tables.playlist_items.push({playlist_id:0,clip_id,position}));
    const token=(await(await fetch(base+'/api/session')).json()).token;
    const restored=await fetch(base+'/api/restore',{method:'POST',headers:{'Content-Type':'application/json','X-Farida-Token':token},body:JSON.stringify(backup)});
    assert.ok(restored.ok,await restored.text());
    let startupReads=0;
    await page.route(base+'/api/playlists',route=>++startupReads===1
      ? route.fulfill({status:503,json:{detail:'歌单暂时无法读取'}}) : route.continue(),{times:2});
    await page.goto(base);await page.locator('#clip-rows tr').first().waitFor();
    assert.equal(startupReads,2);
    assert.equal(await page.locator('#playlist-select option').count(),backup.tables.playlists.length+1);
    pass('A temporary startup failure retries once and restores every saved playlist without reloading');
    const zeroPath='/api/playlists/0', zero=async()=>(await(await fetch(base+zeroPath)).json());
    await page.locator('#playlist-select').selectOption('0');await page.locator('#playlist-edit').click();
    const prompts=[],recordPrompt=dialog=>{prompts.push(dialog.message());return dialog.accept();};
    page.on('dialog',recordPrompt);await page.locator('#playlist-dialog .close-dialog').first().click();
    await page.locator('#playlist-dialog').waitFor({state:'hidden'});page.off('dialog',recordPrompt);
    assert.deepEqual(prompts,[],'Opening and closing an untouched restored name should not prompt');
    await page.locator('#playlist-edit').click();
    await page.locator('#playlist-items [data-item="0"][data-move="1"]').click();
    await page.locator('#playlist-save-button').click();await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    const reordered=await zero();assert.equal(reordered.name,restoredName);
    assert.deepEqual(reordered.items.map(item=>item.id),[...restoredIds].reverse());
    pass('An untouched restored name with line breaks and surrounding spaces closes cleanly and survives reordering');
    await page.locator('#playlist-edit').click();
    await page.locator('#playlist-name').fill('恢复后改名');
    const write=page.waitForRequest(req=>['PATCH','POST'].includes(req.method()) && new URL(req.url()).pathname.startsWith('/api/playlists'));
    await page.locator('#playlist-save-button').click();
    const update=await write;
    assert.equal(update.method(),'PATCH');assert.equal(new URL(update.url()).pathname,zeroPath);
    assert.equal(update.headers()['x-farida-playlist-revision'],reordered.revision);
    await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    assert.equal(await page.locator('#playlist-select').inputValue(),'0');
    const renamed=await zero();assert.equal(renamed.name,'恢复后改名');
    assert.deepEqual(renamed.items.map(item=>item.id),[...restoredIds].reverse());
    await page.locator('#playlist-edit').press('Enter');
    await page.locator('#playlist-dialog').waitFor();
    assert.equal(await page.locator('#playlist-dialog-title').textContent(),'编辑歌单');
    const removing=page.waitForRequest(req=>req.method()==='DELETE');
    page.once('dialog',dialog=>dialog.accept());await page.locator('#playlist-delete').click();
    const deletion=await removing;assert.equal(new URL(deletion.url()).pathname,zeroPath);
    assert.equal(deletion.headers()['x-farida-playlist-revision'],renamed.revision);
    await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    assert.ok(await page.locator('#playlist-select').evaluate(el=>document.activeElement===el),'Deleting the edited playlist returns focus to the chooser');
    assert.equal((await fetch(base+zeroPath)).status,404);
    assert.equal((await(await fetch(base+'/api/playlists')).json()).items.length,listCount);
    pass('Restored playlist ID zero can be renamed and deleted in place, using the current revision for both changes');
    const chooser=page.locator('#playlist-select'),playlistDialog=page.locator('#playlist-dialog');
    async function openNeighbor(index){
      await chooser.selectOption({label:'相邻歌单 '+index+' (1)'});await page.locator('#playlist-edit').click();
      await playlistDialog.waitFor();
      assert.equal(await page.locator('#playlist-name').inputValue(),'相邻歌单 '+index);
      assert.equal(await playlistDialog.locator('[data-remove]').getAttribute('aria-label'),'移除 '+fixtures[index].display_song_title);
    }
    await openNeighbor(1);await page.locator('#playlist-name').fill('单独改名');
    await page.locator('#playlist-save-button').click();await playlistDialog.waitFor({state:'hidden'});
    assert.equal(await chooser.inputValue(),neighbors[1]);
    await page.locator('#playlist-edit').click();await playlistDialog.waitFor();
    assert.equal(await page.locator('#playlist-name').inputValue(),'单独改名');
    page.once('dialog',dialog=>dialog.accept());await page.locator('#playlist-delete').click();
    await playlistDialog.waitFor({state:'hidden'});
    assert.equal((await fetch(base+'/api/playlists/'+neighbors[1])).status,404);
    await openNeighbor(0);await playlistDialog.locator('.close-dialog').first().click();
    pass('Adjacent restored 64-bit playlist IDs open their own songs; renaming and deleting one preserve the other');
    const heldReads=new Map(), heldURL=url=>heldReads.has(url.href);
    await page.route(heldURL,async route=>{
      const gate=heldReads.get(route.request().url()), saved=await route.fetch();
      await gate;await route.fulfill({response:saved});
    });
    async function holdRead(url,button) {
      let release;
      heldReads.set(url,new Promise(resolve=>{release=resolve;}));
      await Promise.all([page.waitForRequest(url),button.click()]);
      return async()=>{
        const response=page.waitForResponse(url);release();await (await response).finished();
        heldReads.delete(url);await page.evaluate(()=>new Promise(requestAnimationFrame));
      };
    }
    const editURL=base+'/api/playlists/'+await chooser.inputValue(), editButton=page.locator('#playlist-edit');
    const detailButton=page.locator('#clip-rows [data-detail]').first(), details=page.locator('#detail-dialog');
    const detailURL=base+'/api/clips/'+encodeURIComponent(await detailButton.getAttribute('data-detail'));
    const note=page.locator('#annotation-form [name=notes]');
    async function expandWithEnter(summary){
      await summary.waitFor();await summary.focus();
      await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.up('Enter');
      assert.ok(await summary.evaluate(el=>el.parentElement.open && el===document.activeElement));
    }
    let finishEdit=await holdRead(editURL,editButton);
    await detailButton.click();
    await expandWithEnter(details.getByText('修改歌名、分组与备注',{exact:true}));
    await note.fill('片段备注');await finishEdit();
    await page.keyboard.insertText('继续编辑');
    assert.equal(await note.inputValue(),'片段备注继续编辑');assert.equal(await playlistDialog.isVisible(),false);
    page.once('dialog',d=>d.accept());await page.keyboard.press('Escape');
    finishEdit=await holdRead(editURL,editButton);
    await page.locator('nav [data-view=sources]').click();
    await page.locator('nav [data-view=catalog]').click();await finishEdit();
    assert.equal(await playlistDialog.isVisible(),false);
    await openNeighbor(0);await playlistDialog.locator('.close-dialog').first().click();
    pass('A delayed playlist edit preserves typing in song Details and stays closed after navigating away and back');
    let finishDetail=await holdRead(detailURL,detailButton);
    finishEdit=await holdRead(editURL,editButton);
    await finishDetail();assert.equal(await details.isVisible(),false);
    await finishEdit();assert.equal(await playlistDialog.isVisible(),true);
    assert.equal(await page.locator('#playlist-name').inputValue(),'相邻歌单 0');
    await playlistDialog.locator('.close-dialog').first().click();
    finishDetail=await holdRead(detailURL,detailButton);
    await page.locator('#playlist-new').click();await playlistDialog.waitFor();
    await page.keyboard.press('Escape');await playlistDialog.waitFor({state:'hidden'});
    await finishDetail();assert.equal(await details.isVisible(),false);
    pass('A delayed Details reply yields to a newer playlist edit and stays closed after a new playlist is dismissed');
    await page.locator('#play-all').click();await until(()=>plays.length===1);
    assert.equal(await page.locator('#player-queue button').count(),6);
    async function checkComposition(inputSelector, listSelector) {
      await page.locator(inputSelector).waitFor({state:'visible'});
      await page.locator(inputSelector).focus();
      const actual=await page.locator(inputSelector).evaluate((input,listSelector)=>{
        const list=document.querySelector(listSelector), first=list.firstElementChild;
        input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
        for(const value of ['f','fa','fali']){
          input.value=value;
          input.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true}));
        }
        const unchanged=list.firstElementChild===first;
        const enter=new KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true,cancelable:true});
        input.dispatchEvent(enter);
        input.value='法里达';
        input.dispatchEvent(new CompositionEvent('compositionend',{data:'法里达',bubbles:true}));
        const committed=list.firstElementChild;
        input.dispatchEvent(new InputEvent('input',{bubbles:true}));
        const afterCommit=list.firstElementChild===committed;
        input.value='Farida';
        input.dispatchEvent(new InputEvent('input',{bubbles:true}));
        const count=document.querySelector(listSelector==='#player-queue'?'#player-queue-count':'#playlist-item-count');
        const label=count.firstChild;
        input.value='Farida  Ｆａｒｅｅｄａ　法里達';
        input.dispatchEvent(new InputEvent('input',{bubbles:true}));
        input.value='Farida 歌切';
        input.dispatchEvent(new InputEvent('input',{bubbles:true}));
        return [unchanged,enter.defaultPrevented,list.children.length,afterCommit,list.firstElementChild===committed,count.firstChild===label];
      },listSelector);
      assert.deepEqual(actual,[true,false,2,true,true,true]);
    }
    await checkComposition('#player-queue-search','#player-queue');
    for(const query of ['Ｆａｒｅｅｄａ','Farida','法里達']){
      await page.locator('#player-queue-search').fill(query);
      assert.deepEqual(await page.locator('#player-queue button').evaluateAll(rows=>rows.map(row=>row.dataset.queueIndex)),['0','5']);
    }
    const firstQueueMatch=await page.locator('#player-queue button').first().elementHandle();
    await page.locator('#player-queue-search').fill('歌切');
    assert.ok(await firstQueueMatch.evaluate(button=>button.isConnected));
    await page.locator('#player-queue-search').fill('月亮');
    assert.equal(await page.locator('#player-queue button').count(),2);
    assert.equal(await page.locator('#player-queue-count').textContent(),'2 / 6 首');
    assert.deepEqual(await page.locator('#player-queue button').evaluateAll(rows=>rows.map(row=>row.dataset.queueIndex)),['1','4']);
    pass('Different queries keep the same queue rows only when the matching songs agree, even with equal counts');
    const narrowSearch=index=>[
      ['亮之',[index]],['月亮之上',[index]],['阿见 月亮之上',[index]],['CLANNADOR 阿见 月亮之上',[]],
      ['月亮 阿',[index]],['月亮 分Ｐ 阿',[index]],['阿见 分Ｐ 月亮',[index]],
      ['分Ｐ 月亮 阿见',[index]],['分Ｐ 月亮 见 阿见',[index]],['分Ｐ １ 月亮 阿见',[]],
      ['阿见 １ 月亮',[]],['阿见 ４ 月亮',[index]],
      ['月亮之',[index]],['月亮之 阿',[index]],['月亮之 阿月',[]],['月亮之 阿月光',[]],
      ['月亮之 阿见',[index]],['月亮之 阿见 分Ｐ ４',[index]],['月亮之 阿见 分Ｐ ４０',[]]
    ];
    for (const [query,expected] of [
      ...narrowSearch('4'),['CLANNADOR',['0','1','2','3','5']],
      ['CLANNADOR 歌',['0','5']],['CLANNADOR 歌切',['0','5']],
      ['分Ｐ',['0','1','2','3','4','5']],['分',['0','1','2','3','4','5']],
      ['分Ｐ 月亮',['1','4']],['月亮',['1','4']]
    ]) {
      await page.locator('#player-queue-search').fill(query);
      assert.equal(await page.locator('#player-queue-count').textContent(),expected.length+' / 6 首');
      assert.deepEqual(await page.locator('#player-queue button').evaluateAll(rows=>rows.map(row=>row.dataset.queueIndex)),expected);
    }
    pass('Extending and shortening queue searches preserves original song positions and restores hidden matches');
    const focusedQueueIndex=()=>page.evaluate(()=>document.activeElement.dataset.queueIndex);
    await page.locator('#player-queue-clear').focus();await page.keyboard.press('Tab');
    assert.equal(await focusedQueueIndex(),'1');
    await page.keyboard.press('ArrowDown');assert.equal(await focusedQueueIndex(),'4');
    await page.keyboard.press('Home');assert.equal(await focusedQueueIndex(),'1');
    await page.keyboard.press('End');assert.equal(await focusedQueueIndex(),'4');
    await page.keyboard.press('ArrowUp');assert.equal(await focusedQueueIndex(),'1');
    assert.equal(plays.length,1);
    await page.keyboard.down('Enter');await until(()=>plays.at(-1)===fixtures[1].id);
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    await page.locator('#player-retry').waitFor();
    assert.deepEqual(plays.slice(1),[fixtures[1].id],'Holding Enter should request the focused song once');
    assert.equal(await focusedQueueIndex(),'1');
    await page.keyboard.press('Enter');await page.locator('#player-retry').waitFor();
    assert.deepEqual(plays.slice(1),[fixtures[1].id,fixtures[1].id]);
    pass('Holding Enter on a filtered queue song makes one request and a fresh press retries it');
    assert.equal(await page.locator('#player-queue [aria-current]').getAttribute('data-queue-index'),'1');
    pass('Arrow keys, Home and End browse filtered songs by original index; Enter alone starts the focused song');
    await page.locator('#player-queue-search').fill('clannador ＣＡＦＥ́');
    assert.equal(await page.locator('#player-queue button').count(),1);
    assert.equal(await page.locator('#player-queue button').getAttribute('data-queue-index'),'1');
    await page.locator('#player-queue-search').fill('moon');
    assert.equal(await page.locator('#player-queue b').textContent(),'<夜色> ＭＯＯＮ');
    await page.locator('#player-queue-search').fill('独特分P');
    assert.equal(await page.locator('#player-queue button').getAttribute('data-queue-index'),'2');
    await page.locator('#player-queue-search').fill('古典');
    await page.locator('#player-queue button').click();await until(()=>plays.at(-1)===fixtures[3].id);
    assert.equal(await page.locator('#player-position').textContent(),'4 / 6');
    await page.locator('#player-compact').click();await page.locator('#player-compact').click();
    assert.equal(await page.locator('#player-queue [aria-current]').getAttribute('data-queue-index'),'3');
    await page.locator('#player-next').click();await until(()=>plays.at(-1)===fixtures[4].id);
    assert.equal(await page.locator('#player-position').textContent(),'5 / 6');
    assert.equal(await page.locator('#player-queue button').count(),1);
    assert.equal(await page.locator('#player-queue [aria-current]').count(),0);
    pass('A filtered queue restores the current song after expansion and clears its highlight when the next song is hidden by search');
    await page.locator('#player-queue-search').fill('不存在的歌曲');
    assert.equal(await page.locator('#player-queue-count').textContent(),'0 / 6 首');
    assert.match(await page.locator('#player-queue').textContent(),/没有匹配/);
    await page.locator('#player-queue-clear').click();
    assert.equal(await page.locator('#player-queue button').count(),6);
    assert.equal(await page.locator('#player-queue [aria-current]').getAttribute('data-queue-index'),'4');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'player-queue-search');
    pass('Queue search handles Chinese, uploader, original video/part titles, Unicode width/case and empty results while preserving real playback indexes');
    const editor=page.locator('#playlist-dialog'),nameInput=page.locator('#playlist-name');
    const listMethods=[];
    const trackList=req=>{if(/^\/api\/playlists(?:\/\d+)?$/.test(new URL(req.url()).pathname))listMethods.push(req.method());};
    page.on('request',trackList);
    await page.locator('#player-queue-search').fill('月亮');
    const saveQueue=page.locator('#player-save');
    await saveQueue.focus();await page.keyboard.down('Enter');
    assert.ok(await nameInput.evaluate(el=>el===document.activeElement && !!el.value));
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.ok(await page.locator('#playlist-save-button').isEnabled(),'Holding Enter must not submit the suggested name');
    assert.deepEqual(listMethods,[]);
    assert.equal(await page.locator('#playlist-items li').count(),6);
    for (const index of [2,5]) {
      const row=page.locator('#playlist-items li').nth(index),title=fixtures[index].display_song_title;
      assert.equal(await row.locator('b').evaluate(el=>el.firstChild.textContent),title);
      assert.equal(await row.locator('b').getAttribute('title'),fixtures[index].raw_title||title);
      assert.deepEqual(await row.locator('button').evaluateAll(buttons=>buttons.map(b=>b.getAttribute('aria-label'))),
        ['拖动调整 '+title+' 的顺序','上移 '+title,'下移 '+title,'移除 '+title]);
    }
    pass('Playlist titles with quotes, ampersands and angle brackets appear unchanged in text, tooltips and button labels');
    const visibleIndexes=()=>editor.locator('[data-remove]').evaluateAll(rows=>rows.map(el=>el.dataset.remove));
    const unicodeName='曲'.repeat(78)+'𠮷🎵';
    const nameError=page.locator('#playlist-name-error');
    await nameInput.fill('   ');await page.locator('#playlist-save-button').click();
    assert.match(await editor.innerText(),/请输入歌单名称/);
    await nameInput.fill('新歌单');assert.doesNotMatch(await editor.innerText(),/请输入歌单名称/);
    await nameInput.fill('');await page.keyboard.insertText(unicodeName);
    assert.equal(await nameInput.inputValue(),unicodeName);
    await page.keyboard.insertText('春');await page.locator('#playlist-save-button').click();
    assert.equal(await editor.isVisible(),true);
    assert.match(await nameError.innerText(),/80/);
    await nameInput.press('End');await page.keyboard.insertText('夏');
    await nameInput.press('End');await nameInput.press('Backspace');
    assert.match(await nameError.innerText(),/80/);
    assert.equal(await nameInput.inputValue(),unicodeName+'春');
    assert.deepEqual(listMethods,[]);
    await nameInput.press('Backspace');assert.equal(await nameError.textContent(),'');
    await page.keyboard.down('Enter');await editor.waitFor({state:'hidden'});
    assert.ok(await saveQueue.evaluate(el=>el===document.activeElement));
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.ok(await editor.isHidden(),'Holding Enter after saving must not reopen the editor');
    page.off('request',trackList);
    assert.deepEqual(listMethods.filter(method=>method!=='GET'),['POST']);
    pass('Holding Enter on Save as Playlist opens the draft and a fresh press saves it exactly once');
    const savedId=await page.locator('#playlist-select').inputValue();
    let saved=await(await fetch(base+'/api/playlists/'+savedId)).json();
    assert.deepEqual(saved.items.map(item=>item.id),fixtures.map(item=>item.id));
    const archived=spawnSync(path.resolve('.venv/Scripts/python.exe'),['-c',
      'import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute("UPDATE parts SET active=0 WHERE id=?",(sys.argv[2],)); db.commit(); db.close()',
      path.join(output,'数据','catalog.sqlite3'),fixtures[2].id],{encoding:'utf8',windowsHide:true});
    assert.equal(archived.status,0,archived.stderr);
    fixtureById.set(fixtures[0].id,{...fixtures[0],raw_part_title:'已更新的分P'});
    await page.locator('#playlist-edit').click();await editor.waitFor();
    assert.equal(await nameInput.inputValue(),unicodeName);
    pass('Playlist names accept 80 Unicode characters and reject 81 locally while keeping the draft; the corrected name saves and reopens intact');
    await page.locator('#playlist-search').fill('已更新的分P');
    assert.match(await page.locator('#playlist-item-count').textContent(),/^1 \/ 6 首/);
    assert.equal(await page.locator('#playlist-items [data-item="0"][data-move="1"]').count(),1);
    fixtureById.set(fixtures[0].id,fixtures[0]);
    pass('A freshly loaded playlist can find changed metadata on a clip already searched in the queue');
    await checkComposition('#playlist-search','#playlist-items');
    pass('Chinese IME keeps both lists stable until confirmation and searches all performer spellings after one redraw');
    pass('Refining a queue or playlist search with the same two matches leaves the live count untouched');
    await page.locator('#playlist-search').fill('月亮');
    assert.equal(await page.locator('#playlist-items li').count(),2);
    assert.match(await page.locator('#playlist-item-count').textContent(),/^2 \/ 6 首/);
    await page.locator('#playlist-search').press('Enter');
    assert.equal(await page.locator('#playlist-dialog').isVisible(),true);
    await page.locator('#playlist-items [data-item="4"][data-move="-1"]').click();
    assert.equal(await page.locator('#playlist-items [data-item="3"][data-move="-1"]').count(),1);
    assert.equal(await page.evaluate(()=>document.activeElement.matches('[data-item="3"][data-move="-1"]')),true);
    await page.locator('#playlist-search').fill('月亮 分P');
    assert.deepEqual(await visibleIndexes(),['1','3'],'After moving a song, recheck earlier terms even if the new word matches every row');
    await page.locator('#playlist-search').fill('月亮之');
    assert.deepEqual(await visibleIndexes(),['3']);
    await page.locator('#playlist-search').fill('月亮');
    await page.locator('#playlist-items [data-remove="1"]').click();
    assert.equal(await page.evaluate(()=>document.activeElement.matches('[data-remove="2"]')),true);
    assert.match(await page.locator('#playlist-item-count').textContent(),/^1 \/ 5 首/);
    for(const [query,expected] of [...narrowSearch('2'),['月亮',['2']]]){
      await page.locator('#playlist-search').fill(query);
      assert.deepEqual(await visibleIndexes(),expected);
    }
    pass('Extending and shortening a playlist search follows a moved song after another match is removed');
    const links=[fixtures[0],fixtures[4],fixtures[3],fixtures[5]].map(item=>item.playback_url).join('\n');
    const copyButton=page.locator('#playlist-copy-links');
    let copyRequests=0;
    page.on('request',request=>{if(new URL(request.url()).pathname==='/api/playlists/copy-links')copyRequests++;});
    await copyButton.focus();await page.keyboard.down('Enter');
    await until(async()=>await page.evaluate(()=>window.__copied)===links);
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    await until(()=>copyButton.isEnabled());
    assert.equal(copyRequests,1,'Holding Enter must request playlist links only once');
    assert.match(await page.locator('#playlist-copy-status').textContent(),/已复制 4 个链接，跳过 1 个/);
    await page.evaluate(()=>window.__denyClipboard=true);await page.keyboard.press('Enter');
    await page.locator('#playlist-copy-text').waitFor();
    assert.equal(copyRequests,2);
    pass('Holding Enter copies playlist links once and a fresh press requests them again');
    assert.equal(await page.locator('#playlist-copy-text').inputValue(),links);
    assert.equal(await page.locator('#playlist-copy-text').isVisible(),true);
    assert.match(await page.locator('#playlist-copy-status').textContent(),/手动复制以下 4 个链接/);
    const copyText=page.locator('#playlist-copy-text');
    assert.ok(await copyText.evaluate(el=>document.activeElement===el && el.selectionStart===0 && el.selectionEnd===el.value.length));
    const finishCopy=await holdRead(base+'/api/playlists/copy-links',page.locator('#playlist-copy-links'));
    await nameInput.focus();await nameInput.evaluate(el=>el.setSelectionRange(1,1));
    await finishCopy();await page.unroute(heldURL);await copyText.waitFor();
    assert.ok(await nameInput.evaluate(el=>document.activeElement===el && el.selectionStart===1 && el.selectionEnd===1));
    assert.equal(await copyText.inputValue(),links);
    await page.evaluate(()=>window.__denyClipboard=false);
    pass('Copy includes all playable links in unsaved order, skips inaccessible clips, and supports a multiline fallback');
    await page.locator('#playlist-search-clear').click();
    assert.equal(await page.locator('#playlist-items li').count(),5);
    await page.locator('#playlist-search').fill('古典');
    assert.equal(await page.locator('#playlist-items li').count(),1);
    assert.equal(await page.locator('#playlist-copy-text').isVisible(),true);
    assert.equal(await page.locator('#playlist-copy-text').inputValue(),links);
    await page.locator('#playlist-items [data-move="-1"]').click();
    assert.equal(await page.locator('#playlist-copy-text').isHidden(),true);
    await page.locator('#playlist-items [data-move="1"]').click();
    await page.locator('#playlist-search').press('Escape');
    assert.equal(await page.locator('#playlist-search').inputValue(),'');
    assert.equal(await page.locator('#playlist-dialog').isVisible(),true);
    await page.locator('#playlist-search').fill('不存在');
    assert.match(await page.locator('#playlist-items').textContent(),/没有匹配/);
    await page.locator('#playlist-save-button').click();await page.locator('#playlist-dialog').waitFor({state:'hidden'});
    saved=await(await fetch(base+'/api/playlists/'+savedId)).json();
    assert.deepEqual(saved.items.map(item=>item.id),[fixtures[0],fixtures[2],fixtures[4],fixtures[3],fixtures[5]].map(item=>item.id));
    pass('Saving a filtered queue keeps every song; filtered editor move/remove/save act on original order and preserve hidden songs');
    await page.locator('#playlist-edit').click();await page.locator('#playlist-dialog').waitFor({state:'visible'});assert.equal(await page.locator('#playlist-search').inputValue(),'');
    assert.equal(await page.locator('#playlist-items li').count(),5);
    await page.locator('#playlist-dialog .close-dialog').first().click();
    await page.locator('#playlist-new').click();
    assert.match(await page.locator('#playlist-items').textContent(),/勾选歌曲/);
    assert.equal(await page.locator('#playlist-copy-links').isDisabled(),true);
    await page.locator('#playlist-search').fill('任意');
    assert.match(await page.locator('#playlist-item-count').textContent(),/^0 \/ 0 首/);
    await page.keyboard.down('Escape');await page.keyboard.down('Escape');await page.keyboard.up('Escape');
    assert.equal(await page.locator('#playlist-search').inputValue(),'');
    assert.ok(await playlistDialog.isVisible(),'Holding Escape to clear search should leave the editor open');
    await page.keyboard.press('Escape');await playlistDialog.waitFor({state:'hidden'});
    const previousPlays=plays.length;await page.locator('#play-all').click();await until(()=>plays.length>previousPlays);
    assert.equal(await page.locator('#player-queue-search').inputValue(),'');
    assert.equal(await page.locator('#player-queue button').count(),6);
    pass('Opening another playlist or starting another queue resets its search; search Enter never submits the editor and Escape clears without closing');
    await page.screenshot({path:path.join(output,'search-desktop.png'),fullPage:false});
    await page.setViewportSize({width:390,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.locator('#player-queue-search').fill('月亮');
    await page.screenshot({path:path.join(output,'search-mobile.png'),fullPage:false});
    await page.locator('#playlist-edit').click();await page.locator('#playlist-search').fill('月亮');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.ok(await page.locator('#playlist-search').isVisible());
    await page.screenshot({path:path.join(output,'editor-mobile.png'),fullPage:false});
    assert.deepEqual(errors,[]);pass('Queue and editor search fit 390px mobile width without JavaScript errors');
    const originalName = await nameInput.inputValue();
    const unloadGuarded = () => page.evaluate(() => {
      const event = new Event('beforeunload', {cancelable:true});
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(await unloadGuarded(),false);
    await page.locator('#playlist-search-clear').click();
    await editor.locator('[data-item="0"][data-move="1"]').click();
    assert.equal(await unloadGuarded(),true);
    await editor.locator('[data-item="1"][data-move="-1"]').click();
    assert.equal(await unloadGuarded(),false);
    await nameInput.fill(originalName+'草稿');
    function respond(type, accept) {
      const seen = page.waitForEvent('dialog');
      page.once('dialog', dialog => accept ? dialog.accept() : dialog.dismiss());
      return seen.then(dialog => assert.equal(dialog.type(),type));
    }
    const close = editor.locator('.close-dialog');
    await Promise.all([respond('confirm',false),close.first().click()]);
    await Promise.all([respond('confirm',false),nameInput.press('Escape')]);
    await Promise.all([respond('beforeunload',false),page.evaluate(() => {setTimeout(()=>location.reload(),0);})]);
    assert.equal(await nameInput.inputValue(),originalName+'草稿');
    await Promise.all([respond('confirm',true),close.last().click()]);
    await editor.waitFor({state:'hidden'});
    assert.equal(await unloadGuarded(),false);
    assert.equal((await(await fetch(base+'/api/playlists/'+savedId)).json()).name,originalName);
    pass('Changed playlist name/order guards close and reload; search and undo-to-original stay clean, and explicit discard preserves the stored playlist');

    await page.locator('#playlist-edit').click();await editor.waitFor({state:'visible'});
    const target = url => url.pathname==='/api/playlists/'+savedId;
    const saveAction=page.locator('#playlist-save-button');
    await nameInput.fill('第一版');
    for (const moveFocus of [true,false]) {
      const message=moveFocus?'写入失败，请稍后重试':'暂时无法保存';
      let attempts=0;
      const failSave=async route=>{
        attempts++;
        if(moveFocus)await nameInput.focus();
        await route.fulfill({status:503,json:{detail:message}});
      };
      await page.route(target,failSave);
      await saveAction.focus();await page.keyboard.down('Enter');
      await page.locator('#playlist-error').filter({hasText:message}).waitFor();
      await page.keyboard.down('Enter');await page.keyboard.up('Enter');
      assert.equal(await nameInput.inputValue(),'第一版');
      assert.equal(await (moveFocus?nameInput:saveAction).evaluate(el=>el===document.activeElement),true);
      await page.unroute(target,failSave);
      assert.equal(attempts,1,'Holding Enter must not retry a failed save');
    }
    let releaseSave, announceSave;
    const hold = new Promise(resolve=>{releaseSave=resolve;});
    const submitted = new Promise(resolve=>{announceSave=resolve;});
    await page.route(target, async route=>{
      if(route.request().method()==='PATCH'){
        assert.equal(new URL(route.request().url()).searchParams.get('summary'),'true');
        assert.deepEqual(route.request().postDataJSON(),{name:'第一版'});
        announceSave();await hold;
      }
      await route.continue();
    });
    try {
      await page.keyboard.press('Enter');await submitted;
      assert.equal(await page.locator('#playlist-add-results').isDisabled(),true);
      await nameInput.fill(originalName);
      assert.equal(await unloadGuarded(),true,'The submitted rename can still replace the original name');
      await Promise.all([respond('beforeunload',false),page.evaluate(()=>setTimeout(()=>location.reload(),0))]);
      assert.equal(await nameInput.inputValue(),originalName);
      await nameInput.fill('第二版');
    } finally {releaseSave();}
    await page.waitForFunction(()=>!document.querySelector('#playlist-save-button').disabled);
    await page.unroute(target);
    assert.equal(await editor.isVisible(),true);
    assert.equal(await unloadGuarded(),true);
    assert.equal((await(await fetch(base+'/api/playlists/'+savedId)).json()).name,'第一版');
    pass('A failed save keeps the draft and focus, and only a fresh Enter press retries it');
    await page.locator('#playlist-save-button').click();await editor.waitFor({state:'hidden'});
    assert.equal((await(await fetch(base+'/api/playlists/'+savedId)).json()).name,'第二版');
    assert.equal(await unloadGuarded(),false);
    pass('Edits made while saving remain open for a second save; both submissions retain the same playlist ID');

    await page.locator('#playlist-new').click();
    await nameInput.fill('刷新失败前已保存');
    await page.locator('#toast').waitFor({state:'hidden'});
    listMethods.length=0;
    page.on('request',trackList);
    const listRead=url=>url.pathname==='/api/playlists' && !url.search;
    let releaseRead;
    const heldRead=new Promise(resolve=>{releaseRead=resolve;});
    await page.route(listRead,async route=>{
      await heldRead;await route.fulfill({status:503,json:{detail:'歌单列表暂时不可用'}});
    },{times:1});
    const refreshing=page.waitForRequest(req=>req.method()==='GET' && listRead(new URL(req.url())));
    try {
      await page.locator('#playlist-save-button').click();await refreshing;
      await nameInput.fill('刷新期间的新草稿');
    } finally {releaseRead();}
    await until(async()=>await page.locator('#playlist-save-button').isEnabled());
    assert.equal(await editor.isVisible(),true);
    assert.equal(await nameInput.inputValue(),'刷新期间的新草稿');
    const feedback=await page.locator('#playlist-error:visible,#toast:visible').allTextContents();
    assert.match(feedback.join(' '),/已保存|保存成功/);
    const stored=(await(await fetch(base+'/api/playlists')).json()).items;
    assert.equal(stored.filter(row=>row.name==='刷新失败前已保存').length,1);
    assert.equal(stored.some(row=>row.name==='刷新期间的新草稿'),false);
    await Promise.all([respond('confirm',true),close.first().click()]);
    await page.locator('#playlist-select option').filter({hasText:'刷新失败前已保存'}).waitFor({state:'attached'});
    assert.equal(await page.locator('#playlist-select').inputValue(),String(stored.find(row=>row.name==='刷新失败前已保存').id));
    page.off('request',trackList);
    assert.deepEqual(listMethods.filter(method=>method!=='GET'),['POST']);
    assert.ok(listMethods.filter(method=>method==='GET').length>=2);
    pass('A saved playlist survives a failed list refresh, keeps later edits open and reappears without another write');

    const deletedId=await page.locator('#playlist-select').inputValue();
    await page.locator('#playlist-edit').click();await editor.waitFor();
    listMethods.length=0;page.on('request',trackList);
    await page.route(listRead,route=>route.fulfill({status:503,json:{detail:'歌单列表暂时不可用'}}),{times:1});
    await Promise.all([
      page.waitForResponse(r=>listRead(new URL(r.url())) && r.status()===503),
      respond('confirm',true),page.locator('#playlist-delete').click()
    ]);
    page.off('request',trackList);
    await editor.waitFor({state:'hidden'});
    await page.locator('#toast').filter({hasText:'歌单已删除'}).waitFor();
    assert.deepEqual(listMethods,['DELETE','GET']);
    assert.equal(await page.locator('#playlist-select option[value="'+deletedId+'"]').count(),0);
    assert.equal(await page.locator('#playlist-select option[value="'+savedId+'"]').count(),1);
    assert.equal(await page.locator('#playlist-edit').isDisabled(),true);
    assert.equal(await page.locator('#playlist-play').isDisabled(),true);
    pass('Deleting a playlist clears the chooser and confirms success when the list refresh fails');

    const second=await context.newPage();
    second.on('pageerror',error=>errors.push(error.message));
    try {
      await second.goto(base);await second.locator('#clip-rows tr').first().waitFor();
      const detail=async id=>(await(await fetch(base+'/api/playlists/'+id)).json());
      const openEditor=async(tab,id)=>{
        await tab.locator('#playlist-select').selectOption(String(id));
        await tab.locator('#playlist-edit').click();await tab.locator('#playlist-dialog').waitFor();
      };
      const saveEditor=async tab=>{
        await tab.locator('#playlist-save-button').click();
        await tab.locator('#playlist-dialog').waitFor({state:'hidden'});
      };
      const readIds=list=>list.items.map(item=>item.id);
      const before=await detail(savedId), draftOrder=readIds(before);
      [draftOrder[0],draftOrder[1]]=[draftOrder[1],draftOrder[0]];
      await openEditor(page,savedId);await openEditor(second,savedId);
      await nameInput.fill('我保留的草稿');await editor.locator('[data-item="0"][data-move="1"]').click();
      await second.locator('#playlist-name').fill('另一个页面已保存');await second.locator('#playlist-items [data-remove="0"]').click();
      await saveEditor(second);
      await page.locator('#playlist-save-button').click();await page.locator('#playlist-save-copy').waitFor();
      assert.match(await page.locator('#playlist-error').textContent(),/本页修改已保留/);
      assert.equal(await nameInput.inputValue(),'我保留的草稿');assert.equal(await unloadGuarded(),true);
      assert.deepEqual(readIds(await detail(savedId)),readIds(before).slice(1));
      assert.ok(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth));
      await nameInput.fill(' ');await page.locator('#playlist-save-copy').click();
      assert.match(await nameError.textContent(),/请输入歌单名称/);
      await nameInput.fill('我保留的草稿');assert.equal(await nameError.textContent(),'');
      assert.match(await page.locator('#playlist-error').textContent(),/本页修改已保留/);
      assert.equal(await page.locator('#playlist-reload').isVisible(),true);
      pass('Correcting an invalid playlist name clears its warning without hiding the save conflict');
      const feedback=page.locator('#playlist-error'), conflict=await feedback.textContent();
      const addResults=page.locator('#playlist-add-results');
      await page.route('**/api/play-queue?*',r=>r.fulfill({status:503,json:{detail:'读取筛选结果失败'}}),{times:1});
      await addResults.click();
      await feedback.filter({hasText:'读取筛选结果失败'}).waitFor();
      assert.ok((await feedback.textContent()).includes(conflict));
      await page.route('**/api/play-queue?*',r=>r.fulfill({json:{items:[]}}),{times:1});
      await addResults.click();
      await until(()=>addResults.isEnabled());
      assert.equal(await feedback.textContent(),conflict);
      assert.match(await page.locator('#playlist-item-count').textContent(),/当前筛选没有匹配的歌曲/);
      pass('Adding results during a save conflict keeps recovery instructions and clears only the lookup error on retry');
      await page.locator('#playlist-save-copy').click();await editor.waitFor({state:'hidden'});
      const copyId=await page.locator('#playlist-select').inputValue();assert.notEqual(copyId,savedId);
      const copy=await detail(copyId);assert.equal(copy.name,'我保留的草稿');assert.deepEqual(readIds(copy),draftOrder);
      assert.equal((await detail(savedId)).name,'另一个页面已保存');
      pass('Two editors preserve the first saved change; the second can explicitly save its full draft as a selected new playlist with its name and song order intact');
      const peerChooser=second.locator('#playlist-select');
      await peerChooser.locator('option[value="'+copyId+'"]').waitFor({state:'attached',timeout:5000});
      assert.equal(await peerChooser.inputValue(),savedId,'A new playlist in another window must not take over the selection');

      await openEditor(page,savedId);await nameInput.fill('待放弃的草稿');await openEditor(second,savedId);
      await second.locator('#playlist-name').fill('载入这一版');await saveEditor(second);
      const deleteAction=page.locator('#playlist-delete'), reloadAction=page.locator('#playlist-reload');
      const hasFocus=locator=>locator.evaluate(el=>el===document.activeElement);
      await page.route(target,r=>r.fulfill({status:503,json:{detail:'暂时无法删除'}}),{times:1});
      await Promise.all([respond('confirm',true),deleteAction.press('Enter')]);
      await page.locator('#playlist-error').filter({hasText:'暂时无法删除'}).waitFor();
      assert.equal(await hasFocus(deleteAction),true,'Delete retains focus after a temporary failure');
      await Promise.all([respond('confirm',true),page.keyboard.press('Enter')]);
      await page.locator('#playlist-reload').waitFor();assert.equal((await detail(savedId)).name,'载入这一版');
      assert.equal(await hasFocus(page.locator('#playlist-error')),true);
      await page.route(target,r=>r.fulfill({status:503,json:{detail:'暂时无法载入'}}),{times:1});
      await reloadAction.press('Enter');
      await page.locator('#playlist-error').filter({hasText:'暂时无法载入'}).waitFor();
      assert.equal(await feedback.textContent(),conflict+' 暂时无法载入');
      assert.equal(await hasFocus(reloadAction),true,'Reload retains focus after a temporary failure');
      await Promise.all([respond('confirm',false),page.keyboard.press('Enter')]);
      await until(()=>reloadAction.isEnabled());
      assert.equal(await feedback.textContent(),conflict);
      assert.equal(await hasFocus(reloadAction),true,'Declining Reload keeps focus on the button');
      assert.equal(await nameInput.inputValue(),'待放弃的草稿');
      await Promise.all([respond('confirm',true),page.keyboard.press('Enter')]);
      await until(async()=>await nameInput.inputValue()==='载入这一版');
      assert.equal(await hasFocus(nameInput),true);
      pass('Enter retries a failed Delete or Reload and declining a reload leaves the draft and keyboard focus intact');
      assert.equal(await unloadGuarded(),false);assert.equal(await page.locator('#playlist-save-copy').isVisible(),false);
      await nameInput.fill('载入后保存');await saveEditor(page);assert.equal((await detail(savedId)).name,'载入后保存');
      await peerChooser.locator('option:checked').filter({hasText:'载入后保存'}).waitFor({state:'attached',timeout:5000});
      pass('New and renamed playlists reach the other window without changing its selection');
      pass('A stale Delete preserves the stored playlist; reloading requires explicit confirmation and adopts the current revision for the next Save');

      await openEditor(page,savedId);await openEditor(second,savedId);await nameInput.fill('已删除原件的草稿');
      second.once('dialog',dialog=>dialog.accept());await second.locator('#playlist-delete').click();
      await second.locator('#playlist-dialog').waitFor({state:'hidden'});
      await page.locator('#playlist-save-button').click();await reloadAction.waitFor();await reloadAction.press('Enter');
      await until(async()=>(await page.locator('#playlist-error').textContent()).includes('已被删除'));
      assert.equal(await page.locator('#playlist-reload').isVisible(),false);
      assert.equal(await hasFocus(page.locator('#playlist-error')),true,'A missing original directs focus to the recovery message');
      assert.equal(await nameInput.inputValue(),'已删除原件的草稿');
      await nameInput.fill('载入后保存');
      assert.equal(await unloadGuarded(),true,'Restoring the old name cannot restore a deleted playlist');
      await Promise.all([respond('confirm',false),nameInput.press('Escape')]);
      assert.equal(await editor.isVisible(),true);
      await nameInput.fill('已删除原件的草稿');
      pass('The only remaining copy of a deleted playlist stays protected after reverting its name');
      const deletedMessage=await feedback.textContent();
      await page.route(base+'/api/playlists?summary=true',r=>r.fulfill({status:503,json:{detail:'暂时无法另存'}}),{times:1});
      await page.locator('#playlist-save-copy').click();
      await feedback.filter({hasText:'暂时无法另存'}).waitFor();
      assert.equal(await feedback.textContent(),deletedMessage+' 暂时无法另存');
      await page.route(base+'/api/playlists?summary=true',async route=>{
        await nameInput.fill('另存期间的新修改');await route.continue();
      },{times:1});
      await page.locator('#playlist-save-copy').click();await saveAction.waitFor();
      const recoveredId=await page.locator('#playlist-select').inputValue();
      assert.equal((await detail(recoveredId)).name,'已删除原件的草稿');
      await openEditor(second,recoveredId);
      await second.locator('#playlist-name').fill('另一页修改的副本');await saveEditor(second);
      await saveAction.click();await page.locator('#playlist-save-copy').waitFor();
      assert.equal(await nameInput.inputValue(),'另存期间的新修改');
      assert.equal(await page.locator('#playlist-reload').isVisible(),true,'The recovered copy can be reloaded after a new conflict');
      await Promise.all([respond('confirm',true),page.locator('#playlist-reload').click()]);
      await until(async()=>await nameInput.inputValue()==='另一页修改的副本');
      assert.equal(await unloadGuarded(),false);
      pass('Edits during recovery of a deleted playlist stay open and a later conflict can reload the saved copy');

      let releaseDelete,announceDelete;
      const deleteHeld=new Promise(resolve=>{releaseDelete=resolve;}),deleteStarted=new Promise(resolve=>{announceDelete=resolve;});
      await page.route('**/api/playlists/'+recoveredId,async route=>{
        const result=await route.fetch();announceDelete();await deleteHeld;await route.fulfill({response:result});
      },{times:1});
      await Promise.all([respond('confirm',true),page.locator('#playlist-delete').click()]);await deleteStarted;
      assert.equal(await unloadGuarded(),true);
      pass('Reload warns during a pending playlist save or delete even when the draft matches the original');
      await Promise.all([respond('confirm',true),close.last().click()]);
      await page.locator('#playlist-new').click();await nameInput.fill('新的编辑器');
      assert.equal(await peerChooser.inputValue(),recoveredId);
      await second.locator('#playlist-edit').focus();
      const lateDelete=page.waitForResponse(r=>r.request().method()==='DELETE'&&r.url().endsWith('/'+recoveredId));
      releaseDelete();await (await lateDelete).finished();await page.evaluate(()=>new Promise(requestAnimationFrame));
      assert.equal(await nameInput.inputValue(),'新的编辑器');assert.equal(await editor.isVisible(),true);
      assert.equal(await page.locator('#playlist-save-copy').isVisible(),false);
      await Promise.all([respond('confirm',true),close.last().click()]);
      await until(async()=>await page.locator('#playlist-select option[value="'+recoveredId+'"]').count()===0);
      pass('A remotely deleted original can still be copied; a delayed Delete response leaves a newly opened draft intact');
      await peerChooser.locator('option[value="'+recoveredId+'"]').waitFor({state:'detached',timeout:5000});
      assert.equal(await peerChooser.inputValue(),'');
      assert.ok(await hasFocus(peerChooser));
      pass('Deleting a selected playlist in another window returns focus to the chooser');
      // Simulate a missing change notification so Edit still has to recover from a 404.
      await peerChooser.selectOption(copyId);
      assert.ok((await fetch(base+'/api/playlists/'+copyId,{method:'DELETE',headers:{'X-Farida-Token':token}})).ok);
      const search=second.locator('#search');
      await second.route(listRead,async route=>{await search.focus();await route.continue();},{times:1});
      await second.locator('#playlist-edit').press('Enter');
      await until(async()=>await second.locator('#playlist-edit').isDisabled());
      assert.ok(await hasFocus(search));
      pass('Refreshing a deleted playlist leaves focus in Search if the user moved there');
    } finally {await second.close();}
    const resolver='**/api/playlists/resolve-links';
    let lookups=0;
    page.on('request',request=>{if(new URL(request.url()).pathname==='/api/playlists/resolve-links')lookups++;});
    const savedLists=async()=>(await(await fetch(base+'/api/playlists')).json()).items;
    const addFiltered=page.locator('#playlist-add-results'), saveButton=page.locator('#playlist-save-button');
    const queueURL='**/api/play-queue?*';
    async function holdResultLookup(){
      let release,announce;
      const hold=new Promise(r=>{release=r;}),started=new Promise(r=>{announce=r;});
      await page.route(queueURL,async route=>{announce();await hold;await route.fulfill({json:{items:fixtures}});},{times:1});
      await addFiltered.click();await started;
      return release;
    }
    const beforeFiltered=(await savedLists()).length;
    await page.locator('#playlist-new').click();await nameInput.fill('完整筛选歌单');
    const finish=await holdResultLookup();
    assert.equal(await saveButton.isDisabled(),true);assert.equal(await addFiltered.isDisabled(),true);
    assert.equal(await page.locator('#playlist-import-add').isDisabled(),true);
    await page.locator('#playlist-save').evaluate(form=>form.requestSubmit());
    assert.equal(await editor.isVisible(),true);assert.equal((await savedLists()).length,beforeFiltered);
    const composingSearch=page.locator('#playlist-search'),ime=await context.newCDPSession(page);
    await composingSearch.fill('法里达');await composingSearch.evaluate(input=>input.select());
    await ime.send('Input.imeSetComposition',{text:'yueliang',selectionStart:8,selectionEnd:8});
    assert.equal(await composingSearch.inputValue(),'yueliang');
    finish();await until(async()=>await saveButton.isEnabled());
    assert.deepEqual(await visibleIndexes(),['0','5']);
    await ime.send('Input.insertText',{text:'月亮'});await ime.detach();
    assert.deepEqual(await visibleIndexes(),['1','4']);
    await composingSearch.fill('');
    assert.equal(await editor.locator('[data-remove]').count(),fixtures.length);
    pass('A playlist lookup that finishes during IME composition keeps the previous search until the new text is committed');
    await saveButton.click();await editor.waitFor({state:'hidden'});
    const filteredId=await page.locator('#playlist-select').inputValue();
    const savedIds=async()=>(await(await fetch(base+'/api/playlists/'+filteredId)).json()).items.map(i=>i.id);
    assert.deepEqual(await savedIds(),fixtures.map(i=>i.id));

    await page.locator('#playlist-edit').click();await editor.locator('[data-remove="0"]').click();
    await page.route(queueURL,r=>r.fulfill({status:503,json:{detail:'筛选结果暂时无法读取'}}),{times:1});
    await addFiltered.focus();await page.keyboard.down('Enter');
    await page.locator('#playlist-error').filter({hasText:'暂时无法读取'}).waitFor();
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.match(await page.locator('#playlist-error').textContent(),/暂时无法读取/,'Holding Enter must not retry a failed lookup');
    assert.equal(await editor.locator('[data-remove]').count(),fixtures.length-1);
    assert.equal(await saveButton.isEnabled(),true);assert.equal(await addFiltered.isEnabled(),true);
    assert.equal(await addFiltered.evaluate(button=>button===document.activeElement),true);
    await page.keyboard.press('Enter');await until(async()=>await editor.locator('[data-remove]').count()===fixtures.length);
    assert.equal(await addFiltered.evaluate(button=>button===document.activeElement),true);
    assert.equal(await page.locator('#playlist-error').textContent(),'');
    await saveButton.click();await editor.waitFor({state:'hidden'});
    assert.deepEqual(await savedIds(),[...fixtures.slice(1),fixtures[0]].map(i=>i.id));
    pass('Saving waits for filtered songs. Only a fresh Enter retries a failed lookup and adds missing songs in order');

    await page.locator('#playlist-edit').click();await editor.waitFor();
    const originalCount=await page.locator('#playlist-item-count').textContent();
    for(let attempt=0;attempt<2;attempt++){
      await addFiltered.press('Enter');await until(()=>addFiltered.isEnabled());
      assert.equal(await page.locator('#playlist-item-count').textContent(),originalCount+' · 筛选出的 6 首歌已全部在歌单中');
      assert.ok(await addFiltered.evaluate(button=>button===document.activeElement));
    }
    assert.equal(await unloadGuarded(),false);
    pass('Adding the same results reports duplicates once without changing the playlist or moving focus');
    for(const [query,visible] of [['',['0','1','2','3','4','5']],['法里达',['4','5']],['moon',['4']]]){
      await composingSearch.fill('');
      await editor.locator('[data-remove="5"]').click();
      await composingSearch.fill(query);
      const down=editor.locator('[data-item="4"][data-move="1"]');
      assert.equal(await down.isDisabled(),true);
      const deliver=await holdResultLookup();
      const remove=editor.locator('[data-remove="4"]');
      await remove.focus();deliver();
      await until(async()=>await saveButton.isEnabled());
      assert.equal(await remove.evaluate(button=>button===document.activeElement),true);
      assert.deepEqual(await visibleIndexes(),visible);
      assert.equal(await down.isEnabled(),true);
      assert.match(await page.locator('#playlist-item-count').textContent(),query?new RegExp('^'+visible.length+' / 6 '):/^6 首/);
      if(!query)assert.equal(await editor.locator('[data-item="5"][data-move="1"]').isDisabled(),true);
      if(query==='法里达'){
        await composingSearch.fill('法里达 第一');
        assert.deepEqual(await visibleIndexes(),['5'],'Extending a search should find the newly added song');
      }
    }
    await composingSearch.fill('第一首');
    await editor.locator('[data-remove="5"]').click();
    assert.ok(await editor.locator('.playlist-search-empty').isVisible());
    await addFiltered.click();await until(()=>saveButton.isEnabled());
    assert.deepEqual(await visibleIndexes(),['5']);
    assert.equal(await editor.locator('.playlist-search-empty').count(),0);
    assert.match(await page.locator('#playlist-item-count').textContent(),/^1 \/ 6 /);
    await close.last().click();
    pass('Adding songs keeps the focused row and enables moving it down even when search hides the new song');

    await page.locator('#playlist-edit').click();
    await composingSearch.fill('CLANNADOR');
    assert.deepEqual(await visibleIndexes(),['0','1','2','4','5']);
    const firstMatch=await editor.locator('[data-remove="0"]').elementHandle();
    await editor.locator('[data-remove="1"]').click();
    assert.deepEqual(await visibleIndexes(),['0','1','3','4']);
    assert.ok(await firstMatch.evaluate(button=>button.isConnected));
    assert.ok(await editor.locator('[data-remove="1"]').evaluate(button=>button===document.activeElement));
    await editor.locator('[data-remove="4"]').click();
    assert.ok(await editor.locator('[data-item="3"][data-move="1"]').isDisabled());
    await editor.locator('[data-remove="3"]').click();
    assert.ok(await editor.locator('[data-item="1"][data-move="1"]').isEnabled());
    assert.match(await page.locator('#playlist-item-count').textContent(),/^2 \/ 3 /);
    await editor.locator('[data-remove="0"]').focus();
    await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.deepEqual(await visibleIndexes(),['0'],'Holding Enter should remove only one song');
    assert.ok(await editor.locator('[data-remove="0"]').evaluate(button=>button===document.activeElement));
    await page.keyboard.press('Enter');
    assert.ok(await editor.locator('.playlist-search-empty').isVisible());
    assert.match(await page.locator('#playlist-item-count').textContent(),/^0 \/ 1 /);
    assert.ok(await composingSearch.evaluate(input=>input===document.activeElement));
    await composingSearch.press('Escape');assert.deepEqual(await visibleIndexes(),['0']);
    pass('Holding Enter removes one song and a fresh press removes the next match');
    await Promise.all([respond('confirm',true),close.last().click()]);
    pass('Filtered removal keeps earlier rows, renumbers later matches and allows moving past a hidden final song');

    await page.locator('#playlist-new').click();await nameInput.fill('放弃等待中的结果');
    const stale=await holdResultLookup();
    await Promise.all([respond('confirm',true),close.last().click()]);
    await page.locator('#playlist-new').click();await nameInput.fill('保留新草稿');
    const delivered=page.waitForResponse(queueURL);stale();await (await delivered).finished();
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    assert.equal(await nameInput.inputValue(),'保留新草稿');assert.equal(await editor.locator('[data-remove]').count(),0);
    assert.equal(await saveButton.isEnabled(),true);assert.equal(await addFiltered.isEnabled(),true);
    await Promise.all([respond('confirm',true),close.last().click()]);
    pass('Cancelling a filtered lookup leaves the next editor untouched when its delayed response arrives');
    const oldCount=(await savedLists()).length;
    const pasted=page.locator('#playlist-import-text'), importButton=page.locator('#playlist-import-add');
    const importStatus=page.locator('#playlist-import-status');
    const fillRepeated=(count,line)=>pasted.evaluate((el,{count,line})=>{
      el.value=Array(count).fill(line).join('\n');
      el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromPaste'}));
    },{count,line});
    await page.locator('#playlist-new').click();await expandWithEnter(page.locator('#playlist-import summary'));
    pass('Holding Enter opens song notes and playlist link import once and keeps the heading focused');
    const copiedLinks=links.split('\n');
    await pasted.fill(copiedLinks[0]);await pasted.press('End');await pasted.press('Enter');
    assert.equal(await pasted.inputValue(),copiedLinks[0]+'\n');
    await nameInput.fill('粘贴未提交');await page.locator('#playlist-save-button').click();
    assert.equal(await editor.isVisible(),true);
    assert.match(await importStatus.textContent(),/请先点击/);
    assert.equal((await savedLists()).length,oldCount);

    await fillRepeated(20001,'BV0000000000');await importButton.click();
    assert.match(await importStatus.textContent(),/20,000/);
    for(const line of ['x'.repeat(2049),'🎵'.repeat(2049),'🎵'.repeat(2047)+'ab']){
      await pasted.fill(line);await importButton.click();
      assert.match(await importStatus.textContent(),/2,048/);assert.equal(lookups,0);
    }
    // Mark one unrelated video in the disposable catalog unavailable for this import.
    const usedVideos=new Set([fixtures[0],fixtures[4],fixtures[3],fixtures[5]].map(clip=>clip.id.split(':')[0]));
    const unavailable=all.find(clip=>!usedVideos.has(clip.id.split(':')[0]));
    const changed=spawnSync(path.resolve('.venv/Scripts/python.exe'),['-c',
      'import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute("UPDATE videos SET availability_status=? WHERE bvid=?",(sys.argv[2],sys.argv[3])); db.commit(); db.close()',
      path.join(output,'数据','catalog.sqlite3'),'unavailable',unavailable.id.split(':')[0]],{encoding:'utf8',windowsHide:true});
    assert.equal(changed.status,0,changed.stderr);
    // A separate heading must not absorb the first link. An adjacent caption still forms one share.
    const mixed=['【歌单 https://example.com/list】','  ','',copiedLinks[0],'【'+'歌'.repeat(2045)+'🎵】',
      ...copiedLinks.slice(1),'',copiedLinks[0],'🎵'.repeat(2048),'BV0000000000',unavailable.playback_url].join('\n');
    await pasted.fill(mixed);
    assert.equal(await importStatus.textContent(),'','A corrected paste clears the old length warning');
    await importButton.focus();await page.keyboard.down('Enter');
    await until(async()=>(await importStatus.textContent()).includes('已加入 4 首'));
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.match(await importStatus.textContent(),/已加入 4 首/,'Holding Enter must not reimport a partial paste');
    assert.equal(await importButton.evaluate(button=>button===document.activeElement),true);
    assert.match(await importStatus.textContent(),/重复输入 1 行，格式无效 2 行，本机未找到 1 行，不可播放 1 行/);
    assert.equal(await pasted.inputValue(),mixed);
    assert.equal(lookups,1);assert.equal((await savedLists()).length,oldCount);
    await page.route(resolver,route=>route.fulfill({status:503,json:{detail:'链接查找失败'}}),{times:1});
    await importButton.press('Enter');
    await importStatus.filter({hasText:'链接查找失败'}).waitFor();
    assert.equal(lookups,2);
    pass('Holding Enter imports pasted links once, preserves the counts and allows a fresh press to retry');
    await saveButton.click();
    assert.match(await importStatus.textContent(),/请先点击/);
    assert.equal(await importButton.evaluate(el=>el===document.activeElement),true);
    assert.equal(await pasted.inputValue(),mixed);
    assert.equal(await editor.locator('[data-remove]').count(),4);
    assert.equal((await savedLists()).length,oldCount);
    pass('A failed retry of a partial link import keeps Save from discarding the paste and the songs already added');
    await page.evaluate(()=>window.__copied=null);await page.locator('#playlist-copy-links').click();
    await until(async()=>await page.evaluate(()=>window.__copied)===links);
    await pasted.fill(copiedLinks.slice(0,2).join('\u2028')+'\u2029'+copiedLinks.slice(2).join('\u0085'));
    assert.equal(await importStatus.textContent(),'','A new paste clears the previous import counts');
    assert.equal(lookups,2);
    await importButton.click();
    await until(async()=>(await importStatus.textContent()).includes('已加入 0 首，歌单已有 4 首'));
    assert.equal(await pasted.inputValue(),'');assert.equal(await page.locator('#playlist-items li').count(),4);
    pass('Unicode line and paragraph breaks keep pasted playlist links on separate rows');
    assert.equal(lookups,3);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await fillRepeated(20000,copiedLinks[0]);await importButton.click();
    await until(async()=>(await importStatus.textContent()).includes('歌单已有 1 首，重复输入 19999 行'));
    assert.equal(lookups,4);assert.equal(await pasted.inputValue(),'');
    await nameInput.fill('链接导入测试');await page.locator('#playlist-save-button').click();await editor.waitFor({state:'hidden'});
    const pastedId=await page.locator('#playlist-select').inputValue();
    const imported=await(await fetch(base+'/api/playlists/'+pastedId)).json();
    assert.deepEqual(imported.items.map(item=>item.id),[fixtures[0],fixtures[4],fixtures[3],fixtures[5]].map(item=>item.id));
    pass('Copied links round-trip in order through one local lookup per paste; unavailable, invalid, missing, duplicate and already-present lines are counted up to 20,000 lines; only Save writes a playlist');

    const beforeLookup=lookups;
    let releaseLookup, lookupStarted;
    const pendingLookup=new Promise(resolve=>{lookupStarted=resolve;});
    const blockLookup=new Promise(resolve=>{releaseLookup=resolve;});
    await page.route(resolver,async route=>{lookupStarted();await blockLookup;await route.continue();},{times:1});
    await page.locator('#playlist-new').click();await page.locator('#playlist-import summary').click();
    await pasted.fill(links);await importButton.press('Enter');await pendingLookup;
    assert.equal(await importButton.isDisabled(),true);
    assert.equal(await importButton.evaluate(button=>button===document.activeElement),true);
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#playlist-save-button').isDisabled(),true);
    await Promise.all([respond('confirm',true),close.last().click()]);
    await page.locator('#playlist-new').click();await page.locator('#playlist-import summary').click();
    await pasted.fill('新草稿');const lateResponse=page.waitForResponse(resolver);
    releaseLookup();await (await lateResponse).finished();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)));
    assert.equal(lookups,beforeLookup+1,'Repeated Enter during an import must not start a second lookup');
    assert.equal(await pasted.inputValue(),'新草稿');assert.equal(await importStatus.textContent(),'');
    assert.equal(await page.locator('#playlist-items [data-remove]').count(),0);
    assert.equal(await page.locator('#playlist-save-button').isDisabled(),false);
    await Promise.all([respond('confirm',true),close.last().click()]);
    pass('Closing during a lookup guards the draft; late results leave a newly opened editor untouched');
    const sharedTitle='𠮷'.repeat(499);
    all[2].display_song_title=sharedTitle+'🎵';
    all[3].display_song_title=sharedTitle+'🎶';
    async function searchFullTitle(input,rows,attribute) {
      await input.focus();await page.keyboard.insertText(all[2].display_song_title);
      assert.equal(Array.from(await input.inputValue()).length,500);
      assert.equal(await rows.count(),1);
      assert.equal(await rows.getAttribute(attribute),'2');
      await input.press('Escape');
    }
    for(const item of all)item.uploader_name='测试歌手甲';
    all.at(-2).uploader_name='测试歌手乙';
    useFullQueue=true;
    await page.locator('#play-all').click();await until(async()=>await page.locator('#player-queue button').count()===all.length);
    assert.ok(all.length>=1000);
    await searchFullTitle(page.locator('#player-queue-search'),page.locator('#player-queue button'),'data-queue-index');
    assert.equal(await page.locator('#player-queue button[tabindex="0"]').count(),1);
    await page.locator('#player-queue-search').focus();await page.keyboard.press('Tab');
    assert.equal(await focusedQueueIndex(),'0');
    await page.keyboard.press('End');assert.equal(await focusedQueueIndex(),String(all.length-1));
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.closest('.player-controls')!==null),true);
    await page.keyboard.press('Shift+Tab');assert.equal(await focusedQueueIndex(),String(all.length-1));
    await page.keyboard.press('Space');await until(()=>plays.at(-1)===all[all.length-1].id);
    assert.equal(await page.locator('#player-position').textContent(),all.length+' / '+all.length);
    await page.locator('#player-queue-search').fill('no-match-for-keyboard-test-1234');
    assert.equal(await page.locator('#player-queue button').count(),0);
    pass('The full '+all.length+'-song queue uses one tab stop, Shift+Tab returns to the browsed song, and Space plays it');
    await page.locator('#player-queue-search').press('Escape');
    const queue=page.locator('#player-queue'),draftRows=page.locator('#playlist-items');
    const currentVisible=()=>queue.evaluate(list=>{
      const bounds=list.getBoundingClientRect(), current=list.querySelector('[aria-current]').getBoundingClientRect();
      return current.top>=bounds.top && current.bottom<=bounds.bottom;
    });
    assert.ok(await currentVisible(),'Clearing search should reveal the playing song');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'player-queue-search');
    pass('Clearing a queue search reveals the current song without taking focus from search');
    const queueSearch=page.locator('#player-queue-search');
    await queueSearch.fill('测试歌手甲');
    assert.equal(await queue.locator('button').count(),all.length-1);
    await page.locator('#player-prev').click();await until(()=>plays.at(-1)===all.at(-2).id);
    assert.equal(await queue.locator('[aria-current]').count(),0);
    await page.locator('#player-next').click();await until(()=>plays.at(-1)===all.at(-1).id);
    assert.equal(await queue.locator('[aria-current]').getAttribute('data-queue-index'),String(all.length-1));
    pass('The final song regains the highlight after playing a hidden neighbor in a long filtered queue');
    await queueSearch.fill('测试歌手');
    assert.equal(await queue.locator('button').count(),all.length);
    const playingRow=await queue.locator('[aria-current]').elementHandle();
    await queue.evaluate(list=>list.scrollTop=0);
    await queueSearch.fill('测试歌手 ');
    assert.equal(await currentVisible(),false,'Equivalent edits should preserve the scroll position');
    await queueSearch.press('Escape');
    assert.ok(await currentVisible(),'Clearing a search that matched every song should reveal the playing song');
    assert.ok(await playingRow.evaluate(button=>button.isConnected));
    assert.ok(await queueSearch.evaluate(input=>input===document.activeElement));
    pass('Clearing a search that matches the whole queue reveals the playing song without rebuilding rows');
    const queueElements=await queue.locator('*').count();
    assert.ok(queueElements>=5*all.length);
    await page.locator('#player-save').click();await editor.waitFor();
    await searchFullTitle(composingSearch,draftRows.locator('[data-remove]'),'data-remove');
    pass('Queue and playlist search distinguish 500-character titles that differ only in their final emoji');
    const draftElements=await draftRows.locator('*').count();
    assert.ok(draftElements>queueElements);
    await close.last().click();await editor.waitFor({state:'hidden'});
    await until(async()=>await draftRows.locator('*').count()===0);
    await page.locator('#player-compact').click();
    assert.equal(await queue.locator('*').count(),0);
    await page.locator('#player-compact').click();
    assert.equal(await queue.locator('*').count(),queueElements);
    assert.ok(await currentVisible());
    assert.equal(await queue.locator('[aria-current]').getAttribute('data-queue-index'),String(all.length-1));
    await page.locator('#player-close').click();assert.equal(await queue.locator('*').count(),0);
    await page.locator('#player-remembered').click();
    await until(async()=>await queue.locator('*').count()===queueElements);
    assert.equal(await queue.locator('[aria-current]').getAttribute('data-queue-index'),String(all.length-1));
    assert.ok(await currentVisible());
    pass('Closing the editor releases '+draftElements+' song elements; compact or stopped playback releases '+queueElements+' and restores the current song on demand');
    await page.close();await until(()=>service.exitCode!==null);assert.equal(service.exitCode,0);
    fs.writeFileSync(path.join(root,'results.json'),JSON.stringify({checks,errors,output},null,2));
  }finally{await browser.close();if(service.exitCode===null)spawnSync('taskkill',['/PID',String(service.pid),'/T','/F'],{stdio:'ignore'});}
})().catch(error=>{console.error(error);process.exitCode=1;});
