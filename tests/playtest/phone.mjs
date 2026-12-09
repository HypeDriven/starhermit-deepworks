import { boot } from './lib.mjs';
const g = await boot('phone', {width:390,height:844}, true);
await g.shot('title');
await g.press(195,345,10); await g.shot('l1');
await g.press(100,380,5); await g.shot('l1-tap');
await g.sleep(20); await g.shot('l1-wait');
await g.done(); process.exit(0);
