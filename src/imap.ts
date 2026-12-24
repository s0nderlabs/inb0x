import { ImapFlow } from 'imapflow'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { notifyInbound } from './server.js'
import { loadConfig, shouldNotify } from './config.js'
import type { OAuth2Client } from 'google-auth-library'

// One live IMAP connection per process, ever.
//
// Gmail allows about 15 simultaneous IMAP connections per account. Earlier
// versions created a new ImapFlow on every reconnect without closing the
// previous one, and had no connect timeout, so each process piled up 20+
// open sockets and the account ran far past the limit (169 open on Dec 17
// 2026), after which Gmail refused or dropped the IDLE watcher and new mail
// stopped pushing. Every connection is now closed before the next one opens,
// stale clients' events are ignored, and reconnects back off.

const CONNECT_TIMEOUT_MS = 30_000
const BACKOFF_MIN_MS = 10_000
const BACKOFF_MAX_MS = 5 * 60_000
// Re-issue IDLE well inside Gmail's ~29 min IDLE window.
const MAX_IDLE_MS = 10 * 60_000

let imapClient: ImapFlow | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let running = false
let generation = 0
let failures = 0

export function startImap(
  oauth2: OAuth2Client,
  userEmail: string,
  mcp: Server,
) {
  if (running) return
  running = true
  void connect(oauth2, userEmail, mcp)
}

export function stopImap() {
  running = false
  generation++
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  dropClient()
}

/** Close the current client (if any) and forget it. Safe to call repeatedly. */
function dropClient() {
  const client = imapClient
  imapClient = null
  if (!client) return
  try { client.removeAllListeners() } catch {}
  // Keep a no-op error handler so a late socket error can't crash the process.
  try { client.on('error', () => {}) } catch {}
  try { client.close() } catch {}
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

export function backoffDelay(attempt: number): number {
  const delay = BACKOFF_MIN_MS * 2 ** Math.max(0, attempt - 1)
  return Math.min(delay, BACKOFF_MAX_MS)
}

async function connect(
  oauth2: OAuth2Client,
  userEmail: string,
  mcp: Server,
) {
  if (!running) return

  // Never hold two connections: close whatever is left before opening anew.
  dropClient()
  const gen = ++generation
  const isCurrent = () => running && gen === generation

  let client: ImapFlow | null = null
  try {
    const { token } = await oauth2.getAccessToken()
    if (!isCurrent()) return
    if (!token) {
      process.stderr.write('inb0x: imap: no access token available\n')
      scheduleReconnect(oauth2, userEmail, mcp)
      return
    }

    process.stderr.write(`inb0x: imap: connecting as ${userEmail}...\n`)

    client = new ImapFlow({
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      auth: {
        user: userEmail,
        accessToken: token,
      },
      logger: false,
      connectionTimeout: CONNECT_TIMEOUT_MS,
      greetingTimeout: 16_000,
      maxIdleTime: MAX_IDLE_MS,
    })
    imapClient = client
    const c = client

    c.on('error', (err: Error) => {
      if (gen !== generation) return
      process.stderr.write(`inb0x: imap: error: ${err.message}\n`)
    })

    c.on('close', () => {
      if (gen !== generation) return
      process.stderr.write('inb0x: imap: connection closed\n')
      if (imapClient === c) imapClient = null
      if (running) scheduleReconnect(oauth2, userEmail, mcp)
    })

    await withTimeout(c.connect(), CONNECT_TIMEOUT_MS + 5_000, 'connect')
    if (!isCurrent()) { try { c.close() } catch {} ; return }
    process.stderr.write('inb0x: imap: connected successfully\n')

    c.on('exists', async (data: { path: string; count: number; prevCount: number }) => {
      if (gen !== generation) return
      process.stderr.write(`inb0x: imap: exists event — count: ${data.count}, prev: ${data.prevCount}\n`)

      if (data.count <= data.prevCount) return

      try {
        const config = loadConfig()
        const range = `${data.prevCount + 1}:*`
        process.stderr.write(`inb0x: imap: fetching range ${range}\n`)

        for await (const msg of c.fetch(range, {
          envelope: true,
          flags: true,
          // Gmail labels (X-GM-LABELS), asked for only when a label filter is set
          ...(config.notifications.labels.length > 0 ? { labels: true } : {}),
        })) {
          const from = msg.envelope?.from?.[0]
            ? `${msg.envelope.from[0].name || ''} <${msg.envelope.from[0].address || ''}>`
            : 'unknown'
          const subject = msg.envelope?.subject ?? '(no subject)'
          const fromAddr = msg.envelope?.from?.[0]?.address ?? ''

          process.stderr.write(`inb0x: imap: new email from ${fromAddr}: ${subject}\n`)

          // IMAP has no Gmail category labels; without a label filter the list
          // is empty and counts as primary, so the VIP/keyword/category rules
          // in config decide.
          if (!shouldNotify(config, fromAddr, [...(msg.labels ?? [])], subject)) {
            process.stderr.write(`inb0x: imap: filtered out by config\n`)
            continue
          }

          const msgUid = msg.uid?.toString() ?? msg.seq?.toString() ?? ''

          notifyInbound(mcp, from, subject, '', msgUid)
          process.stderr.write(`inb0x: imap: notification sent\n`)
        }
      } catch (err) {
        process.stderr.write(
          `inb0x: imap: fetch error: ${err instanceof Error ? err.message : err}\n`,
        )
      }
    })

    // Open INBOX: ImapFlow enters IDLE automatically while the mailbox is idle.
    // The lock is held for the life of the connection; close() releases it.
    await withTimeout(c.getMailboxLock('INBOX'), CONNECT_TIMEOUT_MS, 'open INBOX')
    if (!isCurrent()) { try { c.close() } catch {} ; return }
    failures = 0
    process.stderr.write('inb0x: imap: INBOX locked, IDLE active\n')
  } catch (err) {
    // ImapFlow's message is just "Command failed"; Gmail's reason is in responseText.
    const detail = (err as { responseText?: string })?.responseText
    process.stderr.write(
      `inb0x: imap: connect failed: ${err instanceof Error ? err.message : err}${detail ? ` (${detail})` : ''}\n`,
    )
    if (!isCurrent()) return
    // Close the half-open socket so it can't linger and count against Gmail's limit.
    dropClient()
    scheduleReconnect(oauth2, userEmail, mcp)
  }
}

function scheduleReconnect(
  oauth2: OAuth2Client,
  userEmail: string,
  mcp: Server,
) {
  if (!running) return
  // A close event and a failed connect can both ask for the same reconnect.
  if (reconnectTimer) return
  failures++
  const delay = backoffDelay(failures)
  process.stderr.write(`inb0x: imap: reconnecting in ${Math.round(delay / 1000)}s\n`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    void connect(oauth2, userEmail, mcp)
  }, delay)
}

/** Test hook: close the live connection as a network drop would. */
export function _simulateDrop() {
  try { imapClient?.close() } catch {}
}
