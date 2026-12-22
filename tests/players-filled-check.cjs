const { chromium } = require('playwright-core');
(async()=>{
 const browser=await chromium.launch({executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',headless:true,args:['--force-color-profile=srgb']});
 for(const [w,h,mobile] of [[1440,900,false],[390,844,true]]){
  const ctx=await browser.newContext({viewport:{width:w,height:h},isMobile:mobile,hasTouch:mobile,deviceScaleFactor:1}); const page=await ctx.newPage();
  await page.addInitScript(()=>{try{localStorage.clear();localStorage.setItem('geardrop.muted.v1','1');}catch(e){}});
  await page.goto('http://127.0.0.1:4183/',{waitUntil:'networkidle'}); await page.evaluate(()=>document.fonts.ready); await page.waitForTimeout(350);
  await page.evaluate(()=>document.querySelector('[data-action="start"]').click()); await page.waitForTimeout(400);
  for(const [g,o] of [['smoke','karrigan'],['ak','im']]){ await page.evaluate(([g,o])=>{document.querySelector(`.gear-card[data-gear="${g}"]`).click();document.querySelector(`.owner-card[data-owner="${o}"]`).click();},[g,o]); await page.waitForTimeout(160); }
  await page.waitForTimeout(700);
  const info=await page.evaluate(()=>[...document.querySelectorAll('#owners .owner-card.is-filled')].map(c=>{const ch=c.querySelector('.owner-check'),r=ch.getBoundingClientRect(),p=c.querySelector('.owner-portrait').getBoundingClientRect(),a=c.querySelector('.owner-drop-art'); return {o:c.dataset.owner, check:{op:getComputedStyle(ch).opacity,tr:getComputedStyle(ch).transform,display:getComputedStyle(ch).display,x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}, portrait:{x:Math.round(p.x),y:Math.round(p.y),w:Math.round(p.width),h:Math.round(p.height)}, drop:{op:getComputedStyle(a).opacity,z:getComputedStyle(a).zIndex}, hint:c.querySelector('.owner-hint-text').textContent, status:c.querySelector('.owner-status-text').textContent};}));
  console.log(w+'x'+h, JSON.stringify(info));
  await page.screenshot({path:`tests/players-filled-settled-${w}.png`});
  await ctx.close();
 }
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1)});
