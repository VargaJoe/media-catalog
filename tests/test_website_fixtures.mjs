import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { buildWebsite } from '../website/build.mjs';

export const version = (await readFile(new URL('../VERSION', import.meta.url), 'utf8')).trim();
export const pending = { schemaVersion: 1, version, downloadsActive: false };

// Synthetic evidence for the two native packages. Only used in temporary test directories.
export const active = {
  ...pending, downloadsActive: true, sourceCommit: 'a'.repeat(40), nativeBuildCommit: 'b'.repeat(40),
  assets: [
    { id: 'windows', filename: `MediaCatalog-${version}-windows-x64.zip`, bytes: 1024, sha256: 'c'.repeat(64) },
    { id: 'android', filename: `MediaCatalog-${version}-android-beta.apk`, bytes: 2048, sha256: 'd'.repeat(64) },
  ],
};

export async function buildFixture(manifest, options) {
  const root = new URL('../.build/', import.meta.url);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(new URL('website-fixture-', root));
  try {
    const manifestPath = `${dir}/manifest.json`;
    await writeFile(manifestPath, JSON.stringify(manifest));
    return await buildWebsite({ manifestPath, ...options });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
