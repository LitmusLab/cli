import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { COMMANDS, overview, commandHelp } from '../src/help'

const MAIN = join(__dirname, '..', 'src', 'main.ts')
const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', MAIN, ...args], { encoding: 'utf8' })

describe('help', () => {
  it('fits in 100 columns on every page', () => {
    for (const page of [overview('1.2.3'), ...COMMANDS.map(commandHelp)]) {
      for (const line of page.split('\n')) assert.ok(line.length <= 100, `too long: ${line}`)
    }
  })

  it("gives the tunnel's options and their limits on its own page", () => {
    const page = commandHelp('tunnel')
    for (const want of ['--allow <list>', '--idle-timeout <time>', '--verbose', 'Default\n                          1h', 'at most\n                          24h', '24 hours after it opens', '30 seconds', '256']) {
      assert.ok(page.includes(want), `missing: ${want}`)
    }
    assert.ok(overview('1.2.3').includes('npx @litmuslab/cli <command> --help'))
  })

  it('prints a command\'s page for <command> --help and help <command>', () => {
    for (const args of [['tunnel', '--help'], ['tunnel', '-h'], ['help', 'tunnel']]) {
      const r = cli(...args)
      assert.equal(r.status, 0, args.join(' '))
      assert.equal(r.stdout, commandHelp('tunnel') + '\n', args.join(' '))
    }
    assert.match(cli('--help').stdout, /Run npx @litmuslab\/cli <command> --help/)
    assert.equal(cli('login', '--help').stdout, commandHelp('login') + '\n')
  })

  it('says so for help on a command that doesn\'t exist', () => {
    for (const args of [['help', 'tunel'], ['tunel', '--help']]) {
      const r = cli(...args)
      assert.equal(r.status, 2, args.join(' '))
      assert.match(r.stderr, /Unknown command: tunel\. Run npx @litmuslab\/cli --help\./)
    }
  })
})
