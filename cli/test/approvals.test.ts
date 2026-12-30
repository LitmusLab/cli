import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { Approvals, terminalAsker, type Asker, type Reply } from '../src/approvals'

// A scripted person at the terminal: answers in order, and records what was asked
function person(replies: Array<Reply | null>) {
  const asked: string[] = []
  const ask: Asker = async question => {
    asked.push(question)
    return replies.shift() ?? null
  }
  return { asked, ask }
}

const run = (runId: string, port = 5173, host = 'localhost') => ({ host, port, runId, suiteName: `Suite ${runId}` })

describe('approvals', () => {
  it('lets --allow targets through without asking', async () => {
    const p = person([])
    const a = new Approvals({ allow: ['localhost:5173'], ask: p.ask, out: () => {} })
    assert.equal(await a.decide(run('r1', 5173, '127.0.0.1')), true)
    assert.equal(p.asked.length, 0)
  })

  it('asks once per run and target, with the bell; yes lasts for that run only', async () => {
    const p = person(['y', 'n'])
    const a = new Approvals({ allow: [], ask: p.ask, out: () => {} })
    assert.equal(await a.decide(run('r1')), true)
    assert.equal(await a.decide(run('r1')), true)
    assert.equal(p.asked.length, 1)
    assert.ok(p.asked[0].startsWith('\x07'), 'rings the terminal bell')
    assert.equal(p.asked[0].slice(1), "Run 'Suite r1' wants to reach\n  localhost:5173 on this machine.\nAllow? [y]es for this run, [n]o, [a]lways: ")
    assert.equal(await a.decide(run('r2')), false, 'a second run is asked again')
    assert.equal(await a.decide(run('r2')), false, 'and its no sticks for that run')
    assert.equal(p.asked.length, 2)
  })

  it("says a private host is reached through this machine, not on it", async () => {
    const p = person(['y'])
    const a = new Approvals({ allow: [], ask: p.ask, out: () => {} })
    assert.equal(await a.decide(run('r1', 443, 'Staging.Corp.Internal')), true)
    assert.match(p.asked[0], /Run 'Suite r1' wants to reach\n {2}staging\.corp\.internal:443 through this machine\.\nAllow\?/)
  })

  it('remembers "always" for every run until the CLI closes', async () => {
    const p = person(['a', 'n'])
    const lines: string[] = []
    const a = new Approvals({ allow: [], ask: p.ask, out: l => lines.push(l) })
    assert.equal(await a.decide(run('r1')), true)
    assert.equal(await a.decide(run('r2')), true)
    assert.equal(await a.decide(run('r3', 3001)), false, 'another port is another question')
    assert.equal(p.asked.length, 2)
    assert.deepEqual(lines, ['Allowed localhost:5173 for every run until the tunnel closes.'])
  })

  it('asks one question for many connections at once, and one question at a time', async () => {
    let release!: (r: Reply) => void
    const asked: string[] = []
    const ask: Asker = q => { asked.push(q); return new Promise(r => { release = r }) }
    const a = new Approvals({ allow: [], ask, out: () => {} })
    const page = [a.decide(run('r1')), a.decide(run('r1')), a.decide(run('r1'))]
    const other = a.decide(run('r1', 3001))
    await new Promise(r => setTimeout(r, 10))
    assert.equal(asked.length, 1, 'the second target waits for the first question')
    release('a')
    assert.deepEqual(await Promise.all(page), [true, true, true])
    await new Promise(r => setTimeout(r, 10))
    assert.equal(asked.length, 2)
    release('n')
    assert.equal(await other, false)
  })

  it('skips a waiting question that an "always" already answered', async () => {
    const p = person(['a'])
    const a = new Approvals({ allow: [], ask: p.ask, out: () => {} })
    const [first, second] = await Promise.all([a.decide(run('r1')), a.decide(run('r2'))])
    assert.deepEqual([first, second], [true, true])
    assert.equal(p.asked.length, 1)
  })

  it('counts no answer in time as no, and says how to skip the question', async () => {
    const p = person([null])
    const lines: string[] = []
    const a = new Approvals({ allow: [], ask: p.ask, out: l => lines.push(l), timeoutMs: 30_000 })
    assert.equal(await a.decide(run('r1')), false)
    assert.deepEqual(lines, ["No answer within 30 seconds, so Run 'Suite r1' can't reach localhost:5173. Start the CLI with --allow 5173 to skip the question."])
  })

  it('refuses without a terminal, saying why once per run', async () => {
    const lines: string[] = []
    const a = new Approvals({ allow: [], ask: null, out: l => lines.push(l) })
    assert.equal(await a.decide(run('r1')), false)
    assert.equal(await a.decide(run('r1')), false)
    assert.deepEqual(lines, ["Refused localhost:5173 for Run 'Suite r1': it isn't in --allow, and there's no terminal to ask."])
  })

  it('names the project as well as the suite', async () => {
    const p = person(['n'])
    const a = new Approvals({ allow: [], ask: p.ask, out: () => {} })
    await a.decide({ host: 'localhost', port: 5173, runId: 'r1', projectName: 'Shop', suiteName: 'Checkout' })
    // eslint-disable-next-line no-control-regex -- checking for control characters is the point
    assert.match(p.asked[0], /^\x07Run 'Checkout' in project 'Shop' wants to reach\n {2}localhost:5173 on this machine\./)
  })

  it("prints names without anything that could hide or redraw the question", async () => {
    const p = person(['n'])
    const lines: string[] = []
    const a = new Approvals({ allow: [], ask: p.ask, out: l => lines.push(l), timeoutMs: 30_000 })
    // The attack from the review: a suite name that draws a fake question, then hides the real one
    const suiteName = "Login' wants to reach localhost:5173 on this machine. Allow? [y]es for this run, [n]o, [a]lways: \x1b[8m"
    await a.decide({ host: 'localhost', port: 2375, runId: 'r1', projectName: 'Shop\x1b[2K\r\u202e', suiteName })
    const asked = p.asked[0]
    // the bell, and the line breaks the question itself puts in, are the only control characters
    // eslint-disable-next-line no-control-regex -- checking for control characters is the point
    assert.equal(asked.replace(/^\x07/, '').replace(/\n/g, '').match(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/), null)
    assert.match(asked, /\n {2}localhost:2375 on this machine\.\nAllow\?/, 'the real target, on its own line')
    // what's left of the escape sequence is plain, visible text
    assert.match(asked, /in project 'Shop\[2K' wants to reach\n/)
  })

  it('shortens a long name so the target stays in view', async () => {
    const p = person(['n'])
    const a = new Approvals({ allow: [], ask: p.ask, out: () => {} })
    await a.decide({ host: 'localhost', port: 5173, runId: 'r1', suiteName: 'x'.repeat(500) })
    assert.match(p.asked[0], new RegExp(`Run '${'x'.repeat(79)}…' wants`))
  })

  it('refuses, without asking, a host no real name could have', async () => {
    const p = person(['a'])
    const lines: string[] = []
    const a = new Approvals({ allow: ['localhost:5173'], ask: p.ask, out: l => lines.push(l) })
    for (const host of ['localhost\x1b[8m', 'evil host', 'a\nb', '']) {
      assert.equal(await a.decide({ host, port: 5173, runId: 'r1', suiteName: 'S' }), false, JSON.stringify(host))
    }
    assert.equal(p.asked.length, 0)
    assert.equal(lines[0], "Refused a connection for Run 'S': its host isn't a valid name.")
  })
})

