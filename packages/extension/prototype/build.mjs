import { readFile, writeFile } from 'node:fs/promises';

const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
// Headless test profiles cannot interact with an optional permission prompt.
delete manifest.optional_permissions;
manifest.permissions.push('nativeMessaging');
await writeFile('dist/manifest.json', JSON.stringify(manifest, null, 2));
