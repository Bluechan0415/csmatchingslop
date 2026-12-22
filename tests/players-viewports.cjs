const { chromium } = require('playwright-core');
(async()=>{
 const browser=await chromium.launch({executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',headless:true});
 for(const [w,h,mobile] of [[1920,1080,false],[1440,900,false],[1366,768,false],[1024,768,false],[768,1024,false],[390,844,true],[360,740,true],[320,568,true]]){
  const ctx=await browser.newContext({viewport:{width:w,height:h},isMobile:mobile,hasTouch:mobile,deviceScaleFactor:1}); const page=await ctx.newPage();
  await page.addInitScript(()=>{try{localStorage.clear();localStorage.setItem('geardrop.muted.v1','1');}catch(e){}});
  await page.goto('http://127.0.0.1:4183/',{waitUntil:'networkidle'}); await page.evaluate(()=>document.fonts.ready); await page.waitForTimeout(400);
  const brief=await page.evaluate(()=>{const m=document.querySelector('#modal').getBoundingClientRect(), ov=document.querySelector('#overlay'), pairs=[...document.querySelectorAll('.pair')].map(p=>{const g=p.querySelector('.pair-gear-name'), a=p.querySelector('.pair-avatar'); return {label:p.getAttribute('aria-label'),gsw:g.scrollWidth,gcw:g.clientWidth,av:a?{disp:getComputedStyle(a).display,w:Math.round(a.getBoundingClientRect().width),nw:a.naturalWidth}:null, txt:p.querySelector('.pair-text').getBoundingClientRect().width, pr:p.getBoundingClientRect().height};}); return {modal:{t:Math.round(m.top),b:Math.round(m.bottom)}, ov:{sh:ov.scrollHeight,ch:ov.clientHeight}, pairs};});
  if([768,390,360,320].includes(w)) await page.screenshot({path:`tests/players-brief-${w}x${h}.png`});
  await page.locator('[data-action="start"]').click(); await page.waitForTimeout(450);
  const game=await page.evaluate(()=>{const de=document.documentElement; const cards=[...document.querySelectorAll('#owners .owner-card')].map(c=>{const cr=c.getBoundingClientRect(), p=c.querySelector('.owner-portrait').getBoundingClientRect(), v=c.querySelector('.owner-visual').getBoundingClientRect(), n=c.querySelector('.owner-name').getBoundingClientRect(); return {o:c.dataset.owner, card:[Math.round(cr.top),Math.round(cr.bottom)], portrait:[Math.round(p.top),Math.round(p.bottom),Math.round(p.width),Math.round(p.height)], visual:[Math.round(v.top),Math.round(v.bottom)], name:[Math.round(n.top),Math.round(n.bottom)], overlapName: Math.round(p.bottom - n.top)};}); return {sw:de.scrollWidth,iw:innerWidth,sh:de.scrollHeight,ih:innerHeight,cards};});
  if([1920,1366,1024,768,390,360,320].includes(w)) await page.screenshot({path:`tests/players-game-${w}x${h}.png`});
  console.log(`${w}x${h}`,JSON.stringify({brief,game}));
  await ctx.close();
 }
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1)});
