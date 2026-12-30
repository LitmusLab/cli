import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { targetKey, parseAllow, parseDuration, parseIdleTimeout, describeDuration, UsageError } from '../src/options'

describe('targetKey', () => {
  it('treats every spelling of localhost as one target per port', () => {
    for (const h of ['localhost', 'LOCALHOST', 'localhost.', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) {
      assert.equal(targetKey(h, 5173), 'localhost:5173', h)
    }
  })
  it('keeps other hosts, and *.localhost names, as their own targets', () => {
    assert.equal(targetKey('Staging.Corp.Internal', 443), 'staging.corp.internal:443')
    assert.equal(targetKey('app.localhost', 3000), 'app.localhost:3000')
    assert.equal(targetKey('10.0.4.12', 8080), '10.0.4.12:8080')
    assert.equal(targetKey('fd00::5', 80), '[fd00::5]:80')
  })
})

describe('parseAllow', () => {
  it('reads bare ports as localhost, and host:port as given', () => {
    assert.deepEqual(parseAllow('5173, 3001,staging.corp.internal:443,127.0.0.1:8080,[::1]:9000'),
      ['localhost:5173', 'localhost:3001', 'staging.corp.internal:443', 'localhost:8080', 'localhost:9000'])
  })
  it('refuses anything without a valid port', () => {
    for (const bad of ['staging.corp.internal', '70000', '0', 'host:', ':80', 'a:b']) {
      assert.throws(() => parseAllow(bad), UsageError, bad)
    }
  })
})

describe('durations', () => {
  it('parses units, and 0 as never', () => {
    assert.equal(parseDuration('0', '--x'), 0)
    assert.equal(parseDuration('90s', '--x'), 90_000)
    assert.equal(parseDuration('30m', '--x'), 1_800_000)
    assert.equal(parseDuration('4h', '--x'), 14_400_000)
    assert.equal(parseDuration('1.5h', '--x'), 5_400_000)
    assert.equal(parseDuration('1d', '--x'), 86_400_000)
  })
  it('wants a unit', () => {
    for (const bad of ['60', '1w', 'forever', '']) assert.throws(() => parseDuration(bad, '--idle-timeout'), UsageError, bad)
  })
  it('describes them in words', () => {
    assert.equal(describeDuration(3_600_000), '1 hour')
    assert.equal(describeDuration(5_400_000), '90 minutes')
    assert.equal(describeDuration(14_400_000), '4 hours')
    assert.equal(describeDuration(45_000), '45 seconds')
  })
})

describe('--idle-timeout', () => {
  it('takes up to 24 hours, the longest a tunnel stays open', () => {
    assert.equal(parseIdleTimeout('0'), 0)
    assert.equal(parseIdleTimeout('24h'), 86_400_000)
    assert.equal(parseIdleTimeout('1d'), 86_400_000)
    for (const t of ['30h', '25h', '2d', '24.5h']) {
      assert.throws(() => parseIdleTimeout(t), (e: Error) => e instanceof UsageError && /longer than 24h/.test(e.message), t)
    }
  })
})
