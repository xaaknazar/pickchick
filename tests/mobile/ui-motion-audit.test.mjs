import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { base64Utf8, svgDataUri } from '../../apps/mobile/src/svg-data-uri.ts';

const src = fileURLToPath(new URL('../../apps/mobile/src/', import.meta.url));
const read = (path) => readFileSync(`${src}${path}`, 'utf8');

function sourceFiles(directory = src) {
  return readdirSync(directory).flatMap((name) => {
    const path = `${directory}${name}`;
    if (statSync(path).isDirectory()) return sourceFiles(`${path}/`);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

test('inline SVG data URIs use base64 encoding for Android expo-image', () => {
  for (const sample of ['', 'a', 'ab', 'abc', '<svg stroke="#FF6900"/>', 'Қазақ ₸ 🍔']) {
    assert.equal(base64Utf8(sample), Buffer.from(sample, 'utf8').toString('base64'));
  }
  const uri = svgDataUri('<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.match(uri, /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+=*$/);
  const offenders = sourceFiles()
    .filter((file) => /data:image\/svg\+xml;(utf8|charset)/.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(src.length));
  assert.deepEqual(offenders, []);
});

test('PhotoProduct replacement apply button keeps its orange GlassFill background', () => {
  const code = read('screens/PhotoProduct.tsx');
  const start = code.indexOf('testID="photo-replacement-apply"');
  assert.ok(start > 0);
  const block = code.slice(start, code.indexOf('</Pressable>', start));
  assert.match(block, /<GlassFill[\s\S]*tint=\{priceButton\.surface\}/);
});

test('light-theme contrast holds on launch, cart banner, games, combo card, and orders', () => {
  assert.doesNotMatch(read('components/LaunchReveal.tsx'), /color:\s*tc\('#FFFFFF'\)/);
  assert.match(read('components/LaunchReveal.tsx'), /color:\s*colors\.pure/);

  const cartSheet = read('components/CartSheet.tsx');
  assert.match(cartSheet, /unavailable:[\s\S]*backgroundColor:\s*'#D92D20'/);
  assert.match(cartSheet, /unavailableText:[\s\S]*color:\s*colors\.pure/);

  const carousel = read('components/GameCarousel.tsx');
  assert.match(carousel, /cardTitle:[\s\S]*color:\s*colors\.pure/);
  assert.match(carousel, /cardText:[\s\S]*color:\s*'#E6EEFF'/);

  const combo = read('components/ComboRewardCard.tsx');
  assert.doesNotMatch(combo, /tc\(['"]linear-gradient|tc\(\s*['"]radial-gradient|tc\(['"]#251609/);
  assert.match(combo, /stampsNarrow:\s*\{\s*maxWidth:\s*'100%'/);

  const orders = read('components/OrdersTab.tsx');
  assert.match(orders, /photo:\s*colors\.photo/);
  assert.doesNotMatch(orders, /photo:\s*tc\('#F7F3EC'\)/);

  const layout = read('app/_layout.tsx');
  assert.match(layout, /<GestureHandlerRootView/);
  assert.doesNotMatch(layout, /color:\s*'white'/);
});

test('motion preserves swipe velocity, separates dialog scrim, and avoids tap re-renders', () => {
  const motion = read('components/Motion.tsx');
  assert.match(motion, /useNativeDriver:\s*Platform\.OS !== 'web'/);
  assert.match(motion, /const needsPressedState = typeof style === 'function'/);

  const sheets = read('components/MotionSheets.tsx');
  assert.match(sheets, /if \(swipingOut\.value\) return;/);
  assert.match(sheets, /dim\?:\s*string/);
  assert.match(sheets, /rollingClip:\s*\{\s*overflow:\s*'hidden'\s*\}/);
  assert.doesNotMatch(sheets, /const \[shown, setShown\] = useState/);
  assert.match(sheets, /if \(reduced\) \{\s*cancelAnimation\(opacity\)/);

  const cartSheet = read('components/CartSheet.tsx');
  assert.match(cartSheet, /segmentThumb/);
  assert.match(cartSheet, /setSegmentWidth/);
  assert.match(cartSheet, /overflow:\s*'hidden'/);

  const orderSheet = read('components/OrderSheet.tsx');
  assert.match(orderSheet, /authHandleArea:[\s\S]*height:\s*16/);
});

test('no duplicate Игры heading, fake Welcome dots, or sparkle icon on default Notice', () => {
  const ui = read('components/UI.tsx');
  assert.doesNotMatch(ui, /sparkles-outline/);

  const catalog = read('screens/CatalogScreens.tsx');
  assert.doesNotMatch(catalog, /dotActive/);
  assert.match(catalog, /Math\.min\(width,\s*760\)/);

  const games = read('screens/GameScreens.tsx');
  assert.doesNotMatch(games, /sparkles-outline/);
  assert.match(games, /eventsContent:[\s\S]*maxWidth:\s*760/);

  const resume = read('components/PaymentResumeBanner.tsx');
  assert.match(resume, /paddingHorizontal:\s*16/);
  assert.match(resume, /tint=\{glass\.bar\.liquidTint\}/);
});
