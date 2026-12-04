import assert from 'node:assert/strict'
import test from 'node:test'
import { AGENT_COMMANDS, parseAgentRequest, webOrigin } from '../../src/shared/agent-protocol.ts'

test('agent discovery and runtime share a strict, versioned command contract', () => {
  const command = parseAgentRequest({ version: 1, command: 'page.fill', args: { tab: 'tab', ref: 'e1', text: '' } })
  assert.equal(command.command, 'page.fill')
  assert.equal(AGENT_COMMANDS[command.command].scope, 'interact')
  assert.throws(() => parseAgentRequest({ ...command, version: 2 }), /protocol/i)
  assert.throws(() => parseAgentRequest({ ...command, args: { ...command.args, userGesture: true } }), /userGesture/)
  assert.throws(() => parseAgentRequest({ ...command, args: { ...command.args, text: 10 } }), /text/)
  assert.throws(() => parseAgentRequest({ ...command, args: { tab: 'tab', ref: 'e1' } }), /text/)
  assert.throws(() => parseAgentRequest({ ...command, command: 'constructor' }), /command/i)
})

test('scope identifiers can only represent web origins with no embedded credentials', () => {
  assert.equal(webOrigin('https://Example.com:443/a'), 'https://example.com')
  assert.equal(webOrigin('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
  for (const url of ['file:///C:/test', 'vast://settings', 'blob:https://example.com/file', 'https://me:secret@example.com']) {
    assert.throws(() => webOrigin(url), /HTTP/)
  }
})

test('one-approval sessions default to browser-wide access and scoped requests keep their origin boundary', () => {
  const start = (args: object) => parseAgentRequest({ version: 1, command: 'session.start', args }).args
  assert.equal(start({}).mode, 'browser')
  assert.equal(start({ mode: 'browser', access: 'observe' }).mode, 'browser')
  assert.equal(start({ origins: ['https://example.com'], access: 'interact' }).mode, 'existing')
  assert.throws(() => start({ mode: 'browser', origins: ['https://example.com'] }), /specific origins/)
  assert.throws(() => start({ mode: 'existing', access: 'observe' }), /origins/)
  assert.throws(() => start({ mode: 'isolated', origins: [], access: 'observe' }), /origins/)
})
