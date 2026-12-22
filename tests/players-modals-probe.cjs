const { chromium } = require('playwright-core');
const MAP={deagle:'niko',smoke:'karrigan',ak:'im',scout:'danking'};
(async()=>{
 const browser=await chromium.launch({executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',headless:true});
 for(const [w,h] of [[768,768],[900,768],[820,1180],[901,768],[430,932],[375,812],[320,700],[1440,900]]){
  const ctx=await browser.newContext({viewport:{width:w,height:h},deviceScaleFactor:1,reducedMotion:'reduce'}); const page=await ctx.newPage();
  await page.addInitScript(()=>{try{localStorage.clear();localStorage.setItem('geardrop.muted.v1','1');}catch(e){}});
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')});
  await page.goto('http://127.0.0.1:4183/',{waitUntil:'load'}); await page.clock.runFor(500);
  const brief=await page.evaluate(()=>{const m=document.querySelector('#modal').getBoundingClientRect(),ov=document.querySelector('#overlay'); const clipped=[...document.querySelectorAll('#modal .pair-gear-name')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.textContent); const badImgs=[...document.querySelectorAll('#modal img')].filter(i=>!i.complete||!i.naturalWidth).length; return {mt:Math.round(m.top),mb:Math.round(m.bottom),mh:Math.round(m.height),ov:[ov.scrollHeight,ov.clientHeight],clipped,badImgs,doc:[document.documentElement.scrollWidth,innerWidth,document.documentElement.scrollHeight,innerHeight]};});
  if([768,900,901].includes(w)&&h===768) await page.screenshot({path:`tests/players-brief-${w}x${h}.png`});
  await page.evaluate(()=>document.querySelector('[data-action="start"]').click()); await page.clock.runFor(200);
  let game=await page.evaluate(()=>({doc:[document.documentElement.scrollWidth,innerWidth,document.documentElement.scrollHeight,innerHeight],badImgs:[...document.querySelectorAll('#owners img')].filter(i=>!i.complete||!i.naturalWidth).length}));
  // paused geometry
  await page.evaluate(()=>document.querySelector('#dossierBtn').click()); await page.clock.runFor(80);
  let paused=await page.evaluate(()=>{const m=document.querySelector('#modal').getBoundingClientRect(),ov=document.querySelector('#overlay'); return {mt:Math.round(m.top),mb:Math.round(m.bottom),ov:[ov.scrollHeight,ov.clientHeight]};});
  await page.evaluate(()=>document.querySelector('[data-action="resume"]').click()); await page.clock.runFor(150);
  for(const [g,o] of Object.entries(MAP)){ await page.evaluate(([g,o])=>{document.querySelector(`.gear-card[data-gear="${g}"]`).click();document.querySelector(`.owner-card[data-owner="${o}"]`).click();},[g,o]); await page.clock.runFor(60); }
  await page.clock.runFor(800);
  await page.clock.runFor(60000); await page.clock.runFor(150);
  let result=await page.evaluate(()=>{const m=document.querySelector('#modal').getBoundingClientRect(),ov=document.querySelector('#overlay'); return {phase:window.__GEAR_DROP__.getState().phase,mt:Math.round(m.top),mb:Math.round(m.bottom),ov:[ov.scrollHeight,ov.clientHeight],badImgs:[...document.querySelectorAll('#modal img')].filter(i=>!i.complete||!i.naturalWidth).length};});
  console.log(`${w}x${h}`,JSON.stringify({brief,game,paused,result}));
  await ctx.close();
 }
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1)});
