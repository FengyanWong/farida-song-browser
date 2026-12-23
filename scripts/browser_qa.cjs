// Uses Playwright with Edge on Windows and bundled Chromium on other platforms.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const { chromium }=require(process.argv[2] || process.env.FARIDA_PLAYWRIGHT_PATH || 'playwright');

async function checkCoverRecovery(browser, base) {
  const context = await browser.newContext({viewport:{width:1440,height:1000}});
  const page = await context.newPage();
  const automatic = 'https://i0.hdslb.com/qa/reconnect.jpg';
  const manual = 'https://i0.hdslb.com/qa/manual.jpg';
  const blocked = 'https://covers.invalid/never.jpg';
  const permitted = new Set(), requests = new Map();
  const art = fs.readFileSync(path.resolve('frontend/assets/demo-cover.svg'));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.route('https://**/*', route => {
      const url = route.request().url();
      requests.set(url, (requests.get(url) || 0) + 1);
      return permitted.has(url) ? route.fulfill({contentType:'image/svg+xml',body:art}) : route.abort('internetdisconnected');
    });
    await page.route(url => url.pathname === '/api/clips', async route => {
      const response = await route.fetch(), result = await response.json();
      const fixtures = {'BV0000000009:9':automatic,'BV0000000007:7':manual,'BV0000000006:6':blocked};
      for (const item of result.items) if (fixtures[item.id]) item.thumbnail_url = fixtures[item.id];
      await route.fulfill({response,json:result});
    });
    await page.goto(base);
    const retry = page.getByRole('button',{name:'重新加载封面',exact:true});
    await page.waitForFunction(() => document.querySelectorAll('[data-retry-cover]').length === 2);
    assert.equal(requests.get(automatic),1);assert.equal(requests.get(manual),1);
    // Two ordinary list redraws leave failures dormant.
    await page.locator('#filter-button').click();
    for (const value of ['oldest','newest']) {
      const results = page.waitForResponse(r => new URL(r.url()).pathname === '/api/clips' && new URL(r.url()).searchParams.get('sort') === value);
      await page.locator('#sort').selectOption(value);await results;
      await page.waitForFunction(expected => {
        const first = document.querySelector('#clip-rows input[data-select]');
        return first?.dataset.select === expected && document.querySelectorAll('[data-retry-cover]').length === 2;
      }, value === 'oldest' ? 'BV0000000001:1' : 'BV0000000009:9');
    }
    assert.equal(requests.get(automatic),1);assert.equal(requests.get(manual),1);
    const selected = page.locator('[data-select="BV0000000009:9"]');
    await selected.check();
    await selected.evaluate(el => window.selectedBeforeCoverRetry = el);
    permitted.add(automatic);
    await context.setOffline(true);await page.waitForFunction(()=>!navigator.onLine);
    await context.setOffline(false);
    await page.waitForFunction(url => {
      const image = Array.from(document.querySelectorAll('.clip-cover img')).find(img => img.src === url);
      return image?.complete && image.naturalWidth > 0;
    },automatic);
    await page.waitForFunction(() => document.querySelectorAll('[data-retry-cover]').length === 1);
    assert.equal(requests.get(automatic),2);assert.equal(requests.get(manual),2);
    permitted.add(manual);
    await retry.focus();await page.keyboard.press('Enter');
    await page.waitForFunction(url => Array.from(document.querySelectorAll('.clip-cover img')).some(img => img.src === url && img.naturalWidth > 0),manual);
    assert.equal(requests.get(manual),3);assert.equal(requests.get(automatic),2);
    assert.equal(await selected.evaluate(el=>el.checked && el === window.selectedBeforeCoverRetry),true);
    assert.equal(await page.locator('.clip-cover[aria-label="暂无封面"]').count(),2);
    assert.equal(requests.has(blocked),false);assert.deepEqual(errors,[]);
  } finally {
    await context.close();
  }
}

