#!/usr/bin/env node
/**
 * «PickChick Server» installer (owner 03.12.2026: one installer with everything inside, as iiko
 * does). Puts the publishers' files the point kit needs next to point-kit.json, each checked by
 * the SHA-256 pinned in point-kit.mjs, so the register installs the point server without
 * downloading anything:
 *
 *   node scripts/fetch-point-kit-files.mjs build/point-kit
 */
import { resolve } from 'node:path';
import { downloadVerified, PINNED, VC_RUNTIME } from '../point-kit.mjs';

const directory = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: fetch-point-kit-files.mjs <point-kit directory>');
for (const p of [...Object.values(PINNED), VC_RUNTIME]) {
  const path = await downloadVerified({
    fetch,
    file: { name: p.file, url: p.url, sha256: p.sha256, maxBytes: p.maxBytes },
    directory,
  });
  console.log(`${p.sha256}  ${path}`);
}
