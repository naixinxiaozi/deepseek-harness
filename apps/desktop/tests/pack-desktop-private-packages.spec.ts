/** Verify Desktop packs its private enterprise runtime closure without publishing it. */

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { onTestFinished, expect, it } from 'vitest'
import { packedIdentity } from '../../../scripts/release/tarball.ts'

const require = createRequire(import.meta.url)
const pnpmEntry = join(dirname(require.resolve('pnpm')), 'bin/pnpm.cjs')
const tsxHook = pathToFileURL(require.resolve('tsx/esm')).href

function write(root: string, path: string, value: unknown): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), `${JSON.stringify(value, undefined, 2)}\n`)
}

it('packs the enterprise bundle and its runtime dependencies', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-private-packages-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  write(root, 'package.json', { name: 'desktop-private-packages-fixture', version: '1.0.0', private: true })
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*/*\n')
  const packages = [
    ['account', '@dsh-enterprise/dsh-enterprise-account', {}],
    ['ui-brand', '@dsh-enterprise/dsh-enterprise-ui-brand', {}],
    ['bundle', '@dsh-enterprise/dsh-enterprise', {
      dependencies: {
        '@dsh-enterprise/dsh-enterprise-account': 'workspace:*',
        '@dsh-enterprise/dsh-enterprise-ui-brand': 'workspace:*',
      },
    }],
    ['unused', '@dsh-enterprise/dsh-enterprise-unused', {}],
  ] as const
  for (const [directory, name, extra] of packages) {
    write(root, `packages/enterprise/${directory}/package.json`, {
      name, version: '1.0.0', private: true, files: ['lib'], ...extra,
    })
    mkdirSync(dirname(join(root, `packages/enterprise/${directory}/lib/index.js`)), { recursive: true })
    writeFileSync(join(root, `packages/enterprise/${directory}/lib/index.js`), 'export {}\n')
  }

  const script = resolve(import.meta.dirname, '../scripts/pack-desktop-private-packages.ts')
  const result = spawnSync(process.execPath, [
    pnpmEntry, '--dir', root, 'exec', process.execPath, '--import', tsxHook, script,
    '--out', 'packed', '--concurrency', '2',
  ], { cwd: root, encoding: 'utf8', timeout: 120_000 })

  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  expect(readdirSync(join(root, 'packed')).sort()).toEqual([
    'dsh-enterprise-dsh-enterprise-1.0.0.tgz',
    'dsh-enterprise-dsh-enterprise-account-1.0.0.tgz',
    'dsh-enterprise-dsh-enterprise-ui-brand-1.0.0.tgz',
  ])
  expect(packedIdentity(join(root, 'packed/dsh-enterprise-dsh-enterprise-1.0.0.tgz')))
    .toEqual({ name: '@dsh-enterprise/dsh-enterprise', version: '1.0.0' })
})