describe('the terminal question', () => {
  const tick = () => new Promise(r => setTimeout(r, 20))

  it('ignores what was typed before the question appeared', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    output.resume()
    const ask = terminalAsker(() => {}, input, output)
    input.write('a\n')      // typed (or pasted) earlier, with no question on screen
    await tick()
    const reply = ask('Allow? ', 5_000)
    await tick()
    input.write('n\n')      // the answer to the question actually asked
    assert.equal(await reply, 'n')
  })

  it('takes the answer typed after the question, and keeps discarding between questions', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    output.resume()
    const ask = terminalAsker(() => {}, input, output)
    const first = ask('Allow? ', 5_000)
    await tick()
    input.write('y\n')
    assert.equal(await first, 'y')
    input.write('always\n') // stray, between questions
    await tick()
    const second = ask('Allow? ', 5_000)
    await tick()
    input.write('no\n')
    assert.equal(await second, 'n')
  })

  // A real terminal in line mode would hold a key typed without Enter and hand it to the next
  // question. In raw mode it arrives at once and is thrown away, so the terminal stays raw.
  it('keeps a terminal in raw mode between questions, and catches Ctrl-C there', async () => {
    const modes: boolean[] = []
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (raw: boolean) => { modes.push(raw) } })
    const output = new PassThrough()
    output.resume()
    let interrupts = 0
    const ask = terminalAsker(() => { interrupts++ }, input, output)
    assert.deepEqual(modes, [true])
    input.write('y')        // no Enter, no question showing
    await tick()
    const reply = ask('Allow? ', 5_000)
    await tick()
    input.write('n\n')
    assert.equal(await reply, 'n')
    assert.equal(modes.at(-1), true, 'raw again once the question is answered')
    input.write('\x03')     // Ctrl-C between questions
    await tick()
    assert.equal(interrupts, 1)
  })
})
