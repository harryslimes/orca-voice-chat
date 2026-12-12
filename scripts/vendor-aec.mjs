// Copies the AEC3 wasm package from node_modules into vendor/, where the plugin loads it from.
// Orca installs a plugin from its Git tree with no npm step, and leaves node_modules out of a dev
// folder's content hash, so a package that only lives in node_modules would be missing (or
// unreviewed) at runtime. Run after changing the dependency's version: `npm install && npm run vendor`.
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const name = '@ai-ecoverse/wasm-webrtc-audio-processing'
const from = join(root, 'node_modules', name)
const to = join(root, 'vendor', 'wasm-webrtc-audio-processing')
const pkg = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'))
rmSync(to, { recursive: true, force: true })
mkdirSync(to, { recursive: true })
// The package's own "type": "module" keeps its .js loading as ESM whatever the plugin root says.
for (const f of ['package.json', ...pkg.files]) {
  mkdirSync(dirname(join(to, f)), { recursive: true })
  cpSync(join(from, f), join(to, f))
}
console.log(`vendored ${name}@${pkg.version} into ${to}`)