async function checkFastScan(browser, base) {
  const page = await browser.newPage();
  try {
    let started = false;
    const job = {id:'fast-scan', mode:'incremental', state:'completed', processed:1, checkpoints:{}, errors:[]};
    await page.route(url => url.pathname === '/api/sync', route => {
      started = true;
      return route.fulfill({status:202, json:{...job, state:'queued'}});
    });
    await page.route(url => url.pathname === '/api/overview', async route => {
      const overview = await (await route.fetch()).json();
      overview.jobs = started ? [job] : [];
      await route.fulfill({json:overview});
    });
    await page.route(url => url.pathname === '/api/clips', async route => {
      const catalog = await (await route.fetch()).json();
      if (started) catalog.items[0].display_song_title = '快速采集后的歌名';
      await route.fulfill({json:catalog});
    });
    await page.goto(base);
    const first = page.locator('#clip-rows [data-select]').first();
    await first.check();
    await page.locator('#sync-button').click();
    await page.locator('.row-title').filter({hasText:'快速采集后的歌名'}).waitFor({timeout:4000});
    assert.ok(await first.isChecked());
  } finally {
    await page.close();
  }
}

async function checkCatalogRefreshFocus(browser, base) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    let reversed = false, moveToSearch = false;
    const sharedCover = 'https://i0.hdslb.com/qa/shared.jpg';
    await page.route(sharedCover, route => route.abort());
    await page.route(url => url.pathname === '/api/clips', async route => {
      const response = await route.fetch(), result = await response.json();
      for (const item of result.items) item.thumbnail_url = sharedCover;
      if (reversed) {
        result.items.reverse();
        result.groups?.reverse();
      }
      if (moveToSearch) await page.locator('#search').focus();
      await route.fulfill({response, json:result});
    });
    await page.goto(base);

    async function checkReorderedControl(control, rowTitle, leaveRow = false) {
      const titles = page.locator('#clip-rows ' + rowTitle);
      const title = await titles.first().textContent();
      assert.notEqual(await titles.last().textContent(), title);
      const controls = page.locator('#clip-rows [data-' + control + ']');
      await controls.first().focus();
      if (control === 'retry-cover') await page.keyboard.down('Space');
      reversed = !reversed;
      moveToSearch = leaveRow;
      // Returning to the tab triggers the same background refresh without moving focus.
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.waitForFunction(({rowTitle, title}) => {
        const titles = document.querySelectorAll('#clip-rows ' + rowTitle);
        return titles[titles.length - 1]?.textContent === title;
      }, {rowTitle, title});
      const expected = leaveRow ? page.locator('#search') : controls.last();
      assert.equal(await expected.evaluate(el => el === document.activeElement), true,
        leaveRow ? 'Refresh moved focus away from the search field' : 'Lost ' + control + ' focus on ' + title);
      if (control === 'retry-cover') {
        await page.keyboard.up('Space');
        assert.ok(await titles.last().evaluate(el => el === document.activeElement),
          'Retrying a shared cover across a refresh should focus the original song title');
      }
      moveToSearch = false;
    }

    for (const control of ['select', 'play', 'detail', 'bookmark', 'retry-cover']) {
      await checkReorderedControl(control, '.row-title');
    }
    await checkReorderedControl('detail', '.row-title', true);
    const details = page.locator('#clip-rows [data-detail]');
    const dialog = page.locator('#detail-dialog');
    for (const moveFocus of [false, true]) {
      const id = await details.first().getAttribute('data-detail');
      await details.first().press('Enter');
      await dialog.waitFor();
      reversed = !reversed;
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.waitForFunction(id => [...document.querySelectorAll('#clip-rows [data-detail]')].at(-1)?.dataset.detail === id, id);
      if (moveFocus) {
        await dialog.evaluate(el => {el.close();document.querySelector('#search').focus();});
      } else await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const expected = moveFocus ? page.locator('#search') : details.last();
      assert.ok(await expected.evaluate(el => el === document.activeElement),
        'Closing Details after a refresh should return to the same recording unless focus moved');
    }
    await page.locator('#group-songs').check();
    for (const control of ['group', 'select-group', 'play-group']) {
      await checkReorderedControl(control, '.song-group-toggle b');
    }
  } finally {
    await context.close();
  }
}

