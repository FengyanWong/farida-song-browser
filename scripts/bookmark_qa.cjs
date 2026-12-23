// Real local bookmark writes on a disposable catalog; no external media or login traffic.
const assert=require('node:assert/strict'),fs=require('node:fs'),net=require('node:net'),path=require('node:path');
const {spawn,spawnSync}=require('node:child_process');
const {chromium}=require(process.argv[2]||process.env.FARIDA_PLAYWRIGHT_PATH||'playwright');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){for(let i=0;i<200;i++){if(await check())return;await delay(50);}throw Error('Bookmark check timed out');}
function gate(){let release;const wait=new Promise(resolve=>{release=resolve;});return {wait,release};}
(async()=>{
 const dir=path.resolve('.local/bookmark-qa');fs.mkdirSync(dir,{recursive:true});
 const data=fs.mkdtempSync(path.join(dir,'run-')),exe=process.argv[3];
 const socket=net.createServer();await new Promise(r=>socket.listen(0,'127.0.0.1',r));const port=socket.address().port;await new Promise(r=>socket.close(r));
 const base='http://127.0.0.1:'+port;
 const args=[...(exe?[]:['-X','utf8',path.resolve('run.py')]),'--no-browser','--no-startup-scan','--port',String(port),'--data-dir',data];
 const service=spawn(path.resolve(exe||'.venv/Scripts/python.exe'),args,{stdio:'ignore',windowsHide:true});
 let browser;
 try{
  await until(async()=>{assert.equal(service.exitCode,null);try{return(await fetch(base+'/api/health')).ok;}catch{return false;}});
  const token=(await(await fetch(base+'/api/session')).json()).token;
  const mark=async(id,bookmarked)=>{assert.equal((await fetch(base+'/api/clips/'+encodeURIComponent(id)+'/bookmark',{method:'PATCH',headers:{'Content-Type':'application/json','X-Farida-Token':token},body:JSON.stringify({bookmarked})})).status,200);};
  browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext(),page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  let reads=0,patches=0,overviewReads=0;
  page.on('request',req=>{
   const u=new URL(req.url());if(u.pathname==='/api/clips')reads++;
   if(u.pathname==='/api/overview')overviewReads++;if(u.pathname.endsWith('/bookmark'))patches++;
  });
  await context.route('**/*',route=>{
   const u=new URL(route.request().url());if(u.origin!==base)return route.abort();
   if(u.pathname.startsWith('/api/auth'))return route.fulfill({json:{state:'connected',stored:true,account:{uid:'123',name:'收藏测试'}}});
   return route.continue();
  });
  await page.goto(base);const stars=page.locator('#clip-rows [data-bookmark]');await stars.first().waitFor();
  const touched=new Set(),idOf=el=>el.getAttribute('data-bookmark');
  const focused=()=>page.evaluate(()=>document.activeElement.dataset.bookmark||document.activeElement.id);
  const activeStar=id=>page.locator('[data-bookmark="'+id+'"]');
  const patchURL='**/api/clips/*/bookmark';
  async function holdPatch(fail=false){
   const started=gate(),pending=gate();
   await page.route(patchURL,async route=>{
    started.release();await pending.wait;
    return fail?route.fulfill({status:503,json:{detail:'收藏暂时失败'}}):route.continue();
   },{times:1});
   return {started:started.wait,release:pending.release};
  }
  const firstId=await idOf(stars.first()),first=activeStar(firstId);touched.add(firstId);
  const initialReads=reads,initialOverviews=overviewReads;
  const held=await holdPatch();await first.focus();
  await first.evaluate(el=>{window.originalStar=el;window.originalRow=el.closest('tr');});
  await first.press('Enter');await held.started;
  assert.equal(await first.getAttribute('aria-disabled'),'true');assert.equal(await focused(),firstId);
  await first.evaluate(el=>el.click());assert.equal(patches,1);
  held.release();await until(async()=>await first.getAttribute('aria-pressed')==='true'&&overviewReads>initialOverviews);
  assert.equal(await first.getAttribute('title'),'取消收藏');assert.equal(reads,initialReads);
  assert.equal(await first.evaluate(el=>el===window.originalStar&&el.closest('tr')===window.originalRow),true);assert.equal(await focused(),firstId);
  console.log('Ordinary keyboard star keeps the exact row and focus, refreshes totals, ignores duplicate activation and sends zero catalog GETs.');

  await page.route(patchURL,r=>r.fulfill({status:503,json:{detail:'收藏暂时失败'}}),{times:1});
  await first.press('Enter');await until(async()=>(await page.locator('#toast').textContent()).includes('收藏暂时失败'));
  assert.equal(await first.getAttribute('aria-pressed'),'true');assert.equal(await first.getAttribute('aria-disabled'),null);
  assert.equal(await page.locator('#notice').textContent(),'收藏暂时失败');
  await first.press('Enter');await until(async()=>await first.getAttribute('aria-pressed')==='false');
  assert.equal(reads,initialReads);assert.equal(await focused(),firstId);
  assert.ok(await page.locator('#notice').isHidden());
  assert.ok(await page.locator('#toast').isHidden());
  console.log('Failed writes preserve the star and keyboard focus. A successful retry clears both warnings.');

  const gotOld=gate(),deliverOld=gate();
  await page.route('**/api/clips?*',async r=>{const old=await r.fetch();gotOld.release();await deliverOld.wait;await r.fulfill({response:old});},{times:1});
  await page.locator('[data-view=catalog]').click();await gotOld.wait;
  await first.focus();await first.press('Enter');await until(async()=>await first.getAttribute('aria-pressed')==='true');
  deliverOld.release();await until(async()=>await first.evaluate(el=>el!==window.originalStar));
  assert.equal(await first.getAttribute('aria-pressed'),'true');assert.equal(await focused(),firstId);
  async function refreshFocusedRow(control,expected=control){
   const previous=await control.elementHandle();
   await page.evaluate(()=>{
    const peer=new BroadcastChannel('farida-catalog');
    peer.postMessage({reviewed:true});peer.close();
   });
   await until(()=>previous.evaluate(button=>!button.isConnected));
   assert.ok(await expected.evaluate(el=>el===document.activeElement));
  }
  const beforeSpace=patches;
  await page.keyboard.down('Space');
  await refreshFocusedRow(first);await refreshFocusedRow(first);
  assert.equal(patches,beforeSpace);
  await page.keyboard.up('Space');
  await until(async()=>await first.getAttribute('aria-pressed')==='false');
  assert.equal(patches,beforeSpace+1);
  await page.keyboard.down('Space');await refreshFocusedRow(first);
  await stars.nth(1).focus();await first.focus();await page.keyboard.up('Space');
  assert.equal(await first.getAttribute('aria-disabled'),null,'Moving focus cancels the press');
  await first.press('Space');await until(async()=>await first.getAttribute('aria-pressed')==='true');
  assert.equal(patches,beforeSpace+2);
  console.log('Holding Space across two catalog refreshes toggles the original star once on release.');
  const selection=page.locator('[data-select="'+firstId+'"]');
  await selection.focus();await page.keyboard.down('Space');await refreshFocusedRow(selection);
  assert.equal(await selection.isChecked(),false);
  await page.keyboard.up('Space');
  assert.ok(await selection.isChecked(),'Space should select the same recording after refresh');
  assert.equal(await page.locator('#selected-count').textContent(),'已选择 1 项');
  await page.keyboard.down('Space');await refreshFocusedRow(selection);
  await first.focus();await page.keyboard.up('Space');
  assert.ok(await selection.isChecked());
  assert.equal(patches,beforeSpace+2);
  await selection.focus();await page.keyboard.down('Space');await refreshFocusedRow(selection);
  await page.keyboard.up('Space');assert.equal(await selection.isChecked(),false);
  assert.ok(await page.locator('#bulk-bar').isHidden());
  console.log('Space selects the same recording after refresh and cancels when focus moves to its star.');
  const fromOldPage=await holdPatch();await first.press('Enter');await fromOldPage.started;
  await page.locator('#next-page').click();await until(async()=>await idOf(stars.first())!==firstId);
  const secondId=await idOf(stars.first()),second=activeStar(secondId);touched.add(secondId);
  await second.focus();await second.press('Space');await until(async()=>await second.getAttribute('aria-pressed')==='true');
  fromOldPage.release();await until(async()=>!(await(await fetch(base+'/api/clips/'+encodeURIComponent(firstId))).json()).bookmarked);
  assert.equal(await second.getAttribute('aria-pressed'),'true');assert.equal(await focused(),secondId);
  console.log('A delayed GET cannot undo a confirmed star, and a delayed mutation from page one leaves the page-two action and focus intact.');

  await page.locator('#group-songs').check();
  const toggles=page.locator('#clip-rows [data-group]'),group=toggles.first(),moved=toggles.nth(1);
  function changeNextGroups(change){
   return page.route('**/api/clips?*',async route=>{
    const response=await route.fetch(),json=await response.json();
    change(json);
    await route.fulfill({response,json});
   },{times:1});
  }
  // A newly promoted song shifts the focused group down one row during the refresh.
  const promoteLast=json=>{
   json.groups.unshift(json.groups.pop());
   json.items.unshift(...json.items.splice(-json.groups[0].count));
  };
  await group.focus();await page.keyboard.down('Space');await changeNextGroups(promoteLast);
  await refreshFocusedRow(group,moved);
  assert.equal(await moved.getAttribute('aria-expanded'),'false');
  await page.keyboard.up('Space');
  assert.equal(await moved.getAttribute('aria-expanded'),'true','Space should expand the same song at its new position');
  assert.equal(await group.getAttribute('aria-expanded'),'false');
  await page.keyboard.down('Space');await refreshFocusedRow(moved,group);
  await page.locator('#clip-rows [data-select-group]').first().focus();await group.focus();await page.keyboard.up('Space');
  assert.equal(await group.getAttribute('aria-expanded'),'true','Moving to the group checkbox cancels the press');
  await page.keyboard.down('Space');await refreshFocusedRow(group);await group.click();await page.keyboard.up('Space');
  assert.equal(await group.getAttribute('aria-expanded'),'false','Release must not undo a newer click');
  await group.press('Space');assert.equal(await group.getAttribute('aria-expanded'),'true');
  console.log('Space follows the same group across a reorder and cancels when focus changes.');
  const boxes=page.locator('#clip-rows [data-select-group]'),box=boxes.first(),movedBox=boxes.nth(1);
  await box.focus();await page.keyboard.down('Space');await changeNextGroups(promoteLast);
  await refreshFocusedRow(box,movedBox);await page.keyboard.up('Space');
  assert.ok(await movedBox.isChecked(),'Space should select the same group after a reorder');
  assert.equal(await box.isChecked(),false);
  await page.keyboard.down('Space');await refreshFocusedRow(movedBox,box);await page.keyboard.up('Space');
  assert.ok(await page.locator('#bulk-bar').isHidden());
  await page.keyboard.down('Space');
  await changeNextGroups(({groups,items})=>{
   const next=groups[0].count;
   [items[0],items[next]]=[items[next],items[0]];
   groups[0].clip_ids[0]=items[0].id;groups[1].clip_ids[0]=items[next].id;
  });
  await refreshFocusedRow(box);await page.keyboard.up('Space');
  assert.ok(await page.locator('#bulk-bar').isHidden(),'A recording swap must cancel group selection');
  await page.keyboard.down('Space');await refreshFocusedRow(box);await page.keyboard.up('Space');
  assert.ok(await page.locator('#bulk-bar').isHidden());
  await page.keyboard.down('Space');await refreshFocusedRow(box);await box.click();await page.keyboard.up('Space');
  assert.ok(await box.isChecked(),'Space release must preserve a newer selection');
  await box.press('Space');assert.ok(await page.locator('#bulk-bar').isHidden());
  console.log('Space selects a reordered group but cancels when a recording is replaced.');
  const grouped=stars.first(),groupId=await idOf(grouped);touched.add(groupId);
  await grouped.evaluate(el=>window.groupedRow=el.closest('tr'));
  const groupReads=reads,previous=await grouped.getAttribute('aria-pressed');
  await grouped.focus();await grouped.press('Enter');await until(async()=>await grouped.getAttribute('aria-pressed')!==previous);
  assert.equal(await group.getAttribute('aria-expanded'),'true');assert.equal(reads,groupReads);assert.equal(await focused(),groupId);
  assert.equal(await grouped.evaluate(el=>el.closest('tr')===window.groupedRow),true);
  console.log('Expanded song versions keep their rows, keyboard focus, and group expansion on a star change.');
  const saved=await grouped.getAttribute('aria-pressed');
  for(const fail of [true,false]){
   const pending=await holdPatch(fail);
   await grouped.press('Enter');await pending.started;
   try{
    await group.click();await group.click();
    assert.equal(await grouped.getAttribute('aria-disabled'),'true');
   }finally{pending.release();}
   await until(async()=>await grouped.getAttribute('aria-disabled')===null);
   assert.equal(await grouped.getAttribute('aria-pressed'),fail?saved:previous);
   assert.equal(await page.locator('#notice').isVisible(),fail);
   assert.equal(await group.evaluate(el=>el===document.activeElement),true);
  }
  console.log('Reopened groups keep pending stars disabled and reflect failure and retry on the replacement row.');

  await page.locator('#group-songs').uncheck();await until(async()=>!(await group.count())&&await stars.count()===40);
  for(const id of touched)await mark(id,false);
  const clips=(await(await fetch(base+'/api/clips?status=included&compact=true&page_size=41&sort=newest')).json()).items.map(item=>item.id);
  assert.equal(clips.length,41);for(const id of clips)await mark(id,true);
  await page.locator('#clip-filter').selectOption('bookmarked');await until(async()=>(await page.locator('#result-count').textContent()).includes('41 个片段'));
  const firstBox=page.locator('#clip-rows [data-select]').first();
  for(const pager of ['prev-page','page-target']){
   await page.locator('#next-page').press('Enter');await until(async()=>await stars.count()===1);
   const removed=await idOf(stars.first());
   if(pager==='page-target')await page.locator('#page-number').press('Enter');
   else await page.locator('#prev-page').focus();
   assert.equal(await focused(),pager);
   await mark(removed,false);await refreshFocusedRow(stars.first(),firstBox);
   assert.equal(await page.locator('#page-number').textContent(),'1 / 1');
   await mark(removed,true);await refreshFocusedRow(firstBox);
  }
  console.log('When a refresh removes page two, Previous and the page jump input return focus to the first remaining favorite.');
  await page.locator('[data-select="'+clips[5]+'"]').check();await page.locator('#next-page').click();
  await until(async()=>await stars.count()===1);const last=await idOf(stars.first());await page.locator('[data-select="'+last+'"]').check();
  const beforeHeldEnter=patches;
  await stars.first().focus();await page.keyboard.down('Enter');
  await until(async()=>await stars.count()===40);
  assert.equal(await focused(),await idOf(stars.last()));assert.equal(await page.locator('#page-number').textContent(),'1 / 1');
  await page.keyboard.down('Enter');await page.keyboard.up('Enter');
  assert.equal(patches,beforeHeldEnter+1,'Held Enter must not remove the newly focused favorite');
  assert.equal(await stars.count(),40);
  console.log('Holding Enter removes only the selected favorite when focus moves to the previous page.');
  assert.equal(await page.locator('#selected-count').textContent(),'已选择 1 项');assert.equal(await page.locator('[data-select="'+clips[5]+'"]').isChecked(),true);
  const neighboring=await idOf(stars.nth(9));await stars.nth(8).focus();await stars.nth(8).press('Space');
  await until(async()=>await stars.count()===39);assert.equal(await focused(),neighboring);
  const one=await idOf(stars.first());for(const id of clips)if(id!==one)await mark(id,false);
  await page.locator('[data-view=catalog]').click();await until(async()=>await stars.count()===1);
  await stars.first().focus();await stars.first().press('Enter');await page.locator('#empty-state').waitFor();
  assert.equal(await focused(),'clip-filter');assert.equal(await stars.count(),0);
  console.log('Favorites repaginates after removing its last page, keeps other selections, focuses the nearest star, and returns focus to the filter when empty.');
  // Swapping two stars leaves the overview total unchanged.
  await mark(clips[0],true);await mark(clips[2],true);
  await page.reload();await until(async()=>await stars.count()===2);
  const peer=await context.newPage();peer.on('pageerror',e=>errors.push(e.message));
  await peer.goto(base);
  for(const id of [clips[0],clips[2]])await page.locator('[data-select="'+id+'"]').check();
  const beforeRemoval=patches;
  await activeStar(clips[0]).focus();await page.keyboard.down('Space');
  for(const id of [clips[1],clips[0]]){
   const star=peer.locator('[data-bookmark="'+id+'"]');
   await star.click();await until(async()=>await star.getAttribute('aria-pressed')===String(id===clips[1]));
  }
  await activeStar(clips[1]).waitFor({timeout:5000});
  await activeStar(clips[0]).waitFor({state:'detached',timeout:5000});
  await page.keyboard.up('Space');
  assert.equal(patches,beforeRemoval,'Releasing Space must not toggle a neighboring favorite');
  assert.equal(await page.locator('#selected-count').textContent(),'已选择 1 项');
  assert.ok(await page.locator('[data-select="'+clips[2]+'"]').isChecked());
  await peer.close();
  console.log('Favorites reflects swapped stars in another window and drops only the unstarred selection.');
  const details=id=>page.locator('[data-detail="'+id+'"]'),dialog=page.locator('#detail-dialog');
  const opened=[];
  page.on('request',request=>{
   const path=new URL(request.url()).pathname;
   if(/^\/api\/clips\/[^/]+$/.test(path))opened.push(decodeURIComponent(path.split('/').pop()));
  });
  const original=details(clips[1]),neighbor=details(clips[2]);
  await original.focus();await page.keyboard.down('Space');await refreshFocusedRow(original);
  assert.deepEqual(opened,[]);
  await page.keyboard.up('Space');await dialog.waitFor({timeout:3000});
  assert.deepEqual(opened,[clips[1]]);
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await original.focus();await page.keyboard.down('Space');await mark(clips[1],false);
  await refreshFocusedRow(original,neighbor);await page.keyboard.up('Space');
  assert.ok(await dialog.isHidden());assert.deepEqual(opened,[clips[1]]);
  await neighbor.press('Space');await dialog.waitFor({timeout:3000});
  assert.deepEqual(opened,[clips[1],clips[2]]);
  console.log('Space opens Details once after refresh and a removed song never forwards the press to its neighbor.');
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await neighbor.focus();await page.keyboard.down('Enter');await dialog.waitFor({timeout:3000});
  assert.ok(await dialog.locator('.close-dialog').evaluate(button=>button===document.activeElement));
  await page.keyboard.down('Enter');await page.keyboard.up('Enter');
  assert.ok(await dialog.isVisible(),'Held Enter must not close the details it just opened');
  await page.keyboard.down('Enter');await dialog.waitFor({state:'hidden',timeout:3000});
  assert.ok(await neighbor.evaluate(button=>button===document.activeElement));
  await page.keyboard.down('Enter');await page.keyboard.up('Enter');
  assert.deepEqual(opened,[clips[1],clips[2],clips[2]],'Held Enter on Close must not request Details again');
  console.log('Holding Enter opens or closes Details once and keeps focus on the intended button.');
  assert.deepEqual(errors,[]);await page.close();await until(()=>service.exitCode!==null);assert.equal(service.exitCode,0);
 }finally{if(browser)await browser.close();if(service.exitCode===null)spawnSync('taskkill',['/PID',String(service.pid),'/T','/F'],{stdio:'ignore'});}
})().catch(error=>{console.error(error);process.exitCode=1;});
