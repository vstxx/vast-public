import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_MAX_REQUEST, AGENT_MAX_RESPONSE, AgentError, parseAgentRequest, type AgentRequest } from '../../shared/agent-protocol'

export function agentError(error: unknown) {
  return error instanceof AgentError
    ? { code: error.code, message: error.message, hint: error.hint }
    : { code: 'OPERATION_FAILED', message: 'Vast could not complete the command.', hint: 'Check the tab or retry with a new snapshot.' }
}

export class AgentTransport {
  private readonly connections = new Set<Socket>()
  private readonly handshake = randomBytes(32).toString('hex')
  private server?: Server
  private discovery?: string
  private closed = false

  async listen(execute: (request: AgentRequest, emit: (event: unknown) => void, signal: AbortSignal) => Promise<unknown>): Promise<void> {
    const root = process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA || tmpdir(), 'VastAgent')
      : join('/tmp', `vast-agent-${process.getuid!()}`)
    await mkdir(root, { mode: 0o700, recursive: true })
    const directory = await lstat(root)
    if (!directory.isDirectory() || directory.isSymbolicLink() ||
      (process.getuid && (directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0))) {
      throw new Error('Vast Agent discovery directory has unsafe ownership or permissions.')
    }
    if (this.closed) return
    const suffix = randomUUID()
    const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\vast-agent-${suffix}` : join(root, suffix + '.sock')
    const descriptor = join(root, `${process.pid}.json`)
    const staged = join(root, `${suffix}.tmp`)
    const server = createServer((socket) => this.receive(socket, execute))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ path: endpoint, exclusive: true }, () => {
        server.removeListener('error', reject)
        server.on('error', () => this.close())
        resolve()
      })
    })
    if (this.closed) {
      server.close()
      return
    }
    this.discovery = descriptor
    try {
      if (process.platform !== 'win32') await chmod(endpoint, 0o600)
      await writeFile(staged, JSON.stringify({ version: 1, endpoint, pid: process.pid, handshake: this.handshake }), { flag: 'wx', mode: 0o600 })
      if (!this.closed) await rename(staged, descriptor)
    } finally {
      await rm(staged, { force: true }).catch(() => undefined)
      if (this.closed) await rm(descriptor, { force: true }).catch(() => undefined)
    }
  }

  close(): void {
    this.closed = true
    this.server?.close()
    for (const socket of this.connections) socket.destroy()
    if (this.discovery) void rm(this.discovery, { force: true }).catch(() => undefined)
  }

  private receive(socket: Socket, execute: Parameters<AgentTransport['listen']>[0]): void {
    socket.on('error', () => socket.destroy())
    if (this.closed || this.connections.size >= 24) {
      socket.destroy()
      return
    }
    const controller = new AbortController()
    this.connections.add(socket)
    socket.once('close', () => {
      this.connections.delete(socket)
      controller.abort(new AgentError('DISCONNECTED', 'The CLI disconnected.'))
    })
    socket.setTimeout(3000, () => socket.destroy())
    let input = Buffer.alloc(0)
    const send = (payload: unknown, end: boolean) => {
      if (socket.destroyed) return
      let output = JSON.stringify(payload)
      if (Buffer.byteLength(output) > AGENT_MAX_RESPONSE) {
        output = JSON.stringify({ ok: false, error: { code: 'RESPONSE_LIMIT', message: 'Result exceeds the response limit.', hint: 'Request less data.' } })
      }
      if (end) socket.end(output + '\n')
      else if (socket.writableLength > 256 * 1024) socket.destroy()
      else socket.write(output + '\n')
    }
    socket.on('data', (chunk: Buffer) => {
      if (input.length + chunk.length > AGENT_MAX_REQUEST) {
        socket.destroy()
        return
      }
      input = Buffer.concat([input, chunk])
      const newline = input.indexOf(10)
      if (newline < 0) return
      socket.removeAllListeners('data')
      socket.setTimeout(0)
      let request: AgentRequest
      try {
        const envelope: unknown = JSON.parse(input.subarray(0, newline).toString('utf8'))
        const handshake = envelope && typeof envelope === 'object' && 'handshake' in envelope ? envelope.handshake : undefined
        if (typeof handshake !== 'string' || !/^[a-f0-9]{64}$/.test(handshake) ||
          !timingSafeEqual(Buffer.from(handshake), Buffer.from(this.handshake))) {
          socket.destroy()
          return
        }
        request = parseAgentRequest(envelope)
      } catch (error) {
        send({ ok: false, error: agentError(error instanceof SyntaxError ? new AgentError('INVALID_JSON', 'Send a single JSON request.') : error) }, true)
        return
      }
      input = Buffer.alloc(0)
      void execute(request, (event) => send({ event }, false), controller.signal).then(
        (result) => send({ ok: true, result }, true),
        (error) => send({ ok: false, error: agentError(error) }, true)
      ).catch(() => socket.destroy())
    })
  }
}
