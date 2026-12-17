import { readFile } from 'node:fs/promises';

export async function distributionTerms() {
  const sources = ['LICENSE', 'licenses/MediaCatalog-artwork.txt', 'NOTICE.md'];
  const texts = await Promise.all(sources.map(name => readFile(new URL('../' + name, import.meta.url), 'utf8')));
  return texts.join('\n');
}
