// Remove every pipeline output so a build starts clean: tsc faces
// (lib/types), the host bundle, the client bundle (+map) and its chunks.
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const lib = join(root, 'lib')
const files = ['lib/types', 'lib/index.js', 'lib/client.js', 'lib/client.js.map']
// Split chunks are `client.<name>.js` beside the entry. Match by prefix alone: a chunk renamed by an
// earlier build (rolldown's own `client2.dist.js` suffix is not a name the loader accepts) must not
// outlive its name.
if (existsSync(lib)) {
  for (const name of readdirSync(lib)) {
    if (/^client.*\.js(\.map)?$/.test(name)) files.push(`lib/${name}`)
  }
}
for (const entry of files) {
  rmSync(join(root, entry), { recursive: true, force: true })
}
console.log('clean: removed', files.length, 'build outputs')