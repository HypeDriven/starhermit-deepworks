import { boot } from './lib.mjs';
process.env.CHROME_EXTRA_ARGS = JSON.stringify(['--disable-gpu-watchdog', '--disable-gpu-process-crash-limit']);
const g = await boot('desktop');
const t0 = Date.now();
let broken = false;
g.page.on('console', (m) => { if (m.text().includes('cannot draw')) broken = true; });
for (let attempt = 0; attempt < 3; attempt++) {
  await g.sleep(15);
  await g.press(720,583,10); await g.shot('journey');
  await g.press(335,349,10); await g.shot('brief');
  if (!broken) break;
  console.log('renderer fault, reloading'); broken = false;
  await g.page.reload(); await g.sleep(60);
}
await g.press(489,566,8); await g.shot('start');
await g.key('ArrowDown',1); await g.key('Enter',1); await g.shot('assigned');
for (let i=0; Date.now()-t0<480000 && !broken; i++){
  await g.key('KeyH',0.5); await g.key('Enter',0.5);
  if (i%2) await g.key(i%4==1?'KeyW':'KeyE',0.5);
  await g.key('KeyF',0.3);
  await g.sleep(4);
  await g.shot('p'+i);
}
await g.done();
