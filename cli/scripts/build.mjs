// Bundles the CLI into one file with no runtime dependencies: the tunnel's link code and ws are
// inlined, so the published package installs nothing else (npx @litmuslab/cli tunnel starts fast).
// Bundled packages' licenses go into dist/THIRD_PARTY_LICENSES.txt, which ships with it: their
// licenses (ws is MIT) ask for the notice to travel with every copy.
import { build } from 'esbuild'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const { version, engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const [minMajor, minMinor] = engines.node.replace(/^>=\s*/, '').split('.').map(Number)

// Runs before anything else in the bundle, in syntax any Node can parse: npx installs a package
// whatever its engines field says, so an old Node would otherwise fail with an obscure error.
const versionCheck = `(function () {
  var v = process.versions.node.split('.').map(Number);
  if (v[0] < ${minMajor} || (v[0] === ${minMajor} && v[1] < ${minMinor})) {
    process.stderr.write('The LitmusLab CLI needs Node.js ${minMajor}.${minMinor} or newer; this is ' + process.version + '. Update Node.js and try again.\\n');
    process.exit(1);
  }
})();`

const result = await build({
  entryPoints: [new URL('../src/main.ts', import.meta.url).pathname],
  outfile: new URL('../dist/litmuslab.js', import.meta.url).pathname,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  // "use strict" first: the directive only counts at the very top, and esbuild's own comes after this
  banner: { js: `#!/usr/bin/env node\n'use strict';\n${versionCheck}` },
  define: { 'process.env.LITMUSLAB_CLI_VERSION': JSON.stringify(version) },
  // ws loads these native speedups if they're installed and works without them
  external: ['bufferutil', 'utf-8-validate'],
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
})

// Each third-party package in the bundle, with its license text
const packages = new Map()
for (const input of Object.keys(result.metafile.inputs)) {
  const m = input.match(/^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//)
  if (!m || packages.has(m[2])) continue
  const dir = join(process.cwd(), m[1])
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const file = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license'].map(f => join(dir, f)).find(existsSync)
  if (!file) throw new Error(`No license file for bundled package ${m[2]}`)
  packages.set(m[2], { version: pkg.version, license: pkg.license, text: readFileSync(file, 'utf8').trim() })
}
const notices = [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([name, p]) =>
  `${name} ${p.version} (${p.license})\n\n${p.text}`)
writeFileSync(
  join(dirname(new URL('../dist/litmuslab.js', import.meta.url).pathname), 'THIRD_PARTY_LICENSES.txt'),
  `The LitmusLab CLI includes the following third-party software.\n\n${notices.join('\n\n---\n\n')}\n`,
)
