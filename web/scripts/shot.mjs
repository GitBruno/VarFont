// Screenshot the demo with headless Chromium (real GPU-less WebGL via ANGLE/SwiftShader).
// Usage: node scripts/shot.mjs [url] [outPrefix]
import { chromium } from 'playwright';

const url = process.argv[2] ?? 'http://127.0.0.1:5173/';
const prefix = process.argv[3] ?? 'shot';

const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('console', (m) => console.log(`[console:${m.type()}]`, m.text()));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(6000);
await page.screenshot({ path: `scripts/${prefix}-1.png` });
await page.waitForTimeout(4000);
await page.screenshot({ path: `scripts/${prefix}-2.png` });
await browser.close();
console.log('done');
