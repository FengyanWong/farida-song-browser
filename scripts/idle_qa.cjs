// Exercise the shipped frontend against a disposable catalog and local fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const {spawn} = require('node:child_process');
const {chromium} = require(process.argv[2] || process.env.FARIDA_PLAYWRIGHT_PATH || 'playwright');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test) {
  for (let attempt=0; attempt<200; attempt++) { if (await test()) return; await delay(50); }
  throw Error('Timed out waiting for the local app');
}

(async () => {
  const directory = path.resolve('.local/idle-qa'); fs.mkdirSync(directory,{recursive:true});
  const output = fs.mkdtempSync(path.join(directory,'run-'));
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0,'127.0.0.1',resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const exe = process.argv[3];
  const args = [...(exe ? [] : ['-X','utf8','run.py']), '--no-browser','--no-startup-scan','--port',String(port),'--data-dir',output];
  const server = spawn(path.resolve(exe || '.venv/Scripts/python.exe'), args, {stdio:'ignore',windowsHide:true});
  let browser;
  try {
    await until(async () => { assert.equal(server.exitCode,null); try {return (await fetch(base+'/api/health')).ok;} catch {return false;} });
    browser = await chromium.launch({channel:'msedge',headless:true});
    const page = await browser.newPage();
    await page.addInitScript(() => {
      for (const key of ['localStorage', 'indexedDB']) {
        Object.defineProperty(window, key, {get() { throw new DOMException('Storage denied', 'SecurityError'); }});
      }
    });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    let overviews=0, clips=0, active=false, clipFailure=0, offline=false;
    const authRequests=[];
    let readLists=false,readPlayer=false,releaseLists;
    const delayedLists=new Promise(resolve=>{releaseLists=resolve;});
    const overview = await (await fetch(base+'/api/overview?compact=true')).json();
    overview.uploaders=[{uid:'77',name:'歌手',submissions:1}];
    await page.route('**/*', async route => {
      const url=new URL(route.request().url());
      if (url.origin!==base) return route.abort();
      if (url.pathname.startsWith('/api/auth')) {
        authRequests.push(url.pathname);
        return route.fulfill({json:{state:'connected',stored:true,account:{uid:'1',name:'测试'}}});
      }
      if (url.pathname==='/api/clips') {
        clips++;
        if (clipFailure) return route.fulfill({status:clipFailure,json:{detail:'目录读取失败 '+clipFailure}});
      }
      if (url.pathname==='/api/playlists' && !readLists) {
        readLists=true;
        await delayedLists;
        return route.fulfill({status:503,json:{detail:'测试歌单暂时不可用'}});
      }
      if (url.pathname==='/api/player-state') readPlayer=true;
      if (url.pathname==='/api/overview') {
        assert.equal(url.searchParams.get('compact'),'true');overviews++;
        if (offline) return route.fulfill({status:503,json:{detail:'暂时不可用'}});
        const jobs=active ? [{id:'local',state:'running',mode:'recent',processed:0,checkpoints:{},errors:[]}] : [];
        return route.fulfill({json:{...overview,jobs}});
      }
      return route.continue();
    });
    await page.goto(base+'/#sources',{waitUntil:'commit'});
    try {
      await until(()=>readLists&&readPlayer&&overviews>0);
      await page.waitForFunction(()=>document.querySelector('#account-name').textContent==='测试');
    } finally { releaseLists(); }
    await page.locator('#source-list .source-card').first().waitFor();
    assert.equal(overviews,1);
    assert.equal(clips,0);
    await page.locator('[data-view=catalog]').click();
    await page.locator('#clip-rows tr').first().waitFor();
    assert.deepEqual(authRequests,['/api/auth/check'],'Opening Sources should reuse the successful startup check');
    await until(async()=>await page.locator('#pet-sprite').evaluate(el=>el.style.backgroundImage.includes('frida.webp')));
    // Exercise both layouts and a rejected file without read or write access to browser storage.
    await page.locator('#pet-settings').click();
    assert.equal(await page.locator('#pet-visible').isChecked(),true);
    assert.equal(await page.locator('#pet-motion').isChecked(),true);
    const files = page.locator('#pet-files');
    const spriteV1 = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 1536;
      canvas.height = 1872;
      const ctx = canvas.getContext('2d');
      for (let y=0; y<canvas.height; y+=208) {
        for (let x=0; x<canvas.width; x+=192) ctx.fillRect(x,y,4,4);
      }
      return canvas.toDataURL('image/png').split(',')[1];
    });
    for (const [version, mimeType, buffer] of [
      [1, 'image/png', Buffer.from(spriteV1,'base64')],
      [2, 'image/webp', fs.readFileSync(path.resolve('frontend/assets/frida.webp'))],
    ]) {
      const name = `本页小伙伴${version}`;
      await files.setInputFiles({name:name+(version===1 ? '.png' : '.webp'),mimeType,buffer});
      await page.waitForFunction(expected => document.querySelector('#pet-name').textContent===expected, name);
      assert.match(await page.locator('#pet-message').textContent(),/仅在当前页面/);
    }
    await files.setInputFiles({name:'invalid.png',mimeType:'image/png',buffer:Buffer.from('invalid')});
    await page.waitForFunction(()=>document.querySelector('#pet-message').textContent.includes('不是 PNG'));
    assert.equal(await page.locator('#pet-name').textContent(),'本页小伙伴2');
    await page.locator('#pet-reset').click();
    await page.waitForFunction(()=>document.querySelector('#pet-sprite').style.backgroundImage.includes('frida.webp'));
    assert.match(await page.locator('#pet-message').textContent(),/当前页面/);
    await page.locator('#pet-dialog .close-dialog').last().click();
    await page.clock.install();
    await page.evaluate(async () => {
      const {Pet} = await import('/pet.js');
      const tick = Pet.prototype.tick; window.petTicks=0;
      Pet.prototype.tick=function(){window.petTicks++;return tick.call(this);};
      window.changeVisible=(visible)=>{
        Object.defineProperty(document,'hidden',{value:!visible,configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
      };
      window.captureSprite=()=>document.querySelector('#pet-sprite').style.backgroundPosition;
      window.petOption=(option,value)=>{const control=document.querySelector(option);control.checked=value;control.dispatchEvent(new Event('change'));};
      // Re-arm existing timers on Playwright's deterministic clock.
      window.changeVisible(false); window.changeVisible(true);
    });
    await page.clock.runFor(10); await delay(150);
    await page.evaluate(()=>{window.petTicks=0;});
    await page.clock.runFor(2160);
    const idleFrames=await page.evaluate(()=>window.petTicks);
    assert.ok(idleFrames>=10 && idleFrames<=14,`Unexpected frame count ${idleFrames}`);
    for (const [selector,enabled] of [['#pet-motion',false],['#pet-visible',false]]) {
      await page.evaluate(([choice,value])=>{window.petOption(choice,value);window.petTicks=0;},[selector,enabled]);
      await page.clock.runFor(3000);assert.equal(await page.evaluate(()=>window.petTicks),0);
      if (selector==='#pet-visible') assert.equal(await page.locator('#pet-sprite').isHidden(),true);
      await page.evaluate(choice=>window.petOption(choice,true),selector);
    }
    await page.emulateMedia({reducedMotion:'reduce'});await page.clock.runFor(500);
    await page.evaluate(()=>{window.petTicks=0;});await page.clock.runFor(2000);
    assert.equal(await page.evaluate(()=>window.captureSprite()),'0px 0px');assert.equal(await page.evaluate(()=>window.petTicks),0);
    await page.emulateMedia({reducedMotion:'no-preference'});await page.clock.runFor(400);
    await page.evaluate(()=>{window.changeVisible(false);window.petTicks=0;});
    const before=overviews;
    await page.clock.runFor(10050);assert.equal(overviews,before);assert.equal(await page.evaluate(()=>window.petTicks),0);
    const uploader=page.locator('#uploader-filter');
    await uploader.evaluate(el=>{el.value='77';window.previousUploader=el.selectedOptions[0];});
    overview.uploaders[0].submissions++;
    const beforeClips=clips;active=true;
    await page.evaluate(()=>window.changeVisible(true));await page.clock.runFor(20);
    await until(()=>overviews>before && clips>beforeClips);
    await until(async()=>await page.locator('#job-banner').isVisible());
    assert.equal(await uploader.evaluate(el=>el.selectedOptions[0]===window.previousUploader),true);
    const unchangedRows=clips;
    await page.evaluate(()=>{
      window.firstCatalogRow=document.querySelector('#clip-rows tr');
      window.countLabels=Array.from(document.querySelectorAll('#clip-filter option,#nav-included,#count-included,#count-submissions,#coverage-summary'),el=>el.firstChild);
      window.connectionWrites=0;
      window.connectionObserver=new MutationObserver(records=>window.connectionWrites+=records.length);
      window.connectionObserver.observe(document.querySelector('.local-note'),{subtree:true,childList:true,attributes:true,characterData:true});
    });
    const activePolls=overviews;
    await page.clock.runFor(1600);await until(()=>overviews>activePolls);await delay(150);
    assert.equal(clips,unchangedRows);
    assert.equal(await page.evaluate(()=>window.firstCatalogRow===document.querySelector('#clip-rows tr')),true);
    const during=overviews;active=false;
    overview.uploaders[0].name='歌手 <新名> & 乐队';
    await page.clock.runFor(1700);await until(()=>overviews>during);
    await until(async()=>!(await page.locator('#job-banner').isVisible()));
    assert.equal(await uploader.inputValue(),'77');
    assert.equal(await uploader.evaluate(el=>el.selectedOptions[0].textContent),overview.uploaders[0].name);
    assert.ok(await page.evaluate(()=>window.countLabels.every(text=>text.isConnected)));
    await page.evaluate(()=>{
      window.previousFilter=document.querySelector('#source-filter option');
      window.authChanges=0;
      document.addEventListener('farida-auth-change',()=>window.authChanges++);
    });
    const settled=overviews;
    await page.clock.runFor(10100);await until(()=>overviews>settled);await delay(150);
    assert.equal(await page.evaluate(()=>window.previousFilter===document.querySelector('#source-filter option')),true);
    assert.equal(await page.evaluate(()=>window.authChanges),0);
    assert.equal(await page.evaluate(()=>{
      window.connectionObserver.disconnect();
      return window.connectionWrites;
    }),0,'Active and idle polls should leave a healthy connection indicator untouched');
    overview.uploaders[0].uid='78';
    overview.entries++;overview.excluded++;
    await page.clock.runFor(10100);
    await until(async()=>await uploader.inputValue()==='');
    assert.equal(await uploader.locator('option').last().getAttribute('value'),'78');
    assert.equal(await page.locator('#clip-filter option[value=all]').textContent(),`全部候选 (${overview.entries})`);
    assert.equal(await page.locator('#clip-filter option[value=excluded]').textContent(),`已排除 (${overview.excluded})`);
    console.log('Passed: scan and uploader changes preserve unchanged catalog labels and new counts update the matching filters');
    await until(async()=>await page.locator('#clip-rows tr').count()>0);
    const pollOnce=async()=>{
      const before=overviews;
      await page.clock.runFor(10100);await until(()=>overviews>before);await delay(150);
    };
    const connection=page.locator('#connection-label');
    const dotColor=()=>page.locator('.status-dot').evaluate(el=>getComputedStyle(el).backgroundColor);
    const healthy=await dotColor();
    offline=true;await pollOnce();
    assert.equal(await connection.textContent(),'本地服务未连接');
    assert.notEqual(await dotColor(),healthy);
    offline=false;await pollOnce();
    assert.match(await connection.textContent(),/本地运行/);
    assert.equal(await dotColor(),healthy);
    console.log('Passed: stable polls skip connection writes and an unchanged overview restores the indicator after a failure');
    const filter=page.locator('#clip-filter'), notice=page.locator('#notice');
    const renamed='采集状态恢复后显示的新歌名', beforeEdit=clips;
    await page.locator('#clip-rows [data-detail]').first().click();
    await page.getByText('修改歌名、分组与备注',{exact:true}).click();
    await page.locator('#annotation-form [name=display_song_title]').fill(renamed);
    offline=true;
    await page.locator('#annotation-form button').click();
    await until(async()=>await notice.textContent()==='暂时不可用');
    offline=false;await pollOnce();
    await page.locator('#clip-rows .row-title').filter({hasText:renamed}).waitFor();
    assert.ok(await notice.isHidden());
    await pollOnce();
    assert.equal(clips,beforeEdit+1);
    console.log('Passed: the next healthy poll refreshes a saved title once even when all counts stay the same');
    const search=page.locator('#search'), selected=page.locator('#clip-rows [data-select]').first();
    await selected.check();
    const beforeUndo=clips;
    clipFailure=503;
    await page.route(url=>url.pathname==='/api/clips',async route=>{
      await search.fill('temporary');
      await route.fallback();
    },{times:1});
    const failedRead=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/clips' && r.status()===503);
    await page.evaluate(titleId=>{
      const peer=new BroadcastChannel('farida-catalog');
      peer.postMessage({titleId});peer.close();
    },await selected.getAttribute('data-select'));
    await (await failedRead).finished();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    await search.fill('');
    clipFailure=0;
    await pollOnce();await pollOnce();
    assert.equal(clips,beforeUndo+2);
    assert.ok(await selected.isChecked() && await notice.isHidden());
    await selected.uncheck();
    console.log('Passed: undoing a search retains one retry for a failed background refresh and keeps the selection');
    const stars=page.locator('#clip-rows [data-bookmark]');
    overview.bookmarked=1;
    await stars.first().press('Enter');
    await until(async()=>await stars.first().getAttribute('aria-pressed')==='true');
    clipFailure=503;
    await filter.selectOption('bookmarked');
    await until(async()=>await notice.textContent()==='目录读取失败 503');
    assert.ok(await page.locator('#clip-rows').evaluate(el=>el.inert));
    const failed=clips;
    clipFailure=0;
    await pollOnce();
    assert.equal(clips,failed+1,'An unchanged overview should retry the failed filter');
    await until(async()=>await notice.isHidden());
    assert.equal(await page.locator('#clip-rows').evaluate(el=>el.inert),false);
    assert.equal(await stars.count(),1);
    overview.bookmarked=0;clipFailure=503;
    await stars.first().press('Enter');
    await until(async()=>await notice.textContent()==='目录读取失败 503');
    assert.equal(await stars.first().getAttribute('aria-pressed'),'false');
    const afterUnstar=clips;
    clipFailure=0;await pollOnce();await pollOnce();
    assert.equal(clips,afterUnstar+1);
    assert.equal(await page.locator('#clip-rows tr').count(),0);
    assert.ok(await notice.isHidden());
    assert.ok(await filter.evaluate(el=>el===document.activeElement));
    console.log('Passed: removing the last favorite recovers from a failed list refresh with one extra read');
    for (const status of [503,422]) {
      clipFailure=status;
      await filter.selectOption(status===503?'all':'included');
      await until(async()=>await notice.textContent()==='目录读取失败 '+status);
      const reads=clips;
      await pollOnce();await pollOnce();
      assert.equal(clips,reads+(status===503?1:0),'Retry once on a server failure and never on a validation error');
    }
    clipFailure=0;
    console.log('Passed: a transient filter failure recovers on the next idle poll, with bounded retries');
    await page.evaluate(()=>{window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));window.petTicks=0;});
    await page.clock.runFor(900);assert.equal(await page.evaluate(()=>window.petTicks),0);
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
    await page.clock.runFor(500);assert.ok(await page.evaluate(()=>window.petTicks)>0);
    const retryPage=await browser.newPage();
    retryPage.on('pageerror',error=>errors.push(error.message));
    let sessions=0,statusReads=0,authChecks=0,playlistReads=0;
    let allowStatus;
    const statusGate=new Promise(resolve=>{allowStatus=resolve;});
    await retryPage.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==base)return route.abort();
      if(url.pathname==='/api/session' && ++sessions<=4) {
        if (sessions===3) await retryPage.locator('#retry-session').dispatchEvent('click'); // Already connecting.
        if (sessions===4) await retryPage.locator('#account-toggle').focus();
        return route.fulfill({status:503,json:{detail:'本地服务正在启动'}});
      }
      if(url.pathname==='/api/overview'){
        if(++statusReads===1)return route.fulfill({status:503,json:{detail:'目录正在打开'}});
        await statusGate;
      }
      if(url.pathname.startsWith('/api/auth')){
        if(url.pathname.endsWith('/check'))authChecks++;
        return route.fulfill({json:{state:'connected',stored:true,account:{uid:'1',name:'测试'}}});
      }
      if(url.pathname==='/api/playlists')playlistReads++;
      return route.continue();
    });
    await retryPage.goto(base+'/#sources');
    const retry=retryPage.locator('#retry-session');
    await until(async()=>sessions===2 && await retry.isEnabled());
    assert.equal(await retry.isVisible(),true);
    assert.deepEqual([authChecks,playlistReads],[0,0]);
    await retry.focus();await retryPage.keyboard.down('Enter');
    await until(async()=>sessions===3 && await retry.isEnabled());
    await retryPage.evaluate(()=>{
      window.retryClicks=[];
      document.addEventListener('click',event=>window.retryClicks.push(event.target.id || event.target.dataset.view));
    });
    await retryPage.keyboard.down('Enter');await retryPage.keyboard.up('Enter');
    assert.deepEqual(await retryPage.evaluate(()=>window.retryClicks),[],'Holding Enter must not retry a failed request');
    assert.equal(await retryPage.evaluate(()=>document.activeElement.id),'retry-session','Enter should retry another failed connection');
    await retryPage.keyboard.press('Enter');
    await until(async()=>sessions===4 && await retry.isEnabled());
    assert.equal(await retryPage.evaluate(()=>document.activeElement.id),'account-toggle');
    await retry.focus();await retryPage.keyboard.down('Enter');
    await retryPage.locator('#sources-view').waitFor({state:'visible'});
    assert.equal(await retryPage.evaluate(()=>document.activeElement.dataset.view),'sources');
    await retryPage.keyboard.down('Enter');await retryPage.keyboard.up('Enter');
    assert.deepEqual(await retryPage.evaluate(()=>window.retryClicks),['retry-session','retry-session'],
      'Only fresh Enter presses retry the connection, and none activate the newly focused tab');
    await until(async()=>await retryPage.locator('#notice').textContent().then(text=>text.includes('自动重试')));
    assert.equal(await retryPage.locator('#connection-retry').isVisible(),false);
    allowStatus();
    await retryPage.locator('#source-list .source-card').first().waitFor();
    assert.equal(await retryPage.locator('#notice').isVisible(),false);
    assert.deepEqual([sessions,authChecks,playlistReads],[5,1,1]);
    await retryPage.close();
    console.log('Passed: Enter retries failed connections, preserves newer focus and reaches Sources without a duplicate login check');
    await page.close();await until(()=>server.exitCode!==null);assert.equal(server.exitCode,0);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({idleFrames,intervalMs:2160,inactiveTicks:0,backgroundOverviewRequests:0,activeAndIdlePolling:true,restoredOnPageshow:true,deniedStoragePetLayouts:[1,2],errors}));
  } finally {
    if (browser) await browser.close();
    if (server.exitCode===null) {
      try {const session=await (await fetch(base+'/api/session')).json();await fetch(base+'/api/shutdown',{method:'POST',headers:{'X-Farida-Token':session.token}});} catch {}
      await until(()=>server.exitCode!==null).catch(()=>server.kill());
    }
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
