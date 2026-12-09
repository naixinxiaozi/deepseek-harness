/** Add the private enterprise runtime closure to a staged Desktop package directory. */

import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pnpmInvocation } from '../../../scripts/pnpm-invocation.ts'
import { parsePackConcurrency } from '../../../scripts/release/pack.ts'
import { runConcurrent } from '../../../scripts/release/process.ts'

const DESKTOP_PRIVATE_PACKAGES = [
  '@dsh-enterprise/dsh-enterprise-account',
  '@dsh-enterprise/dsh-enterprise-ui-brand',
  '@dsh-enterprise/dsh-enterprise',
] as const

const { values } = parseArgs({
  options: { out: { type: 'string' }, concurrency: { type: 'string' } },
  allowPositionals: false,
})
if (values.out === undefined) throw new Error('desktop private pack: --out must name the package staging directory')

const destination = resolve(process.cwd(), values.out)
const concurrency = parsePackConcurrency(values.concurrency)
mkdirSync(destination, { recursive: true })
const invocation = pnpmInvocation([
  'pack',
  '--recursive',
  `--workspace-concurrency=${String(concurrency)}`,
  ...DESKTOP_PRIVATE_PACKAGES.map(name => `--filter=${name}`),
  '--pack-destination', destination,
])
await runConcurrent(invocation.command, invocation.args)
console.log(`desktop private pack: ${String(DESKTOP_PRIVATE_PACKAGES.length)} package(s) in ${destination}`)