(async()=>{
  const output=path.resolve('.local/browser-qa');fs.mkdirSync(output,{recursive:true});
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:1000},locale:'zh-CN'});
  const page=await context.newPage();const errors=[];const checks=[];
  page.on('pageerror',error=>errors.push(error.message));
  try {
    await page.goto(process.argv[3] || 'http://127.0.0.1:8766');
    await page.locator('#clip-rows tr').first().waitFor();
    assert.equal(await page.locator('html').getAttribute('lang'),'zh-CN');
    assert.equal(await page.locator('#pet-name').textContent(),'Frida');
    assert.match(await page.locator('#pet-sprite').evaluate(el=>getComputedStyle(el).backgroundImage),/frida\.webp/);
    assert.equal(await page.locator('#clip-rows tr').count(),9);
    assert.deepEqual(await page.locator('.nav-item').evaluateAll(items=>items.map(el=>el.dataset.view)),['catalog','sources']);
    assert.equal(await page.locator('[role=tablist]').count(),0);checks.push('Chinese two-tab interface, included-only default, Frida default');
    assert.equal(await page.locator('#preview-notice').isVisible(),true);
    await page.waitForFunction(()=>[...document.querySelectorAll('.clip-cover img')].every(img=>img.complete&&img.naturalWidth>0));
    assert.equal(await page.locator('.clip-cover img').count(),8);
    assert.equal(await page.locator('.clip-cover[aria-label="暂无封面"]').count(),1);checks.push('Labeled preview, lazy cover thumbnails, missing-cover placeholder');
    await checkCatalogRefreshFocus(browser, page.url());
    checks.push('Background refresh keeps the focused action on the same clip or song group after reordering and respects focus moved to search');
    checks.push('Space retries a shared cover on the original recording across a catalog reorder');
    await checkCoverRecovery(browser, page.url());
    checks.push('Failed covers stay dormant on redraw, recover on reconnect or keyboard retry, and preserve the selected row and missing-cover placeholders');
    const startupJobs=await page.evaluate(async()=>await(await fetch('/api/sync')).json());
    assert.equal(startupJobs.length,1);assert.equal(startupJobs[0].mode,'incremental');assert.equal(startupJobs[0].source_ids.length,6);
    await page.waitForFunction(async()=>{const jobs=await(await fetch('/api/sync')).json();return jobs[0].state==='completed';});
    checks.push('Automatic startup update includes all six enabled sources');
    await checkFastScan(browser, page.url());
    checks.push('A scan completed before the first progress read refreshes titles and keeps the selection');
    await page.screenshot({path:path.join(output,'catalog-desktop.png'),fullPage:true});
    const moonSearch=url=>url.pathname==='/api/clips' && url.searchParams.get('q')==='月亮';
    let heldSearch;
    await page.route(moonSearch,route=>{heldSearch=route;},{times:1});
    await page.evaluate(()=>{
      const search=document.querySelector('#search');search.value='月亮';
      search.dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('[data-view=sources]').click();
    });
    await page.waitForTimeout(350);
    assert.equal(heldSearch,undefined);
    await Promise.all([page.waitForRequest(req=>moonSearch(new URL(req.url()))),page.locator('[data-view=catalog]').click()]);
    await page.locator('[data-view=sources]').click();
    const failedSearch=page.waitForResponse(res=>moonSearch(new URL(res.url())));
    await heldSearch.fulfill({status:503,json:{detail:'片段暂时不可用'}});
    await (await failedSearch).finished();await page.evaluate(()=>new Promise(requestAnimationFrame));
    assert.ok(await page.locator('#notice').isHidden());
    await page.locator('[data-view=catalog]').click();
    await page.waitForFunction(()=>document.querySelectorAll('#clip-rows tr').length===1);
    assert.match(await page.locator('.row-title').textContent(),/月亮/);
    checks.push('Leaving a debounced search skips the hidden read, a late search error stays off Sources, and returning loads the matching song');
    await page.locator('[data-bookmark]').click();await page.waitForTimeout(300);
    await page.locator('#clip-filter').selectOption('bookmarked');await page.waitForTimeout(300);
    assert.equal(await page.locator('#clip-rows tr').count(),1);checks.push('Bookmark filter within clips tab');
    await page.locator('[data-detail]').click();await page.getByRole('dialog',{name:'片段详情',exact:true}).waitFor();
    const openResponse=page.waitForResponse(r=>r.url().includes('/open')&&r.request().method()==='POST');
    await page.locator('#detail-content [data-open]').click();const opened=await (await openResponse).json();
    assert.equal(opened.url,'https://www.bilibili.com/video/BV0000000001/?p=1');checks.push('Open original dispatches the verified part URL to the system-browser endpoint');
    assert.equal(await page.locator('#detail-content a[href="https://fareeda.songlist.cc/"]').textContent(),'CLANNADOR · 小法的歌单 ↗');
    checks.push('Song-list attribution and original-site link in clip details');
    await page.getByText('修改歌名、分组与备注',{exact:true}).click();
    await page.locator('[name=display_song_title]').fill('演示 · 中文修正');await page.locator('[name=notes]').fill('保存中文备注');
    await page.locator('#annotation-form').getByRole('button',{name:'保存修正'}).click();
    await page.locator('#detail-dialog').waitFor({state:'hidden'});
    await page.locator('#search').fill('中文修正');
    await page.locator('.row-title').filter({hasText:'演示 · 中文修正'}).waitFor();
    assert.equal(await page.locator('.row-title').textContent(),'演示 · 中文修正');checks.push('Manual Chinese title/note correction');
    await page.reload();await page.locator('#clip-rows tr').first().waitFor();
    assert.equal(await page.locator('#clip-filter').inputValue(),'bookmarked');
    assert.equal(await page.locator('#clip-rows tr').count(),1);
    assert.equal(await page.evaluate(async()=>(await(await fetch('/api/sync')).json()).length),1);checks.push('Bookmark/filter survives reload without repeating startup scan');
    await page.locator('#clip-filter').selectOption('needs_review');await page.waitForTimeout(300);
    assert.equal(await page.locator('#clip-rows tr').count(),1);
    await page.locator('#select-page').check();await page.locator('[data-bulk=included]').press('Enter');
    await page.locator('#empty-state').waitFor();
    assert.equal(await page.locator('#clip-rows tr').count(),0);
    assert.equal(await page.locator('#select-page').isDisabled(),true,'An empty review page has no clips to select');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'clip-filter');
    checks.push('Reviewing the last clip disables Select page and moves keyboard focus to the filter');
    await page.locator('[data-view=sources]').click();
    const version=(await (await page.request.get(new URL('/api/session',page.url()).href)).json()).version;
    assert.match(version,/^\d+\.\d+\.\d+$/);
    assert.equal((await page.locator('#app-version').textContent()).trim(),'应用版本 v'+version);
    assert.equal(await page.locator('.source-card').count(),6);
    const curatedCard=page.locator('.source-card').filter({has:page.locator('h3',{hasText:'CLANNADOR 歌单'})});
    assert.match(await curatedCard.textContent(),/CLANNADOR 整理/);
    assert.match(await curatedCard.textContent(),/1 首歌 · 1 个 BV 链接/);
    assert.equal(await curatedCard.locator('a').getAttribute('href'),'https://fareeda.songlist.cc/');
    checks.push('Curated song-list source with attribution, counts, and refresh control');
    await page.locator('#add-source').click();
    const sourceName=page.locator('#source-name'),sourceSave=page.locator('#source-form button[type=submit]');
    const sourceUrl=page.locator('#source-url'),singing=page.locator('#singing-collection');
    const unloadGuarded=()=>page.evaluate(()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
    assert.equal(await unloadGuarded(),false);
    await sourceName.fill('未保存的来源');
    assert.equal(await unloadGuarded(),true,'An unsaved source name must guard reload');
    const warning=page.waitForEvent('dialog',{timeout:5000});
    await page.evaluate(()=>{setTimeout(()=>location.reload(),0);});
    const prompt=await warning;
    await prompt.dismiss();assert.equal(prompt.type(),'beforeunload');
    assert.equal(await sourceName.inputValue(),'未保存的来源');
    await sourceName.fill('');assert.equal(await unloadGuarded(),false);
    await sourceUrl.fill('123456');assert.equal(await unloadGuarded(),true);
    await sourceUrl.fill('');assert.equal(await unloadGuarded(),false);
    const modifier=process.platform==='darwin'?'Meta':'Control';
    const enterText=async(field,value)=>{await field.press(modifier+'+a');await page.keyboard.insertText(value);};
    const name='测试来源'+'歌'.repeat(114)+'𠮷🎵';
    const prefix='https://space.bilibili.com/123?share=',suffix='&fid=456';
    const url=prefix+'🎵'.repeat(10)+'x'.repeat(990-prefix.length-suffix.length)+suffix;
    const creates=[];
    const trackCreate=req=>{if(req.method()==='POST' && new URL(req.url()).pathname==='/api/sources')creates.push(req.postDataJSON());};
    page.on('request',trackCreate);
    await enterText(sourceName,name+'春');await enterText(sourceUrl,url+'#');
    const sourceError=page.locator('#source-form-error');
    await sourceSave.click();assert.match(await sourceError.innerText(),/120/);
    assert.equal(await sourceName.inputValue(),name+'春');assert.equal(await sourceUrl.inputValue(),url+'#');
    await enterText(sourceName,name+'夏');assert.match(await sourceError.innerText(),/120/);
    await enterText(sourceName,' '+name+' ');assert.equal(await sourceError.textContent(),'');
    await sourceSave.click();assert.match(await sourceError.innerText(),/1000|1,000/);
    assert.equal(await sourceUrl.inputValue(),url+'#');assert.deepEqual(creates,[]);
    await enterText(sourceUrl,url);assert.equal(await sourceError.textContent(),'');
    await singing.check();await sourceSave.click();
    const newSource=page.locator('.source-card').filter({has:page.locator('h3',{hasText:'测试来源'})});
    await newSource.locator('[data-edit-source]').click();
    await page.getByRole('dialog',{name:'编辑来源',exact:true}).waitFor();
    page.off('request',trackCreate);assert.deepEqual(creates,[{display_name:name,url,singing_collection:true}]);
    assert.equal(await singing.isChecked(),true);
    const collectionUrl=await sourceUrl.inputValue();
    assert.equal(collectionUrl,'https://space.bilibili.com/123/favlist?fid=456');
    checks.push('Oversized source fields stay editable without a write; full Unicode names and links save with the correct favorites folder ID');
    const sourcePath='/api/sources/'+await newSource.locator('[data-edit-source]').getAttribute('data-edit-source');
    const nextSourcePatch=()=>page.waitForRequest(req=>new URL(req.url()).pathname===sourcePath && req.method()==='PATCH');
    await sourceUrl.press(modifier+'+a');await sourceUrl.press('Backspace');
    assert.equal(await sourceUrl.inputValue(),'');assert.equal(await singing.isDisabled(),true);
    assert.equal(await unloadGuarded(),true);
    await sourceUrl.press(modifier+'+z');
    assert.equal(await sourceUrl.inputValue(),collectionUrl);assert.equal(await singing.isChecked(),true);
    assert.equal(await unloadGuarded(),false);
    await singing.uncheck();assert.equal(await unloadGuarded(),true);
    await singing.check();assert.equal(await unloadGuarded(),false);
    await page.locator('#source-name').fill('测试来源 · 改名');
    const rename=nextSourcePatch();await sourceSave.click();
    assert.deepEqual((await rename).postDataJSON(),{display_name:'测试来源 · 改名',expected:{canonical_url:collectionUrl,display_name:name}});
    await newSource.getByRole('heading',{name:'测试来源 · 改名',exact:true}).waitFor();
    await newSource.locator('[data-edit-source]').click();
    assert.equal(await singing.isChecked(),true);
    await singing.uncheck();await sourceUrl.fill('');await sourceUrl.fill(collectionUrl);
    assert.equal(await singing.isChecked(),false);await singing.check();
    checks.push('Undoing a source URL edit preserves its singing-collection setting and an explicit uncheck survives retyping');
    await sourceUrl.fill('https://space.bilibili.com/99887766');
    assert.equal(await singing.isDisabled(),true);assert.equal(await singing.isChecked(),false);
    await sourceUrl.fill('https://www.bilibili.com/medialist/play/123?business=space_series&business_id=456');
    assert.equal(await singing.isEnabled(),true);
    await sourceUrl.fill('99887766');assert.equal(await singing.isDisabled(),true);
    const retarget=nextSourcePatch();await sourceSave.click();await page.waitForSelector('#source-dialog',{state:'hidden'});
    assert.equal(await unloadGuarded(),false);
    assert.equal((await retarget).postDataJSON().singing_collection,false);
    assert.equal(await page.locator('.source-card').count(),7);checks.push('Source editing clears collection-only evidence when the URL changes to an uploader');
    let sourcePosts=0, releaseSource;
    const sourceGate=new Promise(resolve=>{releaseSource=resolve;});
    const sourcesEndpoint='**/api/sources';
    await page.route(sourcesEndpoint,async route=>{
      if(route.request().method()!=='POST')return route.continue();
      sourcePosts++;await sourceGate;return route.continue();
    });
    await page.locator('#add-source').click();
    await page.locator('#source-name').fill('延迟保存的来源');
    await sourceUrl.fill('ＵＩＤ：１２３４５６７９');
    const form=page.locator('#source-form'),saveSource=form.locator('[type=submit]');
    const pending=page.waitForRequest(req=>new URL(req.url()).pathname==='/api/sources' && req.method()==='POST');
    await form.evaluate(el=>{el.requestSubmit();el.requestSubmit();});await pending;
    assert.equal(await saveSource.isDisabled(),true);
    assert.equal(await unloadGuarded(),true);
    await form.getByRole('button',{name:'取消'}).click();
    assert.equal(await unloadGuarded(),false);
    await page.locator('#add-source').click();
    await page.locator('#source-name').fill('新的草稿');
    await sourceUrl.fill('UID: 111333');
    await page.route(url=>url.pathname==='/api/overview',route=>route.fulfill({status:503,json:{detail:'暂时无法读取列表'}}),{times:1});
    releaseSource();
    await page.locator('#notice').filter({hasText:'来源已保存，列表暂时未能刷新。'}).waitFor();
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await page.locator('.source-card h3').filter({hasText:'延迟保存的来源'}).waitFor({state:'attached'});
    assert.ok(await page.locator('#notice').isHidden());
    checks.push('The next successful poll clears a source list refresh warning without repeating the save');
    assert.equal(sourcePosts,1);
    assert.equal(await form.isVisible(),true);assert.equal(await saveSource.isEnabled(),true);
    assert.equal(await page.locator('#source-name').inputValue(),'新的草稿');
    assert.equal(await sourceUrl.inputValue(),'UID: 111333');
    await page.unroute(sourcesEndpoint);
    const failedSaves=[];
    await page.route(sourcesEndpoint,async route=>{
      failedSaves.push(route.request().postDataJSON());
      const retry=failedSaves.length===2;
      if(retry)await sourceUrl.focus();
      await route.fulfill({status:503,json:{detail:retry?'重试保存失败':'来源暂时无法保存'}});
    },{times:2});
    await saveSource.focus();await page.keyboard.down('Enter');
    await page.getByText('来源暂时无法保存',{exact:true}).waitFor();
    assert.equal(await saveSource.isEnabled(),true);assert.equal(await sourceUrl.inputValue(),'UID: 111333');
    assert.equal(await saveSource.evaluate(el=>el===document.activeElement),true,'A failed save keeps Enter available for retry');
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    await form.locator('[type=submit]:enabled').waitFor();
    assert.equal(await sourceError.textContent(),'来源暂时无法保存');
    assert.equal(failedSaves.length,1);
    await page.keyboard.down('Enter');await page.getByText('重试保存失败',{exact:true}).waitFor();
    assert.equal(await sourceUrl.evaluate(el=>el===document.activeElement),true);
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.equal(await sourceError.textContent(),'重试保存失败');
    assert.equal(failedSaves.length,2);assert.deepEqual(failedSaves[1],failedSaves[0]);
    checks.push('Only a fresh Enter retries a failed save, even when focus moves from Save to the source URL');
    assert.equal(await unloadGuarded(),true);
    await form.getByRole('button',{name:'取消'}).click();
    assert.equal(await unloadGuarded(),false);
    checks.push('Reload warns about source drafts and pending saves, then stays quiet after undo, save or cancel');
    checks.push('A labelled full-width UID saves once; a delayed save leaves a second source draft intact and a failed save keeps it editable');
    const secondTab=await page.context().newPage();
    try{
      const sourceCard=(tab,name)=>tab.locator('.source-card').filter({has:tab.getByRole('heading',{name,exact:true})});
      const editor=tab=>tab.locator('#source-form'),save=tab=>editor(tab).locator('[type=submit]').click();
      const oldName='延迟保存的来源',newName='另一页修改的名称';
      await sourceCard(page,oldName).locator('[data-edit-source]').click();
      await sourceUrl.fill('https://space.bilibili.com/123/lists/98765?type=season');
      await save(page);await page.locator('#source-dialog').waitFor({state:'hidden'});
      await secondTab.goto(new URL('/#sources',page.url()).href);
      await sourceCard(page,oldName).locator('[data-edit-source]').click();
      await sourceCard(secondTab,oldName).locator('[data-edit-source]').click();
      await secondTab.locator('#source-name').fill(newName);await save(secondTab);
      await secondTab.locator('#source-dialog').waitFor({state:'hidden'});
      await singing.check();await save(page);await page.locator('#source-dialog').waitFor({state:'hidden'});
      await sourceCard(page,newName).locator('[data-edit-source]').click();
      assert.equal(await singing.isChecked(),true);
      await sourceUrl.fill('UID: 987650001');
      await sourceCard(secondTab,newName).locator('[data-edit-source]').click();
      await secondTab.locator('#source-url').fill('UID: 987650002');await save(secondTab);
      await secondTab.locator('#source-dialog').waitFor({state:'hidden'});
      await save(page);await page.locator('#source-form-error').filter({hasText:/其他页面更改/}).waitFor();
      assert.equal(await sourceUrl.inputValue(),'UID: 987650001');
      await sourceUrl.fill('UID: 987650003');assert.match(await sourceError.textContent(),/其他页面更改/);
      await editor(page).getByRole('button',{name:'取消'}).click();
      await sourceCard(page,newName).locator('[data-edit-source]').click();
      assert.match(await sourceUrl.inputValue(),/987650002$/);
      await editor(page).getByRole('button',{name:'取消'}).click();
      checks.push('Two source editors merge name and singing-collection changes; a stale retarget keeps its draft and leaves the saved UID intact');
    }finally{await secondTab.close();}
    await page.locator('#sync-button').click();await page.waitForTimeout(150);
    await page.locator('#job-banner').waitFor({state:'visible'});await page.locator('[data-cancel]').first().click();
    await page.waitForFunction(()=>/已取消|已完成/.test(document.querySelector('#job-history').textContent),{timeout:8000});
    assert.match(await page.locator('#job-history').textContent(),/已取消|已完成/);checks.push('Job status and cancellation');
    await page.screenshot({path:path.join(output,'sources-desktop.png'),fullPage:true});
    // Directly exercise the exported layout math in the actual browser module.
    assert.deepEqual(await page.evaluate(async()=>{const m=await import('/pet.js');return [m.spriteVersion(1536,1872),m.spriteVersion(1536,2288),m.directionIndex(0,-100),m.directionIndex(100,0),m.directionIndex(0,100),m.directionIndex(-100,0)];}),[1,2,0,4,8,12]);
    const sprite=await page.evaluate(async()=>{
      const image=await createImageBitmap(await(await fetch('/assets/frida.webp')).blob());
      const canvas=document.createElement('canvas');canvas.width=1536;canvas.height=1872;
      canvas.getContext('2d').drawImage(image,0,0);image.close();
      return canvas.toDataURL('image/png').split(',')[1];
    });
    const petSettings=page.locator('#pet-settings'),petDialog=page.getByRole('dialog',{name:'桌面小伙伴',exact:true});
    const holdEnter=async()=>{
      await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    };
    await petSettings.focus();await holdEnter();
    assert.ok(await petDialog.isVisible());
    assert.ok(await petDialog.locator('.close-dialog').first().evaluate(el=>el===document.activeElement));
    await holdEnter();
    assert.ok(await petDialog.isHidden());
    assert.ok(await petSettings.evaluate(el=>el===document.activeElement));
    checks.push('Holding Enter opens or closes pet settings once and keeps focus on the next control');
    await petSettings.click();
    await page.keyboard.press('Tab');
    const importPet=petDialog.getByRole('button',{name:'选择宠物文件',exact:true});
    assert.ok(await importPet.evaluate(el=>el===document.activeElement));
    const choosingPet=page.waitForEvent('filechooser');
    await page.keyboard.press('Enter');
    const petFiles=await choosingPet;
    assert.ok(petFiles.isMultiple());
    await petFiles.setFiles([{name:'v1-test.png',mimeType:'image/png',buffer:Buffer.from(sprite,'base64')},{name:'pet.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({displayName:'V1 测试',spriteVersionNumber:1}))}]);
    await page.waitForFunction(()=>document.querySelector('#pet-name').textContent==='V1 测试');
    assert.ok(await importPet.evaluate(el=>el===document.activeElement));
    checks.push('Tab and Enter open the pet file picker and keep focus after importing a sprite and its settings');
    await page.locator('#pet-dialog .close-dialog').last().click();await page.reload();
    await page.waitForFunction(()=>document.querySelector('#pet-name').textContent==='V1 测试');checks.push('v1 import and IndexedDB persistence');
    await page.locator('#pet-settings').click();await page.locator('#pet-files').setInputFiles([{name:'bad.png',mimeType:'image/png',buffer:Buffer.from('not an image')}]);
    await page.waitForFunction(()=>document.querySelector('#pet-message').textContent.includes('不是 PNG'));checks.push('Invalid pet rejection');
    const [opaque,missingFrame]=await page.evaluate(()=>{
      const canvas=document.createElement('canvas');canvas.width=1536;canvas.height=2288;
      const ctx=canvas.getContext('2d'),png=()=>canvas.toDataURL().split(',')[1];
      ctx.fillRect(0,0,canvas.width,canvas.height);
      const solid=png();
      ctx.clearRect(7*192,10*208,192,208);
      return [solid,png()];
    });
    for(const [image,reason] of [[opaque,'透明背景'],[missingFrame,'第 11 行第 8 帧为空']]){
      await page.locator('#pet-files').setInputFiles({name:'invalid.png',mimeType:'image/png',buffer:Buffer.from(image,'base64')});
      await page.waitForFunction(text=>document.querySelector('#pet-message').textContent.includes(text),reason);
      assert.equal(await page.locator('#pet-name').textContent(),'V1 测试');
    }
    checks.push('Opaque sheets and a missing final frame are rejected without replacing the saved pet');
    await page.locator('#pet-files').setInputFiles([{name:'frida.webp',mimeType:'image/webp',buffer:fs.readFileSync(path.resolve('frontend/assets/frida.webp'))}]);
    await page.waitForFunction(()=>document.querySelector('#pet-message').textContent.includes('（v2）'));checks.push('v2 import');
    await page.locator('#pet-reset').click();await page.waitForFunction(()=>document.querySelector('#pet-name').textContent==='Frida');
    await page.locator('#pet-dialog .close-dialog').last().click();checks.push('Restore default Frida');
    await page.locator('[data-view=catalog]').click();await page.waitForTimeout(300);
    assert.equal(await page.locator('#clip-filter').inputValue(),'needs_review');
    await page.locator('#clip-filter').selectOption('included');await page.waitForTimeout(300);
    await page.setViewportSize({width:390,height:844});await page.waitForTimeout(200);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:path.join(output,'catalog-mobile.png'),fullPage:true});checks.push('390px mobile viewport without page overflow');
    await page.emulateMedia({reducedMotion:'reduce'});await page.waitForTimeout(150);
    assert.equal(await page.locator('#pet-sprite').evaluate(el=>getComputedStyle(el).backgroundPosition),'0px 0px');checks.push('Reduced-motion support');
    assert.deepEqual(errors,[]);checks.push('No browser JavaScript errors');
    fs.writeFileSync(path.join(output,'results.json'),JSON.stringify({passed:checks.length,checks,errors},null,2));
    console.log(JSON.stringify({passed:checks.length,checks,errors},null,2));
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
