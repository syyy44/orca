#!/usr/bin/env node
// Local test double only. Keep a prompt active until the host closes stdin.
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const readline = require('node:readline')
const file = (name) => path.join(__dirname, name)
if (process.argv[2] === '--pty') {
  fs.appendFileSync(file('pty'), `pid=${process.pid}\n`)
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (data) => fs.appendFileSync(file('pty'), data))
  process.stdin.resume()
} else if (process.argv.includes('--version') || process.argv.includes('version')) {
  console.log('agy 1.6.4')
} else {
  const options = require('./options.json')
  const trace = (step) => fs.appendFileSync(file('trace'), `${Date.now()} ${process.pid} ${step}\n`)
  const sessionId = randomUUID()
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  const send = (data) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...data })}\n`)
  lines.on('close', () => {
    trace('EOF')
    setTimeout(() => {
      trace('exit')
      process.exit(0)
    }, 600)
  })
  lines.on('line', (text) => {
    const { id, method, params } = JSON.parse(text)
    if (!method) {
      return
    }
    trace(method)
    const answer = (result) => {
      if (id !== undefined) {
        send({ id, result })
      }
    }
    switch (method) {
      case 'initialize':
        return answer({
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: 'Local fixture', version: '1.6.4' },
          authMethods: []
        })
      case 'session/new':
        return answer({ ...options.session, sessionId })
      case 'session/list':
        return answer({ sessions: [] })
      case 'session/set_config_option':
        return answer({ configOptions: options.session.configOptions })
      case 'session/prompt':
        send({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Local fixture still working' }
            }
          }
        })
        return
      default:
        return answer({})
    }
  })
}
