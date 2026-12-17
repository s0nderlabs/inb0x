import { execFileSync } from 'node:child_process'

// Decide whether this process should run the live IMAP watcher.
//
// Every Claude Code session that has the plugin enabled starts its own inb0x
// server, but Claude Code only shows channel notifications in a session that
// was launched with inb0x in --channels. A watcher anywhere else holds an IMAP
// connection (Gmail allows about 15 per account) and its notifications go
// nowhere. So the watcher runs only when the Claude Code process that started
// us lists inb0x in --channels (or --dangerously-load-development-channels).
// The Gmail API tools work in every session either way.
//
// Override with INB0X_IMAP=1 (always watch) or INB0X_IMAP=0 (never watch).
// If no Claude Code ancestor can be found (another MCP client), we watch, as
// before.

export type WatchDecision = { watch: boolean; reason: string }

/** Pure decision from an ancestor command line (exported for tests). */
export function decideFromCommand(cmd: string | null): WatchDecision {
  if (cmd === null) return { watch: true, reason: 'no Claude Code parent found' }
  const listed = channelValues(cmd).some(v => /^(plugin|server):(inb0x|email)(@|$)/.test(v))
  return listed
    ? { watch: true, reason: 'inb0x is in this session\'s channels' }
    : {
        watch: false,
        reason: 'inb0x is not in this session\'s --channels, so notifications could not show here; set INB0X_IMAP=1 to force the watcher on',
      }
}

const CHANNEL_FLAGS = new Set(['--channels', '--dangerously-load-development-channels'])

/** Every channel entry named on the command line, in any of the accepted forms:
 *  `--channels=a,b`, `--channels a b`, `--channels a --channels b`. */
export function channelValues(cmd: string): string[] {
  const tokens = cmd.split(/\s+/).filter(Boolean)
  const values: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const eq = tok.indexOf('=')
    const flag = eq === -1 ? tok : tok.slice(0, eq)
    if (!CHANNEL_FLAGS.has(flag)) continue
    if (eq !== -1) values.push(...tok.slice(eq + 1).split(','))
    else {
      while (i + 1 < tokens.length && !tokens[i + 1]!.startsWith('-')) {
        values.push(...tokens[++i]!.split(','))
      }
    }
  }
  return values.map(v => v.trim()).filter(Boolean)
}

function commandOf(pid: number): { ppid: number; cmd: string } | null {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const m = out.match(/^(\d+)\s+(.*)$/s)
    return m ? { ppid: Number(m[1]), cmd: m[2] } : null
  } catch {
    return null
  }
}

/** True for the Claude Code CLI itself, not for this plugin's own bun processes. */
export function isClaudeCommand(cmd: string): boolean {
  const exe = cmd.split(/\s+/)[0] ?? ''
  return /(^|\/)claude$/.test(exe) || /\/claude\/versions\/[^/\s]+$/.test(exe)
}

export function shouldWatch(env: NodeJS.ProcessEnv = process.env): WatchDecision {
  const forced = env.INB0X_IMAP
  if (forced === '1' || forced === 'true') return { watch: true, reason: 'INB0X_IMAP=1' }
  if (forced === '0' || forced === 'false') return { watch: false, reason: 'INB0X_IMAP=0' }

  let pid = process.ppid
  for (let depth = 0; depth < 6 && pid > 1; depth++) {
    const info = commandOf(pid)
    if (!info) break
    if (isClaudeCommand(info.cmd)) return decideFromCommand(info.cmd)
    pid = info.ppid
  }
  return decideFromCommand(null)
}
