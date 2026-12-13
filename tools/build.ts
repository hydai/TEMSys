import { build, type Metafile } from 'esbuild'
import { mkdirSync, rmSync, cpSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { sha } from '../packages/proofs.ts'
import { list, readerDigest } from '../packages/archive.ts'

function notices(inputs: Metafile['inputs']) {
  const deps = new Set(['node_modules/katex'])
  for (const path of Object.keys(inputs)) {
    const match = path.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)
    if (match) deps.add(match[0])
  }
  return [...deps]
    .sort()
    .map((dir) => {
      const { name, version, license } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      const files = readdirSync(dir, { withFileTypes: true }).filter(
        (f) => f.isFile() && /^(licen[cs]e|copying|notice)([.-]|$)/i.test(f.name),
      )
      return [
        name + ' ' + version + ' · ' + license,
        ...files.map((f) => readFileSync(join(dir, f.name), 'utf8')),
      ].join('\n')
    })
    .join('\n\n')
}

for (const mode of ['author', 'staff', 'reader']) {
  const folder = 'dist/' + mode
  // Distribution directories are generated in full. Never authorize an old asset.
  rmSync(folder, { recursive: true, force: true })
  mkdirSync(folder, { recursive: true })
  cpSync('apps/style.css', join(folder, 'style.css'))
  cpSync('node_modules/katex/dist/katex.min.css', join(folder, 'katex.min.css'))
  cpSync('node_modules/katex/dist/fonts', join(folder, 'fonts'), { recursive: true })
  cpSync('LICENSE', join(folder, 'LICENSE'))
  if (mode === 'reader') {
    const search = await build({
      entryPoints: ['apps/search.js'],
      metafile: true,
      bundle: true,
      target: 'es2022',
      minify: true,
      outfile: folder + '/search.js',
    })
    const reader = await build({
      entryPoints: ['apps/reader.ts'],
      write: false,
      metafile: true,
      platform: 'node',
      format: 'esm',
      bundle: true,
      target: 'node24',
      minify: true,
      outfile: folder + '/rebuild.mjs',
      banner: {
        js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);",
      },
    })
    const verifier = await build({
      entryPoints: ['tools/verify-publication.ts'],
      metafile: true,
      platform: 'node',
      format: 'esm',
      bundle: true,
      target: 'node24',
      minify: true,
      outfile: folder + '/verify.mjs',
    })
    writeFileSync(
      folder + '/NOTICE.txt',
      notices({ ...search.metafile.inputs, ...reader.metafile.inputs, ...verifier.metafile.inputs }),
    )
    // Bind the exact distribution to the builder that readers verify separately.
    const assets = list(folder).map((file) => [file, sha(readFileSync(join(folder, file)))])
    writeFileSync(
      folder + '/rebuild.mjs',
      'const TEM_READER_ASSETS = ' + JSON.stringify(assets) + ';\n' + reader.outputFiles[0].text,
    )
    writeFileSync('dist/reader.sha256', readerDigest(folder))
    continue
  }
  const client = await build({
    entryPoints: ['apps/' + mode + '.tsx'],
    jsx: 'automatic',
    metafile: true,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    minify: true,
    outfile: folder + '/app.js',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  writeFileSync(folder + '/NOTICE.txt', notices(client.metafile.inputs))
  const html =
    '<!doctype html><html lang="zh-TW"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TEM · ' +
    (mode === 'author' ? '投稿工作區' : '編輯室') +
    '</title><link rel="stylesheet" href="katex.min.css"><link rel="stylesheet" href="style.css"></head><body><div id="root"></div><script type="module" src="app.js"></script></body></html>'
  writeFileSync(folder + '/index.html', html)
  const files = list(folder).filter((file) => file !== 'checksums.txt')
  const sums = files.map((file) => sha(readFileSync(join(folder, file))) + '  ' + file).join('\n') + '\n'
  writeFileSync(folder + '/checksums.txt', sums)
  if (mode === 'author') writeFileSync('dist/author.sha256', sha(sums))
}
