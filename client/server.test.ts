// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const CLIENT_DIR = fileURLToPath(new URL('.', import.meta.url))
const DOCKERFILE = fileURLToPath(new URL('../Dockerfile.client', import.meta.url))
const START_TIMEOUT_MS = 15_000
const RETRY_MS = 50

let trader: Server
let traderConnections: number
let site: ChildProcess
let siteUrl: string

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

const freePort = async (): Promise<number> => {
  const placeholder = createServer()
  const port = await listen(placeholder)
  await new Promise((resolve) => placeholder.close(resolve))
  return port
}

const untilUp = async (url: string): Promise<void> => {
  const deadline = Date.now() + START_TIMEOUT_MS
  for (;;) {
    const isUp = await fetch(url).then((res) => res.ok, () => false)
    if (isUp) return
    if (Date.now() > deadline) throw new Error('the site did not start')
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  }
}

beforeEach(async () => {
  traderConnections = 0
  trader = createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"missing bearer token"}')
  })
  trader.on('connection', () => (traderConnections += 1))
  const traderPort = await listen(trader)
  const sitePort = await freePort()
  siteUrl = `http://127.0.0.1:${sitePort}`
  site = spawn('bun', ['server.ts'], {
    cwd: CLIENT_DIR,
    env: { ...process.env, PORT: String(sitePort), API_URL: `http://127.0.0.1:${traderPort}` },
    stdio: 'ignore',
  })
  await untilUp(`${siteUrl}/health`)
}, START_TIMEOUT_MS)

afterEach(async () => {
  site.kill()
  trader.closeAllConnections()
  await new Promise((resolve) => trader.close(resolve))
})

it('opens a new connection to the trader for each request, so none waits on a replaced one', async () => {
  for (let request = 1; request <= 3; request += 1) {
    const res = await fetch(`${siteUrl}/api/accounts`)
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'missing bearer token' })
    expect(traderConnections).toBe(request)
  }
})

it('ships with the address cache off, so a redeployed trader is found', () => {
  expect(readFileSync(DOCKERFILE, 'utf8')).toMatch(/^ENV BUN_FEATURE_FLAG_DISABLE_DNS_CACHE=1$/m)
})
