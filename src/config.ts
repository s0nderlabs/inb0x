import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'
import { homedir } from 'os'
import type { InboxConfig } from './types.js'
import { DEFAULT_CONFIG } from './types.js'

export function configPath(): string {
  return join(homedir(), '.config', 'inb0x', 'config.json')
}

/** The file may be edited by hand: "finance" counts as ["finance"], anything that is not text is dropped. */
export function labelList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value]
  return list.filter((l): l is string => typeof l === 'string' && l.trim() !== '')
}

export function loadConfig(): InboxConfig {
  try {
    const raw = readFileSync(configPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<InboxConfig>
    const notifications = { ...DEFAULT_CONFIG.notifications, ...parsed.notifications }
    return { notifications: { ...notifications, labels: labelList(notifications.labels) } }
  } catch {
    return DEFAULT_CONFIG
  }
}

export function saveConfig(config: InboxConfig): void {
  const path = configPath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n')
}

/** Decode IMAP modified UTF-7 ("R&AOk-sum&AOk-", "a &- b"), which Gmail may use for label names. */
export function decodeImapUtf7(s: string): string {
  return s.replace(/&([^-]*)-/g, (_, b64: string) =>
    b64 === '' ? '&' : Buffer.from(b64.replace(/,/g, '/'), 'base64').swap16().toString('utf16le'))
}

/** Case-insensitive, and "\\Important" (IMAP system label form) equals "important". */
function normalizeLabel(name: string): string {
  return name.trim().replace(/^\\+/, '').toLowerCase()
}

/** True if the mail carries any of the wanted labels. Exact names: "finance" does not match "finance/bills". */
export function hasWantedLabel(wanted: string[], mailLabels: string[]): boolean {
  const have = new Set<string>()
  for (const l of mailLabels) {
    have.add(normalizeLabel(l))
    try { have.add(normalizeLabel(decodeImapUtf7(l))) } catch {}
  }
  return wanted.some(w => have.has(normalizeLabel(w)))
}

export function shouldNotify(
  config: InboxConfig,
  from: string,
  labels: string[],
  subject: string,
): boolean {
  const { notifications } = config

  // VIP always breaks through
  if (notifications.vip.some(v => from.toLowerCase().includes(v.toLowerCase()))) {
    return true
  }

  // Keyword filter — always notify if subject matches
  if (notifications.keywords.some(kw => subject.toLowerCase().includes(kw.toLowerCase()))) {
    return true
  }

  // Quiet hours check
  if (notifications.quiet_hours) {
    const now = new Date()
    const hours = now.getHours()
    const minutes = now.getMinutes()
    const current = hours * 60 + minutes
    const [startH, startM] = notifications.quiet_hours.start.split(':').map(Number)
    const [endH, endM] = notifications.quiet_hours.end.split(':').map(Number)
    const start = startH * 60 + startM
    const end = endH * 60 + endM

    if (start > end) {
      // Overnight: e.g., 22:00 - 07:00
      if (current >= start || current < end) return false
    } else {
      if (current >= start && current < end) return false
    }
  }

  // Label filter: when set, the chosen labels decide instead of the category
  // filter, so labelled mail notifies whatever its category
  if (notifications.labels.length > 0) {
    return hasWantedLabel(notifications.labels, labels)
  }

  // Category filter
  const categoryLabels = labels
    .filter(l => l.startsWith('CATEGORY_'))
    .map(l => l.replace('CATEGORY_', '').toLowerCase())

  // If no category labels, treat as primary
  if (categoryLabels.length === 0) categoryLabels.push('primary')

  return categoryLabels.some(c => notifications.categories.includes(c))
}
