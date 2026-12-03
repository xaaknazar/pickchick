// CI helper (point-server-install.yml, «Install from the register»): the -EncodedCommand the
// register would pass to the elevated Windows PowerShell for a kit already in <staging>.
//
//   node tests/operations/point-bootstrap-command.mjs <staging> <branchId> <origin> <sid> <out>
//
// Writes only the encoded command to <out>; the staging folder holds point-kit.json, the kit and
// code.txt exactly as apps/pos-desktop/point-kit.mjs leaves them.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  bootstrapScript,
  encodeCommand,
  parseKitManifest,
} from '../../apps/pos-desktop/point-kit.mjs';

const [staging, branchId, origin, sid, out] = process.argv.slice(2);
const kit = parseKitManifest(JSON.parse(await readFile(join(staging, 'point-kit.json'), 'utf8')));
await writeFile(out, encodeCommand(bootstrapScript({ kit, staging, branchId, origin, sid })));
