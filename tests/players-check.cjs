const { chromium } = require('playwright-core');
(async()=>{
 const browser=await chromium.launch({executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',headless:true,args:['--force-color-profile=srgb']});
 const ctx=await browser.newContext({viewport:{width:1440,height:900},deviceScaleFactor:1}); const page=await ctx.newPage();
 const logs=[]; page.on('console',m=>logs.push(m.type()+': '+m.text())); page.on('pageerror',e=>logs.push('PAGEERROR: '+e.message)); page.on('requestfailed',r=>logs.push('REQFAIL: '+r.url()));
 await page.addInitScript(()=>{try{localStorage.clear();localStorage.setItem('geardrop.muted.v1','1');}catch(e){}});
 await page.goto('http://127.0.0.1:4183/',{waitUntil:'networkidle'}); await page.evaluate(()=>document.fonts.ready); await page.waitForTimeout(650);
 await page.screenshot({path:'tests/players-brief-1440.png'});
 const pairInfo=await page.evaluate(()=>[...document.querySelectorAll('#modal .pair')].map(p=>({label:p.getAttribute('aria-label'),pair:p.getBoundingClientRect().toJSON(),text:p.querySelector('.pair-text').getBoundingClientRect().toJSON(),avatar:(()=>{const a=p.querySelector('.pair-avatar'); if(!a) return null; const r=a.getBoundingClientRect(); return {nw:a.naturalWidth,nh:a.naturalHeight,w:r.width,h:r.height,display:getComputedStyle(a).display,src:a.getAttribute('src')};})(), owner:p.querySelector('.pair-owner').getBoundingClientRect().toJSON(), gear:p.querySelector('.pair-gear-name').getBoundingClientRect().toJSON(),gearScroll:p.querySelector('.pair-gear-name').scrollWidth, gearClient:p.querySelector('.pair-gear-name').clientWidth})));
 console.log('PAIR', JSON.stringify(pairInfo,null,1));
 await page.locator('[data-action="start"]').click(); await page.waitForTimeout(500);
 await page.screenshot({path:'tests/players-game-1440.png'});
 const ownerInfo=await page.evaluate(()=>[...document.querySelectorAll('#owners .owner-card')].map(c=>{const p=c.querySelector('.owner-portrait').getBoundingClientRect(), i=c.querySelector('.owner-photo'), n=c.querySelector('.owner-name').getBoundingClientRect(), v=c.querySelector('.owner-visual').getBoundingClientRect(), f=c.querySelector('.owner-footer').getBoundingClientRect(); return {owner:c.dataset.owner, card:c.getBoundingClientRect().toJSON(), visual:{t:v.top,b:v.bottom,h:v.height}, portrait:{t:p.top,b:p.bottom,w:p.width,h:p.height}, name:{t:n.top,b:n.bottom}, footer:{t:f.top,b:f.bottom}, img:{nw:i.naturalWidth,nh:i.naturalHeight,complete:i.complete,fit:getComputedStyle(i).objectFit,pos:getComputedStyle(i).objectPosition}};}));
 console.log('OWNER', JSON.stringify(ownerInfo,null,1));
 // filler-based screenshots: fill one
 for (const [g,o] of [['smoke','karrigan'],['ak','im']]) { await page.evaluate(([g,o])=>{document.querySelector(`.gear-card[data-gear="${g}"]`).click();document.querySelector(`.owner-card[data-owner="${o}"]`).click();},[g,o]); await page.waitForTimeout(120); }
 await page.waitForTimeout(250); await page.screenshot({path:'tests/players-filled-1440.png'});
 console.log('logs',logs.join('\n')||'none');
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1)});
