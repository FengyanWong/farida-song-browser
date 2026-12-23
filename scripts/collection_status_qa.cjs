// Collection-status browser regression checks. Runs an isolated local database;
// all account/status responses are fixtures and external requests are blocked.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {spawn,spawnSync}=require('node:child_process');
const {chromium}=require(process.argv[2]||process.env.FARIDA_PLAYWRIGHT_PATH||'playwright');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await check())return;await delay(100);}throw Error('Collection status check timed out');}
(async()=>{
  const root=path.resolve('.local/collection-status-qa');fs.mkdirSync(root,{recursive:true});
  const output=fs.mkdtempSync(path.join(root,'run-'));
  const listener=net.createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  const base=`http://127.0.0.1:${port}`,exe=process.argv[3];
  const args=[...(exe?[]:['-X','utf8',path.resolve('run.py')]),'--no-browser','--no-startup-scan','--port',String(port),'--data-dir',path.join(output,'数据')];
  const service=spawn(path.resolve(exe||'.venv/Scripts/python.exe'),args,{cwd:path.resolve('.'),stdio:'ignore',windowsHide:true});
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({locale:'zh-CN',timezoneId:'Asia/Shanghai',viewport:{width:1440,height:1000}});
  const page=await context.newPage(),checks=[],errors=[],resumeRequests=[],cancelRequests=[];
  const pass=message=>{checks.push(message);console.log('Passed: '+message);};
  page.on('pageerror',error=>errors.push(error.message));
  try{
    await until(async()=>{assert.equal(service.exitCode,null);try{return(await fetch(base+'/api/health')).ok;}catch{return false;}});
    const overview=await(await fetch(base+'/api/overview')).json();
    const uploaders=overview.sources.filter(source=>source.source_type==='uploader');
    const search=overview.sources.find(source=>source.source_type==='search');
    assert.equal(uploaders.length,4);assert.ok(search);
    const [complete,paused,unstarted,legacy]=uploaders;
    const initials=['𠮷','e\u0301','普'];
    [complete,unstarted,legacy].forEach((source,i)=>{source.display_name=initials[i]+'测试来源';});
    const stamp='2026-10-22T09:25:00+00:00',success='2026-10-20T10:15:00+00:00';
    const restricted={source_id:paused.id,category:'restricted',upstream_code:-412,message:'test restriction',retry_at:'2026-09-06T10:01:30+00:00'};
    const unavailable={bvid:'BV0000000123',category:'unavailable',upstream_code:-404};
    const freshStatus={state:'idle',last_success_at:null,last_attempt_at:null,finished_at:null,processed:0,added_clips:null,added_included:null,skipped:0,error:null,job_id:null,mode:null,current_page:null,scope:null,can_resume:false,unavailable:[]};
    for(const source of overview.sources)source.collection_status={...freshStatus};
    const indexed=overview.sources.find(source=>source.source_type==='songlist');
    indexed.collection_status={...freshStatus,state:'not_started',index_fetched_at:stamp,added_clips:0,added_included:0};
    Object.assign(complete,{last_refresh_at:success,verification_status:'verified'});
    complete.collection_status={...freshStatus,state:'completed',last_success_at:success,last_attempt_at:stamp,finished_at:stamp,processed:24,added_clips:2,added_included:1,job_id:'status-task',mode:'incremental'};
    paused.collection_status={...freshStatus,state:'paused',last_success_at:success,last_attempt_at:stamp,finished_at:stamp,processed:8,added_clips:3,added_included:2,skipped:1,error:restricted,job_id:'status-task',mode:'full',current_page:2,can_resume:true,unavailable:[unavailable]};
    unstarted.collection_status={...freshStatus,state:'not_started',added_clips:0,added_included:0,job_id:'status-task',mode:'full',can_resume:true};
    legacy.collection_status={...freshStatus,state:'completed',last_success_at:success,last_attempt_at:success,finished_at:success,processed:18,job_id:'legacy-task',mode:'full'};
    search.collection_status={...freshStatus,state:'completed',last_success_at:success,last_attempt_at:stamp,finished_at:stamp,processed:20,added_clips:0,added_included:0,job_id:'search-task',mode:'incremental',scope:'discovery'};
    const cp=(source,state)=>({state,source_url:source.canonical_url,processed:source.collection_status.processed,added_clips:source.collection_status.added_clips,added_included:source.collection_status.added_included,unavailable:source.collection_status.unavailable,current_page:source.collection_status.current_page});
    const task={id:'status-task',state:'paused',mode:'full',source_ids:[complete.id,paused.id,unstarted.id],started_at:stamp,finished_at:stamp,processed:32,cancel_requested:0,errors:[restricted],checkpoints:{[complete.id]:cp(complete,'completed'),[paused.id]:cp(paused,'failed'),[unstarted.id]:cp(unstarted,'pending')}};
    overview.jobs=[task,{...task,id:'older-stale',state:'failed',source_ids:[complete.id],errors:[],checkpoints:{[complete.id]:{state:'failed',unavailable:[{...unavailable,bvid:'BV0000000999'}]}}}];
    let holdNextOverview=false, heldOverview=null, failNextOverview=false;
    let toggleWrites=0, firstToggle, firstCancel;
    async function holdPoll() {
      holdNextOverview=true;heldOverview=null;
      await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
      await until(()=>heldOverview!==null);
      return heldOverview;
    }
    async function deliver(route, response) {
      await Promise.all([
        page.waitForEvent('requestfinished', request=>request===route.request()),
        route.fulfill(response),
      ]);
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    }
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==base)return route.abort();
      if(url.pathname.startsWith('/api/auth'))return route.fulfill({json:{state:'connected',stored:true,account:{uid:'123',name:'👩🏽‍🎤采集状态测试'},message:''}});
      if(url.pathname==='/api/overview'){
        if(holdNextOverview){holdNextOverview=false;heldOverview=route;return;}
        if(failNextOverview){failNextOverview=false;return route.fulfill({status:503,json:{detail:'测试失败'}});}
        return route.fulfill({json:overview});
      }
      if(url.pathname==='/api/sources/'+legacy.id && route.request().method()==='PATCH'){
        legacy.enabled=route.request().postDataJSON().enabled;
        if(++toggleWrites===1){firstToggle=route;return;}
        return route.fulfill({json:legacy});
      }
      if(url.pathname==='/api/sync/status-task/resume'){
        resumeRequests.push(url.pathname);task.state='running';task.errors=[];task.finished_at=null;
        task.checkpoints[paused.id].state='running';task.checkpoints[paused.id].current_page=3;task.processed=35;
        Object.assign(paused.collection_status,{state:'running',error:null,finished_at:null,processed:11,current_page:3,can_resume:false});
        Object.assign(unstarted.collection_status,{state:'queued',can_resume:false});
        return route.fulfill({json:task});
      }
      if(/^\/api\/sync\/[^/]+\/cancel$/.test(url.pathname) && route.request().method()==='POST'){
        cancelRequests.push(url.pathname);
        if (cancelRequests.length===1) {firstCancel=route;return;}
        return route.fulfill({json:{}});
      }
      if(url.pathname.startsWith('/api/sync'))return route.fulfill({status:409,json:{detail:'QA prevents upstream collection'}});
      return route.continue();
    });
    const songlist=overview.sources.find(source=>source.source_type==='songlist');
    const missingPath='/api/sources/'+songlist.id+'/missing-links', missingRequests=[], scanRequests=[];
    page.on('request',request=>{
      const url=new URL(request.url());
      if(url.pathname===missingPath)missingRequests.push(url.search);
      if(url.pathname==='/api/sync' && request.method()==='POST')scanRequests.push(request.postDataJSON());
    });
    await page.goto(base+'/#sources');await page.locator('.source-card').first().waitFor();
    const card=source=>page.locator('.source-card').filter({has:page.locator(`[data-scan-source="${source.id}"]`)});
    const text=source=>card(source).textContent();
    const avatars=await Promise.all([complete,unstarted,legacy].map(source=>card(source).locator('.source-avatar').textContent()));
    assert.deepEqual([...avatars,await page.locator('#account-avatar').textContent()],[...initials,'👩🏽‍🎤']);
    pass('Source and account avatars keep the complete first character for supplementary Han, combining accents, joined emoji and ordinary Chinese');
    const completedText=await text(complete);
    assert.match(completedText,/更新完成/);assert.match(completedText,/上次成功更新：2026/);
    assert.match(completedText,/新增 2 个片段.*其中 1 个已收录/);
    assert.match(completedText,/本次检查最近投稿/);
    assert.equal(await card(complete).locator('[data-resume]').count(),0);
    assert.equal(await card(complete).locator('.unavailable-videos').count(),0);
    assert.doesNotMatch(completedText,/BV0000000999/);
    pass('Completed source shows success date and new clips without a retry button or stale skipped videos from another job');
    const pausedText=await text(paused);
    assert.match(pausedText,/访问受限，已暂停/);assert.match(pausedText,/新增 3 个片段.*其中 2 个已收录/);
    assert.match(pausedText,/上次成功更新：2026/);assert.match(pausedText,/B站暂时限制访问/);assert.match(pausedText,/18:01:30（本机时间）后点击「继续任务」/);
    assert.match(pausedText,/跳过 1 个不可访问视频/);assert.match(pausedText,/BV0000000123/);
    assert.equal(await card(paused).locator('[data-resume]').isEnabled(),true);
    assert.match(await page.locator('#job-banner').textContent(),/新增 5 个片段（已收录 3）/);
    pass('Paused partial collection retains previous success and additions, lists unavailable videos, and explains how to retry');
    assert.match(await text(indexed),/视频资料待补全/);
    assert.match(await text(indexed),/整理歌单已更新/);
    const unstartedText=await text(unstarted),legacyText=await text(legacy);
    assert.match(unstartedText,/本次尚未执行/);assert.match(unstartedText,/前序来源停止/);
    assert.doesNotMatch(unstartedText,/最近尝试|旧任务/);assert.match(unstartedText,/新增 0 个片段/);
    assert.match(legacyText,/旧任务未记录新增数/);assert.doesNotMatch(legacyText,/新增 0 个片段/);
    assert.match(await text(search),/标签搜索仅检查限定页数，不代表全部视频/);
    pass('Unstarted sources are distinct from legacy unknown counts, and tag discovery explains its bounded coverage');
    const bannerButton=page.locator('#job-banner button');
    const bannerStatus=page.locator('#job-banner b');
    const bannerFocused=()=>bannerButton.evaluate(button=>button===document.activeElement);
    const updateBanner=async job=>deliver(await holdPoll(),{json:{...overview,jobs:[job,...overview.jobs.slice(1)]}});
    const checkpoints=structuredClone(task.checkpoints);
    checkpoints[complete.id].unavailable=[{...unavailable,upstream_code:62012},{...unavailable,bvid:'BV0000000456',upstream_code:62004}];
    const pausedStatus=await bannerStatus.elementHandle();
    await bannerButton.focus();await updateBanner({...task,processed:33,checkpoints});
    assert.ok(await pausedStatus.evaluate(el=>el.isConnected),'Skipped videos changed but the live pause message did not');
    assert.ok(await bannerFocused(),'Resume should keep focus for the same job');
    const skipped=page.locator('#job-history details').filter({hasText:unavailable.bvid});
    assert.match(await skipped.locator('summary').textContent(),/已跳过 2 个不可访问视频/);
    assert.deepEqual(await skipped.locator('li').allTextContents(),[
      unavailable.bvid+' · 视频不存在或已移除','BV0000000456 · 视频审核中',
    ]);
    pass('Job history lists a skipped video once in first-seen order with the last reported reason');
    const running={...task,state:'running'};
    await updateBanner(running);assert.equal(await bannerButton.getAttribute('data-cancel'),task.id);
    assert.equal(await bannerFocused(),false,'A focused Resume must not transfer to Cancel');
    await bannerButton.focus();await page.keyboard.down('Space');
    await updateBanner({...running,id:'replacement-task'});
    assert.equal(await bannerFocused(),false,'Cancel must not transfer to a different job');
    await page.keyboard.up('Space');await updateBanner(running);
    assert.deepEqual(cancelRequests,[],'Releasing Space must not cancel a replacement job');
    await bannerButton.focus();await page.keyboard.down('Space');await updateBanner({...running,processed:34});
    assert.ok(await bannerFocused(),'Cancel should keep focus after a progress update');
    await page.keyboard.up('Space');await until(()=>firstCancel);
    await updateBanner({...running,processed:35});
    assert.ok(await bannerFocused());
    assert.equal(await bannerButton.getAttribute('aria-disabled'),'true');
    await page.keyboard.press('Enter');
    await deliver(firstCancel,{status:503,json:{detail:'暂时无法取消采集'}});
    await page.locator('#notice').filter({hasText:'暂时无法取消采集'}).waitFor();
    assert.deepEqual(cancelRequests,['/api/sync/'+task.id+'/cancel']);
    pass('A Space press spanning a progress update cancels the same job once and leaves replacement jobs alone');
    assert.ok(await bannerFocused());
    await page.keyboard.press('Enter');
    await page.locator('#job-banner [data-resume]').waitFor();
    assert.deepEqual(cancelRequests,Array(2).fill('/api/sync/'+task.id+'/cancel'));
    assert.ok(await page.locator('#notice').isHidden());
    assert.ok(await page.locator('#toast').isHidden());
    pass('Retrying Cancel with Enter clears the failed scan cancellation warning and toast');
    const historyResumes=page.locator('#job-history [data-resume]');
    const historyOrder=()=>historyResumes.evaluateAll(buttons=>buttons.map(button=>button.dataset.resume));
    const jobOrder=overview.jobs.map(job=>job.id);
    assert.deepEqual(await historyOrder(),jobOrder);
    await historyResumes.first().focus();
    const reordered={...overview,jobs:[...overview.jobs].reverse()};
    await deliver(await holdPoll(),{json:reordered});
    assert.deepEqual(await historyOrder(),[...jobOrder].reverse());
    assert.equal(await historyResumes.last().evaluate(button=>button===document.activeElement),true,
      'Resume focus should follow the same job when history rows move');
    const originalOrderPoll=await holdPoll();
    await historyResumes.first().focus();
    await deliver(originalOrderPoll,{json:overview});
    assert.deepEqual(await historyOrder(),jobOrder);
    assert.equal(await historyResumes.last().evaluate(button=>button===document.activeElement),true,
      'A pending refresh should preserve the newly focused job');
    pass('A history refresh keeps Resume focus on the selected job as rows move, including focus changed during the request');
    const sourceDialog=page.locator('#source-dialog'), sourceName=sourceDialog.locator('#source-name');
    async function escapeEditor() {
      await page.keyboard.press('Escape');await sourceDialog.waitFor({state:'hidden'});
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    }
    function closeThenFocus(edit, reopen) {
      return edit.evaluate((button,reopen)=>{
        const dialog=document.querySelector('#source-dialog');
        const closed=new Promise(done=>dialog.addEventListener('close',()=>done(),{once:true}));
        dialog.querySelector('.close-dialog').click();
        button.focus();
        if(reopen)button.click();
        return closed;
      },reopen);
    }
    const pausedEdit=card(paused).locator('[data-edit-source]'), completeEdit=card(complete).locator('[data-edit-source]');
    await pausedEdit.focus();await page.keyboard.down('Space');
    await deliver(await holdPoll(),{json:{...overview,sources:[...overview.sources].reverse()}});
    await page.keyboard.up('Space');
    assert.ok(await sourceDialog.isVisible(),'Space should still edit the same source after a reorder');
    assert.equal(await sourceName.inputValue(),paused.display_name);
    await escapeEditor();
    await pausedEdit.focus();await page.keyboard.down('Space');
    const retargeted={...paused,uid:'777777',canonical_url:'https://space.bilibili.com/777777'};
    await deliver(await holdPoll(),{json:{...overview,sources:overview.sources.map(s=>s===paused?retargeted:s)}});
    await page.keyboard.down('Space');await page.keyboard.up('Space');
    assert.ok(await sourceDialog.isHidden(),'Space must not transfer to a different source URL');
    await deliver(await holdPoll(),{json:overview});
    pass('Space opens the intended source after a reorder and ignores a retargeted card, even on key repeat');
    async function holdEnter(){
      await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    }
    await pausedEdit.focus();await holdEnter();
    assert.ok(await sourceDialog.isVisible(),'Holding Enter on Edit must not submit the source form');
    assert.ok(await sourceName.evaluate(input=>input===document.activeElement));
    await holdEnter();
    assert.ok(await sourceDialog.isHidden(),'Holding Enter on the unchanged name must not reopen the editor');
    assert.ok(await pausedEdit.evaluate(button=>button===document.activeElement));
    pass('Holding Enter opens the source editor once and a new press submits the unchanged form once');
    await page.locator('#add-source').focus();await holdEnter();
    await page.keyboard.insertText('新来源');
    assert.equal(await sourceName.inputValue(),'新来源');
    await escapeEditor();
    await pausedEdit.press('Enter');
    assert.equal(await sourceName.evaluate(input=>input===document.activeElement),true);
    assert.equal(await sourceName.inputValue(),paused.display_name);
    pass('Add and Edit Source accept keyboard input in the name field as soon as the dialog opens');
    await sourceName.fill('未保存的名称');
    complete.submissions++;
    await deliver(await holdPoll(),{json:overview});
    assert.equal(await sourceName.inputValue(),'未保存的名称');
    assert.equal(await sourceName.evaluate(input=>input===document.activeElement),true);
    await escapeEditor();
    assert.equal(await pausedEdit.evaluate(button=>button===document.activeElement),true,
      'Closing after a refresh should return focus to the edited source');
    await pausedEdit.click();
    await closeThenFocus(completeEdit,true);
    assert.equal(await sourceName.inputValue(),complete.display_name);
    assert.equal(await sourceDialog.evaluate(dialog=>dialog.contains(document.activeElement)),true);
    complete.submissions++;
    await deliver(await holdPoll(),{json:overview});
    await escapeEditor();
    assert.equal(await completeEdit.evaluate(button=>button===document.activeElement),true);
    await pausedEdit.click();
    await deliver(await holdPoll(),{json:{...overview,sources:overview.sources.filter(source=>source!==paused)}});
    await escapeEditor();
    assert.equal(await page.locator('#add-source').evaluate(button=>button===document.activeElement),true,
      'A removed source should return focus to Add Source');
    await completeEdit.click();
    await deliver(await holdPoll(),{json:overview});
    await closeThenFocus(pausedEdit,false);
    assert.equal(await pausedEdit.evaluate(button=>button===document.activeElement),true,
      'Closing should preserve focus moved to another card');
    pass('Closing the editor after a source refresh returns focus to the edited card, including after immediately opening a different source');
    await card(complete).locator('[data-scan-source]').evaluate(button=>{
      button.click();button.click();document.querySelector('#sync-button').click();
    });
    await page.locator('#notice').filter({hasText:'QA prevents upstream collection'}).waitFor();
    assert.deepEqual(scanRequests,[{mode:'incremental',source_ids:[String(complete.id)]}]);
    const scanAction=url=>url.pathname==='/api/sync' || url.pathname.endsWith('/resume');
    let attempts=0;
    await page.route(scanAction,route=>route.fulfill({status:503,json:{detail:'采集失败 '+(++attempts)}}));
    const notice=page.locator('#notice');
    for (const button of [page.locator('#sync-button'),card(complete).locator('[data-full-source]'),bannerButton]) {
      const first=attempts+1;
      await button.focus();await page.keyboard.down('Enter');
      await notice.filter({hasText:'采集失败 '+first}).waitFor();
      await page.keyboard.down('Enter');await page.keyboard.up('Enter');
      assert.equal(await notice.textContent(),'采集失败 '+first);
      await page.keyboard.press('Enter');
      await notice.filter({hasText:'采集失败 '+(first+1)}).waitFor();
    }
    await page.unroute(scanAction);
    assert.equal(attempts,6);
    pass('Only a fresh Enter press retries a failed update, full scan or resume');
    const sourceSkipped=card(paused).locator('.unavailable-videos');
    const oldJobSkipped=page.locator('#job-history details').filter({hasText:'BV0000000999'});
    const currentJobSkipped=page.locator('#job-history details').filter({hasText:unavailable.bvid});
    for(const [list,snapshot] of [[sourceSkipped,reordered],[currentJobSkipped,overview]]){
      await list.locator('summary').focus();await page.keyboard.down('Space');
      await deliver(await holdPoll(),{json:snapshot});
      await page.keyboard.up('Space');
      assert.ok(await list.evaluate(el=>el.open && el.querySelector('summary')===document.activeElement));
      assert.equal(await oldJobSkipped.evaluate(el=>el.open),false);
      await page.keyboard.press('Space');
      assert.equal(await list.evaluate(el=>el.open),false);
    }
    pass('Space opens the intended skipped-video list across a refresh of source cards or job history');
    await sourceSkipped.locator('summary').focus();await holdEnter();
    await oldJobSkipped.locator('summary').click();
    await page.route(scanAction,route=>route.fulfill({status:503,json:{detail:'暂时无法继续采集'}}),{times:1});
    await bannerButton.press('Enter');
    await page.locator('#toast').filter({hasText:'暂时无法继续采集'}).waitFor();
    const previousOverview=structuredClone(overview), pendingPoll=await holdPoll();
    await card(paused).locator('[data-resume]').evaluate(button=>{
      button.click();document.querySelector('#job-banner [data-resume]').click();
    });
    await until(async()=>(await page.locator('#job-banner').textContent()).includes('第 3 页'));
    assert.deepEqual(resumeRequests,['/api/sync/status-task/resume']);
    assert.ok(await notice.isHidden());
    assert.ok(await page.locator('#toast').isHidden(),'Resume succeeded but its failure is still visible');
    pass('Resuming from a source card clears the failed banner retry for the same task');
    pass('Overlapping scan clicks send one request and a failed start allows a single retry from the resume controls');
    await deliver(pendingPoll,{json:previousOverview});
    assert.equal(await sourceSkipped.evaluate(el=>el.open),true);
    assert.equal(await oldJobSkipped.evaluate(el=>el.open),true);
    assert.equal(await currentJobSkipped.evaluate(el=>el.open),false);
    await oldJobSkipped.locator('summary').focus();await holdEnter();
    assert.equal(await oldJobSkipped.evaluate(el=>el.open),false);
    pass('Holding Enter opens or closes a skipped-video list once');
    assert.match(await page.locator('#job-banner').textContent(),/第 3 页/,'An older poll must not undo the newly resumed job');
    assert.match(await page.locator('#job-banner').textContent(),new RegExp(paused.display_name));
    assert.match(await page.locator('#job-banner').textContent(),/已检查 35 个视频/);
    assert.match(await text(paused),/正在采集.*已检查 11 个视频.*第 3 页/s);
    assert.match(await text(unstarted),/等待采集/);
    assert.equal(await card(paused).locator('[data-scan-source]').isDisabled(),true);
    failNextOverview=true;
    await until(async()=>(await page.locator('#connection-label').textContent())==='本地服务未连接');
    assert.match(await text(paused),/正在采集/);
    task.state='completed';task.finished_at=stamp;task.processed=50;task.checkpoints[paused.id].state='completed';task.checkpoints[unstarted.id].state='completed';
    Object.assign(paused.collection_status,{state:'completed',finished_at:stamp,last_success_at:stamp,can_resume:false});
    Object.assign(unstarted.collection_status,{state:'completed',finished_at:stamp,last_success_at:stamp,last_attempt_at:stamp,can_resume:false});
    await until(async()=>(await page.locator('#job-banner').textContent()).includes('已完成'),6500);
    assert.equal(await page.locator('#job-banner .spinner').count(),0);
    assert.equal(await card(paused).locator('[data-resume]').count(),0);
    assert.equal(await card(paused).locator('[data-scan-source]').isEnabled(),true);
    assert.match(await text(paused),/更新完成/);
    assert.equal(await oldJobSkipped.evaluate(el=>el.open),false);
    assert.equal(await oldJobSkipped.locator('summary').evaluate(el=>el===document.activeElement),true);
    pass('Skipped-video lists retain their individual open or closed state and keyboard focus across collection updates');
    pass('Retry routes to the selected task; resumed active progress and terminal completion refresh the banner and source actions');
    const completedStatus=await bannerStatus.elementHandle();
    await deliver(await holdPoll(),{json:{...overview,bookmarked:overview.bookmarked+1}});
    assert.ok(await completedStatus.evaluate(el=>el.isConnected));
    pass('Unrelated changes leave paused and completed scan messages intact in the live region');
    const delayedFailure=await holdPoll();
    const toggle=card(legacy).locator('[data-toggle-source]');
    await toggle.focus();await page.keyboard.press('Enter');await until(()=>!!firstToggle);
    assert.equal(await toggle.isDisabled(),true);
    assert.equal(await card(complete).locator('[data-toggle-source]').isEnabled(),true);
    await toggle.dispatchEvent('click');
    holdNextOverview=true;heldOverview=null;
    await deliver(firstToggle,{json:legacy});await until(()=>!!heldOverview);
    assert.equal(await toggle.isDisabled(),true);
    assert.equal(await toggle.evaluate(button=>button===document.activeElement),true);
    await toggle.dispatchEvent('click');
    const otherEdit=card(complete).locator('[data-edit-source]');
    await otherEdit.focus();
    await deliver(heldOverview,{json:overview});
    assert.equal(await otherEdit.evaluate(button=>button===document.activeElement),true);
    assert.equal(await toggle.isEnabled(),true);
    assert.equal(toggleWrites,1);
    assert.equal(await toggle.textContent(),'启用');
    pass('Repeated clicks on one source send a single update through the following overview refresh');
    pass('Refreshing source cards keeps keyboard focus on the most recently focused source control');
    await deliver(delayedFailure,{status:503,json:{detail:'过期的请求失败'}});
    assert.match(await page.locator('#connection-label').textContent(),/本地运行/);
    assert.equal(await card(legacy).locator('[data-toggle-source]').textContent(),'启用');
    pass('Late poll successes and failures preserve newer manual updates; a current failed poll keeps the status and the next active poll recovers');
    await page.route('**/api/sources/'+legacy.id,route=>route.fulfill({status:503,json:{detail:'暂时无法启用来源'}}),{times:1});
    await toggle.press('Enter');
    await notice.filter({hasText:'暂时无法启用来源'}).waitFor();
    assert.equal(await toggle.textContent(),'启用');
    assert.equal(await page.locator('#toast').textContent(),'暂时无法启用来源');
    await toggle.focus();await page.keyboard.down('Enter');
    await until(async()=>await toggle.textContent()==='停用' && await toggle.isEnabled());
    assert.ok(await notice.isHidden(),'A successful retry must clear the failed source switch warning');
    assert.ok(await page.locator('#toast').isHidden());
    pass('Retrying a failed source switch clears its warning and toast when the change succeeds');
    assert.ok(await toggle.evaluate(button=>button===document.activeElement));
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.ok(await toggle.isEnabled(),'A repeated Enter must not start another source update');
    assert.equal(await toggle.textContent(),'停用');
    assert.equal(toggleWrites,2);
    await page.keyboard.down('Space');await page.keyboard.press('Enter');
    await until(async()=>await toggle.textContent()==='启用' && await toggle.isEnabled());
    await page.keyboard.up('Space');
    assert.ok(await toggle.isEnabled(),'Releasing Space must not undo the switch already changed by Enter');
    assert.equal(toggleWrites,3);
    pass('Holding Enter across a source refresh changes its enabled state once and a fresh press changes it back');
    failNextOverview=true;
    await toggle.press('Enter');
    await notice.filter({hasText:'来源已保存，列表暂时未能刷新。测试失败'}).waitFor();
    assert.equal(await toggle.textContent(),'停用');
    assert.ok(await page.locator('#toast').isHidden());
    await deliver(await holdPoll(),{json:overview});
    assert.ok(await notice.isHidden());
    assert.equal(await toggle.textContent(),'停用');
    assert.equal(toggleWrites,4);
    pass('A failed overview after a saved switch clears on recovery without repeating the change');
    await page.screenshot({path:path.join(output,'collection-status-desktop.png'),fullPage:true});
    await page.setViewportSize({width:390,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Sources page overflows mobile viewport');
    assert.ok(await card(paused).isVisible());
    await page.screenshot({path:path.join(output,'collection-status-mobile.png'),fullPage:false});
    assert.deepEqual(errors,[]);pass('Collection status fits a 390px mobile viewport with no JavaScript errors');
    const action=card(songlist).getByRole('button',{name:'查看待补全链接'}), dialog=page.locator('#missing-links-dialog');
    const list=page.locator('#missing-links-list'), status=page.locator('#missing-links-status'), more=page.locator('#missing-links-more');
    assert.equal(await page.getByRole('button',{name:'查看待补全链接'}).count(),1);
    assert.deepEqual(missingRequests,[]);
    await action.focus();await holdEnter();
    assert.ok(await dialog.isVisible(),'Holding Enter should leave missing links open');
    const real=await(await fetch(base+missingPath+'?limit=40')).json();
    await until(async()=>/已显示|当前没有/.test(await status.textContent()));
    assert.equal(await list.locator('li').count(),real.items.length);
    for (const [i,item] of real.items.entries()) {
      assert.equal(await list.locator('li a').nth(i).getAttribute('href'),item.url);
      assert.equal(await list.locator('strong').nth(i).textContent(),item.song_title||item.bvid);
    }
    assert.equal(await dialog.getByRole('link',{name:/CLANNADOR/}).getAttribute('href'),real.source_url);
    assert.equal(await page.locator('nav [data-view]').count(),2);
    songlist.submissions++;
    await deliver(await holdPoll(),{json:overview});
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.ok(await action.evaluate(button=>button===document.activeElement),
      'Closing missing links after a source refresh should focus the replacement opener');
    assert.deepEqual(missingRequests,['?limit=40']);
    pass('Only the curated Sources card opens missing BV entries, on demand, with the original songlist attribution and real local catalog links');
    await action.press('Enter');await dialog.waitFor();
    await deliver(await holdPoll(),{json:{...overview,sources:overview.sources.filter(source=>source!==songlist)}});
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.activeElement.id==='add-source');
    await deliver(await holdPoll(),{json:overview});
    pass('Closing missing links after a refresh returns focus to its source or Add Source if the card disappeared');

    const pattern='**'+missingPath+'?**';
    const pageEnds=[-9007199254740993n,0n,9007199254740993n];
    const ids=pageEnds.flatMap(end=>Array.from({length:40},(_,i)=>end-39n+BigInt(i)));
    ids.push(pageEnds[2]+1n,pageEnds[2]+2n);
    const entries=ids.map((id,i)=>{
      const bvid='BV'+String(i+1).padStart(10,'0');
      return {id:Number(id),song_title:i<2?'同名 <夜曲>':'歌曲 '+(i+1),original_artist:i===1?'':'原唱 '+(i+1),bvid,url:'https://www.bilibili.com/video/'+bvid+'/'};
    });
    const fixturePage=(items,next_after_id)=>({items,next_after_id,attribution:'CLANNADOR',source_url:'https://fareeda.songlist.cc/'});
    const cursors=[null,...pageEnds.map(String)],requested=[];
    let failMore=true;
    const pages=async route=>{
      const after=new URL(route.request().url()).searchParams.get('after_id'),index=cursors.indexOf(after);
      requested.push(after);assert.notEqual(index,-1);
      if(index===1 && failMore){failMore=false;return route.fulfill({status:503,json:{detail:'读取失败测试'}});}
      const next=pageEnds[index];
      const result=fixturePage(entries.slice(40*index,40*(index+1)),next===undefined?null:Number(next));
      if(next!==undefined && !Number.isSafeInteger(result.next_after_id))result.next_after_id_text=String(next);
      return route.fulfill({json:result});
    };
    await page.route(pattern,pages);
    await action.click();await until(async()=>await list.locator('li').count()===40);
    assert.equal(await list.getByText('同名 <夜曲>',{exact:true}).count(),2);
    assert.equal(await list.locator('li').nth(0).locator('small').textContent(),'原唱：原唱 1');
    assert.equal(await list.locator('li').nth(1).locator('small').count(),0);
    assert.doesNotMatch(await list.textContent(),/CLANNADOR|UP 主|上传时间/);
    await more.focus();await page.keyboard.down('Enter');
    await until(async()=>await more.textContent()==='重试');
    await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.equal(await status.textContent(),'读取失败测试');assert.equal(await list.locator('li').count(),40);
    assert.deepEqual(requested,[null,cursors[1]]);
    await page.keyboard.press('Enter');await until(async()=>await list.locator('li').count()===80);
    assert.equal(await list.locator('li a').nth(40).evaluate(el=>el===document.activeElement),true);
    for(const count of [120,122]){
      await more.click();await until(async()=>await list.locator('li').count()===count);
    }
    assert.deepEqual(requested,[null,cursors[1],cursors[1],'0',cursors[3]]);
    assert.ok(await more.isHidden());assert.equal(await status.textContent(),'已显示 122 条');
    assert.deepEqual(await list.locator('a').evaluateAll(nodes=>nodes.map(a=>a.href)),entries.map(item=>item.url));
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await dialog.locator('.close-dialog').focus();await holdEnter();
    assert.ok(await dialog.isHidden(),'Holding Enter on Close should not reopen missing links');
    pass('Holding Enter opens or closes missing links once and a failed page waits for a fresh press to retry');
    await page.unroute(pattern,pages);
    pass('Missing-link pagination preserves exact signed cursors and zero across retries, keeps distinct entries, and focuses the next page');

    let signalStart,release,finished;
    const started=new Promise(resolve=>{signalStart=resolve;}), hold=new Promise(resolve=>{release=resolve;}), late=new Promise(resolve=>{finished=resolve;});
    await page.route(pattern, async route=>{
      if(signalStart){
        signalStart();signalStart=null;await hold;
        try {await route.fulfill({json:fixturePage(entries.slice(0,1),null)});} catch {} finally {finished();}
      } else await route.fulfill({json:fixturePage([],null)});
    });
    await action.click();await started;await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
    await action.click();await until(async()=>await status.textContent()==='当前没有待补全的链接。');
    release();await late;await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)));
    assert.equal(await list.locator('li').count(),0);assert.ok(await more.isHidden());
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
    assert.deepEqual(errors,[]);pass('Closing and reopening during a slow lookup preserves the new empty state');
    // Restore as decimal strings so both adjacent SQLite integer IDs survive the fixture's JSON encoder.
    const wideIds=['9007199254740992','9007199254740993'], names=['相邻来源甲','相邻来源乙'];
    const backup=await(await fetch(base+'/api/backup')).json(), tables=backup.tables;
    const queue=(await(await fetch(base+'/api/play-queue')).json()).items;
    const videos=[...new Set(queue.map(item=>item.id.split(':')[0]))].slice(0,2);
    const template=tables.sources.find(source=>source.source_type==='uploader');
    template.display_name='  原始\n名称 🎵  ';
    const legacySeries={...template,id:82753,source_type:'series',uid:'98123007',collection_id:'4455',
      canonical_url:'http://space.bilibili.com/98123007/lists/4455?type=series',display_name:'旧系列',singing_collection:1};
    tables.sources.push(legacySeries);
    const legacyUrl=' https://space.bilibili.com/98123001?tracking='+'x'.repeat(1000)+'\n';
    for(const [i,id] of wideIds.entries()){
      const uid=String(98123001+i);
      const canonical_url=i===0?legacyUrl:'https://space.bilibili.com/'+uid;
      tables.sources.push({...template,id,uid,canonical_url,display_name:names[i],enabled:1});
      tables.memberships.push({...tables.memberships.find(row=>row.video_bvid===videos[i]),source_id:id});
    }
    const token=(await(await fetch(base+'/api/session')).json()).token;
    const restored=await fetch(base+'/api/restore',{method:'POST',headers:{'Content-Type':'application/json','X-Farida-Token':token},body:JSON.stringify(backup)});
    assert.ok(restored.ok,await restored.text());
    // Use the restored overview for these controls; collection requests stay intercepted above.
    await page.route(url=>url.pathname==='/api/overview',route=>route.continue());
    await page.reload();await page.locator('[data-view=catalog]').click();await page.locator('#filter-button').click();
    const filtered=page.waitForResponse(r=>{const u=new URL(r.url());return u.pathname==='/api/clips' && u.searchParams.has('source_id');});
    await page.locator('#source-filter').selectOption({label:names[1]});
    const response=await filtered;
    assert.equal(new URL(response.url()).searchParams.get('source_id'),wideIds[1]);
    const clips=(await response.json()).items;assert.ok(clips.length);
    assert.deepEqual([...new Set(clips.map(clip=>clip.id.split(':')[0]))],[videos[1]]);
    await page.locator('[data-view=sources]').click();
    const wideCard=page.locator(`.source-card[data-source-id="${wideIds[1]}"]`),wideEdit=wideCard.locator('[data-edit-source]');
    const saveSource=sourceDialog.locator('button[type=submit]'), renamed='改名后的来源乙';
    await wideEdit.click();assert.equal(await sourceName.inputValue(),names[1]);
    let holdRename;
    const renamedOverview=new Promise(resolve=>{holdRename=resolve;});
    await page.route(url=>url.pathname==='/api/overview',async route=>{
      holdRename({route,response:await route.fetch()});
    },{times:1});
    await sourceName.fill(renamed);await saveSource.click();
    const snapshot=await renamedOverview;
    const restoredName=overview=>overview.sources.find(source=>source.id_text===wideIds[1]).display_name;
    assert.equal(restoredName(await snapshot.response.json()),renamed);
    assert.equal(await wideCard.locator('h3').textContent(),renamed,'The confirmed name should appear before the overview returns');
    await until(()=>wideEdit.evaluate(button=>button===document.activeElement));
    await page.keyboard.press('Enter');await sourceDialog.waitFor();
    assert.equal(await sourceName.inputValue(),renamed);
    await sourceName.fill(names[1]);
    const undo=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sources/'+wideIds[1] && r.request().method()==='PATCH');
    const undoOverview=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/overview');
    await saveSource.click();
    const undoResponse=await undo;assert.equal(undoResponse.status(),200);
    assert.equal(undoResponse.request().postDataJSON().expected.display_name,renamed);
    assert.equal(restoredName(await (await undoOverview).json()),names[1]);
    await deliver(snapshot.route,{response:snapshot.response});
    assert.equal(await wideCard.locator('h3').textContent(),names[1]);
    await page.getByRole('heading',{name:names[0],exact:true}).waitFor();
    assert.equal(await wideEdit.evaluate(button=>button===document.activeElement),true);
    pass('A confirmed rename can be reopened and undone before its overview returns; the late overview preserves the newer name');
    const scanning=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/sync' && r.method()==='POST');
    await wideCard.locator('[data-full-source]').click();
    const scan=(await scanning).postDataJSON();assert.equal(scan.mode,'full');
    assert.deepEqual(scan.source_ids.map(String),[wideIds[1]]);assert.deepEqual(errors,[]);
    pass('Adjacent restored 64-bit source IDs filter the correct songs, rename independently and request a scan of the selected source');
    const restoredEdit=page.locator('[data-edit-source="'+template.id+'"]');
    await restoredEdit.click();
    assert.equal(await sourceName.inputValue(),template.display_name.replace('\n',''));
    await sourceDialog.locator('#source-url').fill('https://space.bilibili.com/98123009');
    const retarget=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sources/'+template.id && r.request().method()==='PATCH');
    await saveSource.click();
    const changed=await retarget;
    assert.equal(changed.status(),200);
    assert.equal((await changed.json()).display_name,template.display_name);
    const patch=changed.request().postDataJSON();
    assert.ok(!('display_name' in patch) && !('display_name' in patch.expected));
    pass('Editing a source URL keeps an untouched restored name with line breaks and surrounding spaces');
    await page.locator('[data-edit-source="'+wideIds[0]+'"]').click();
    await sourceName.fill('只改名称');
    const [renamedSource]=await Promise.all([
      page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sources/'+wideIds[0] && r.request().method()==='PATCH'),
      saveSource.click()
    ]);
    assert.equal(renamedSource.status(),200);
    assert.deepEqual(renamedSource.request().postDataJSON(),{
      display_name:'只改名称',expected:{display_name:names[0],canonical_url:legacyUrl}
    });
    assert.equal((await renamedSource.json()).canonical_url,legacyUrl);
    pass('Renaming a restored source preserves its untouched URL even when it exceeds the current input limit');
    await page.locator('[data-edit-source="'+legacySeries.id+'"]').click();
    await sourceName.fill('保留歌曲系列');
    const [seriesSave]=await Promise.all([
      page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sources/'+legacySeries.id && r.request().method()==='PATCH'),
      saveSource.click()
    ]);
    assert.equal((await seriesSave.json()).singing_collection,1);
    await sourceDialog.waitFor({state:'hidden'});
    await page.locator('[data-edit-source="'+legacySeries.id+'"]').click();
    const flag=sourceDialog.locator('#singing-collection'), target=sourceDialog.locator('#source-url');
    assert.ok(await flag.isEnabled() && await flag.isChecked());
    await target.fill('98123007');
    assert.ok(await flag.isDisabled() && !await flag.isChecked());
    await target.fill(legacySeries.canonical_url);
    assert.ok(await flag.isEnabled() && await flag.isChecked());
    await escapeEditor();
    pass('A restored series keeps its singing setting through rename and undoing a URL change');
    for(const [url,type,id] of [
      ['https://space.bilibili.com/12345/favlist?from=web&#38;fid=82751','favorites','82751'],
      ['https://www.bilibili.com/medialist/play/12345?business=space_series&amp;business_id=82752','series','82752'],
    ]){
      await page.locator('#add-source').click();await sourceDialog.locator('#source-url').fill(url);
      const singing=sourceDialog.locator('#singing-collection');
      assert.ok(await singing.isEnabled());await singing.check();
      const created=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sources' && r.request().method()==='POST');
      await saveSource.click();const response=await created;
      assert.equal(response.status(),201);assert.equal(response.request().postDataJSON().url,url);
      const source=await response.json();
      assert.deepEqual([source.source_type,source.collection_id,source.singing_collection],[type,id,1]);
      await sourceDialog.waitFor({state:'hidden'});
    }
    pass('Pasted HTML links can be marked as singing collections and save the correct series or favorites folder');
    await page.close();await until(()=>service.exitCode!==null);assert.equal(service.exitCode,0);
    fs.writeFileSync(path.join(root,'results.json'),JSON.stringify({checks,errors,output,packaged:!!exe},null,2));
  }finally{await browser.close();if(service.exitCode===null)spawnSync('taskkill',['/PID',String(service.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
