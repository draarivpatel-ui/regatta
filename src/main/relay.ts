// Relay: notice when an agent hits its usage limit, resume it at reset or continue in another agent.
// See docs/design/phase4.md.

import type { LimitInfo } from '../shared/types'

export { formatResetTime } from '../shared/reset-time'

/** A limit message is only read off the bottom of the screen, where the agent just wrote it. */
const TAIL_LINES = 12

/** How much of the screen goes into the carry-over brief. */
const BRIEF_SCREEN_LINES = 40

/**
 * Words that turn a mention of a limit into the agent saying the limit stopped it.
 * Without one of these the line is only talking about limits, for example
 * "add rate limiting to the API".
 */
const LIMIT_EVENT = /reached|exceeded|exhausted|\bhit\b|\bresets?\b|will\s+reset|try\s+again|come\s+back/i

/** The same said of a limit that did not stop it. Only these words are left out: another limit on the same line can still be reached. */
const NOT_REACHED = /\blimit\s+(?:(?:is|was|has)\s+not|(?:is|was|has)n['’]t|not)\s+(?:been\s+)?(?:reached|exceeded|exhausted|hit)\b/gi

/** Ways an agent names the limit it ran into. */
const NAMED_LIMIT = /(?:usage|session|daily|weekly|monthly|hourly|rate)\s+limit|\d+\s*[- ]?\s*hour\s+limit/i

/** "limit reached", "hit the limit", "the limit will reset": the same event, other words. */
const PLAIN_LIMIT = [
  /\blimit\s+(?:was\s+)?(?:reached|exceeded|exhausted|will\s+reset)\b/i,
  /\b(?:reached|hit|exceeded|exhausted)\b[^.\n]{0,40}\blimit\b/i,
  /\blimit\b[^.\n]{0,40}\b(?:reached|exceeded|exhausted|resets?|will\s+reset)\b/i,
  /\blimit\b[^.\n]{0,30}\btry\s+again\b/i,
  /\btry\s+again\b[^.\n]{0,30}\blimit\b/i
]

/** True when a single screen line reports a usage limit, not code or prose about limits. */
export function isLimitLine(line: string): boolean {
  line = line.replace(NOT_REACHED, ' ')
  if (!/\blimit\b/i.test(line)) return false
  if (NAMED_LIMIT.test(line)) return LIMIT_EVENT.test(line)
  return PLAIN_LIMIT.some((re) => re.test(line))
}

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

interface ZoneParts extends WallClock {
  second: number
}

const WEEKDAYS: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6
}

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
}

const WEEKDAY = String.raw`mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?`
const MONTH = String.raw`jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?`
const NAMED_ZONE = String.raw`\(\s*(?<zone>UTC|GMT|[A-Za-z_]+(?:\/[A-Za-z_+-]+)+)\s*\)`

const CLOCK_TIME_RE = new RegExp(
  String.raw`(?:resets?|try\s+again|available\s+again|come\s+back)\s+(?:at\s+)?` +
    String.raw`(?:(?<weekday>${WEEKDAY})\s+|` +
    String.raw`(?<month>${MONTH})\s+(?<day>\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(?:(?<year>\d{4})\s*,?\s*)?)?` +
    String.raw`(?:at\s+)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<half>[ap]\s*\.?\s*m\s*\.?)?` +
    String.raw`\s*(?:${NAMED_ZONE})?`,
  'gi'
)

/** The day, when it is written behind the clock time: "5pm on Oct 20, 2026", "17:00 on 20 Oct", "5pm tomorrow". */
const DAY_AFTER_RE = new RegExp(
  String.raw`^\s*,?\s*(?:on\s+)?(?:(?<weekday>${WEEKDAY})|(?<tomorrow>tomorrow)|` +
    String.raw`(?:(?<month>${MONTH})\s+(?<day>\d{1,2})(?:st|nd|rd|th)?|(?<dayFirst>\d{1,2})(?:st|nd|rd|th)?\s+(?<monthLast>${MONTH}))` +
    String.raw`(?:\s*,?\s*(?<year>\d{4}))?)\b\s*(?:${NAMED_ZONE})?`,
  'i'
)

/** A short zone name behind the time. Only UTC and GMT mean the same everywhere. */
const SHORT_ZONE_RE = /^\s*\(?(UTC|GMT|[ECMP][SD]?T|AK[SD]T|HST|BST|IST|CES?T|EES?T|JST|KST|AES?T|AEDT)\b\)?/

/** Milliseconds since 1970 of a UTC wall time, with years under 100 kept as themselves. */
function utcMs(year: number, month: number, day: number, hour: number, minute: number, second: number): number {
  const value = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  if (year >= 0 && year < 100) value.setUTCFullYear(year)
  return value.getTime()
}

function leapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

/** True when the date exists on the calendar. */
function validDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false
  const lengths = [31, leapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= (lengths[month - 1] ?? 0)
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(utcMs(year, month, day, 0, 0, 0)).getUTCDay()
}

function addDays(year: number, month: number, day: number, count: number): Pick<WallClock, 'year' | 'month' | 'day'> {
  const value = new Date(utcMs(year, month, day + count, 0, 0, 0))
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() }
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat | null>()

function zoneFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (zoneFormatters.has(timeZone)) return zoneFormatters.get(timeZone) ?? null
  let formatter: Intl.DateTimeFormat | null
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    })
  } catch {
    formatter = null
  }
  zoneFormatters.set(timeZone, formatter)
  return formatter
}

/** The wall time in one named zone at one instant. */
function zonedParts(timeZone: string, ms: number): ZoneParts | null {
  const formatter = zoneFormatter(timeZone)
  if (!formatter) return null
  const values: Partial<Record<string, number>> = {}
  for (const part of formatter.formatToParts(ms)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value)
  }
  const { year, month, day, hour, minute, second } = values
  if ([year, month, day, hour, minute, second].some((value) => typeof value !== 'number' || !Number.isFinite(value))) return null
  return {
    year: year!,
    month: month!,
    day: day!,
    hour: hour === 24 ? 0 : hour!,
    minute: minute!,
    second: second!
  }
}

function localTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

/** The wall time at `now`, in the named zone when there is one and in local time otherwise. */
function wallPartsAt(now: number, timeZone: string | null): ZoneParts | null {
  const zone = timeZone ?? localTimeZone()
  if (zone) return zonedParts(zone, now)
  const value = new Date(now)
  return {
    year: value.getFullYear(),
    month: value.getMonth() + 1,
    day: value.getDate(),
    hour: value.getHours(),
    minute: value.getMinutes(),
    second: value.getSeconds()
  }
}

/** How far the wall clock of `timeZone` is ahead of UTC at one instant. */
function zoneOffsetMs(timeZone: string, ms: number): number | null {
  const parts = zonedParts(timeZone, ms)
  if (!parts) return null
  return utcMs(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second) - ms
}

/**
 * Turns a wall time in a named zone into an instant. A nonexistent or ambiguous wall time
 * has zero or two answers, so it returns null rather than guessing.
 */
function zonedWallTimeMs(clock: WallClock, timeZone: string): number | null {
  if (!validDate(clock.year, clock.month, clock.day) || clock.hour > 23 || clock.minute > 59 || !zoneFormatter(timeZone)) return null
  const guess = utcMs(clock.year, clock.month, clock.day, clock.hour, clock.minute, 0)
  const offsets = new Set<number>()
  for (let hours = -48; hours <= 48; hours += 6) {
    const offset = zoneOffsetMs(timeZone, guess + hours * 3_600_000)
    if (offset === null) return null
    offsets.add(offset)
  }
  const matches = new Set<number>()
  for (const offset of offsets) {
    const candidate = guess - offset
    const parts = zonedParts(timeZone, candidate)
    if (
      parts &&
      parts.year === clock.year &&
      parts.month === clock.month &&
      parts.day === clock.day &&
      parts.hour === clock.hour &&
      parts.minute === clock.minute &&
      parts.second === 0
    ) {
      matches.add(candidate)
    }
  }
  return matches.size === 1 ? [...matches][0]! : null
}

/** Turns a wall time into an instant in the named zone, or in local time without one. */
function wallTimeMs(clock: WallClock, timeZone: string | null): number | null {
  if (!validDate(clock.year, clock.month, clock.day) || clock.hour > 23 || clock.minute > 59) return null
  if (timeZone) return zonedWallTimeMs(clock, timeZone)
  const zone = localTimeZone()
  if (zone) return zonedWallTimeMs(clock, zone)
  const value = new Date(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, 0, 0)
  if (
    value.getFullYear() !== clock.year ||
    value.getMonth() !== clock.month - 1 ||
    value.getDate() !== clock.day ||
    value.getHours() !== clock.hour ||
    value.getMinutes() !== clock.minute
  ) {
    return null
  }
  return value.getTime()
}

function clockTimeFrom(groups: Record<string, string | undefined>): { hour: number; minute: number } | null {
  const hour = Number(groups['hour'])
  const minute = groups['minute'] === undefined ? 0 : Number(groups['minute'])
  const half = (groups['half'] ?? '').replace(/[^ap]/gi, '').toLowerCase()
  if (groups['minute'] === undefined && !half) return null
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) return null
  if (half) {
    if (hour < 1 || hour > 12) return null
    return { hour: half === 'p' ? (hour === 12 ? 12 : hour + 12) : hour === 12 ? 0 : hour, minute }
  }
  return hour <= 23 ? { hour, minute } : null
}

/** The next future instant for the date and clock time one match describes. */
function matchedResetTime(groups: Record<string, string | undefined>, now: number): number | null {
  const clock = clockTimeFrom(groups)
  if (!clock) return null
  const zone = groups['zone'] ?? null
  if (zone && !zoneFormatter(zone)) return null
  const nowParts = wallPartsAt(now, zone)
  if (!nowParts) return null

  const weekdayName = (groups['weekday'] ?? '').toLowerCase()
  if (weekdayName) {
    const wanted = WEEKDAYS[weekdayName]
    if (wanted === undefined) return null
    const today = weekdayOf(nowParts.year, nowParts.month, nowParts.day)
    const first = addDays(nowParts.year, nowParts.month, nowParts.day, (wanted - today + 7) % 7)
    let instant = wallTimeMs({ ...first, ...clock }, zone)
    if (instant !== null && instant <= now) {
      const nextWeek = addDays(first.year, first.month, first.day, 7)
      instant = wallTimeMs({ ...nextWeek, ...clock }, zone)
    }
    return instant !== null && instant > now ? instant : null
  }

  const monthName = (groups['month'] ?? '').toLowerCase()
  if (monthName) {
    const month = MONTHS[monthName]
    const day = Number(groups['day'])
    if (month === undefined || !Number.isFinite(day)) return null
    const explicitYear = groups['year'] === undefined ? null : Number(groups['year'])
    let year = explicitYear ?? nowParts.year
    for (let tries = 0; tries < 10; tries += 1) {
      if (!validDate(year, month, day)) {
        if (explicitYear !== null) return null
        year += 1
        continue
      }
      const instant = wallTimeMs({ year, month, day, ...clock }, zone)
      if (instant !== null && instant > now) return instant
      if (instant === null || explicitYear !== null) return null
      year += 1
    }
    return null
  }

  const today = { year: nowParts.year, month: nowParts.month, day: nowParts.day }
  if (groups['tomorrow']) return wallTimeMs({ ...addDays(today.year, today.month, today.day, 1), ...clock }, zone)
  let instant = wallTimeMs({ ...today, ...clock }, zone)
  if (instant !== null && instant <= now) {
    const tomorrow = addDays(today.year, today.month, today.day, 1)
    instant = wallTimeMs({ ...tomorrow, ...clock }, zone)
  }
  return instant !== null && instant > now ? instant : null
}

/** Adds what is written behind the clock time (a zone, a day) to a match. Null when the zone is not a known one. */
function withWhatFollows(groups: Record<string, string | undefined>, rest: string): Record<string, string | undefined> | null {
  const all = { ...groups }
  let text = rest
  const readZone = (): boolean => {
    const zone = all['zone'] ? null : SHORT_ZONE_RE.exec(text)
    if (!zone) return true
    all['zone'] = zone[1]
    text = text.slice(zone[0].length)
    return zone[1] === 'UTC' || zone[1] === 'GMT'
  }
  if (!readZone()) return null
  if (all['weekday'] || all['month']) return all
  const after = DAY_AFTER_RE.exec(text)
  if (!after) return all
  const day = after.groups ?? {}
  all['weekday'] = day['weekday']
  all['tomorrow'] = day['tomorrow']
  all['month'] = day['month'] ?? day['monthLast']
  all['day'] = day['day'] ?? day['dayFirst']
  all['year'] = day['year']
  all['zone'] ??= day['zone']
  text = text.slice(after[0].length)
  return readZone() ? all : null
}

/**
 * Reads a clock time the agent gave, for example "resets 6:30pm", "resets at 18:30",
 * "try again at 3am", or one with a date such as "resets Oct 20, 5pm". A bare number
 * with no minutes and no am or pm is a count ("try again 5 times"), not a time, so it
 * is skipped. A date without a year means the next such day in the future.
 */
function parseClockTime(text: string, now: number): number | null {
  CLOCK_TIME_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = CLOCK_TIME_RE.exec(text)) !== null) {
    const groups = withWhatFollows((m.groups ?? {}) as Record<string, string | undefined>, text.slice(CLOCK_TIME_RE.lastIndex))
    const instant = groups && matchedResetTime(groups, now)
    if (instant !== null) return instant
  }
  return null
}

const AMOUNT = String.raw`\d+\s*(?:w(?:eeks?|ks?)?|d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?)(?![a-z])`
const WAIT_RE = new RegExp(String.raw`${AMOUNT}(?:[\s,]*(?:and\s+)?${AMOUNT})*`, 'i')
const UNIT_MS: Record<string, number> = { w: 7 * 86_400_000, d: 86_400_000, h: 3_600_000, m: 60_000 }

/**
 * Reads how long the agent said to wait, for example "in 1h 59m" or "in 3 days 2 hours". Only behind
 * the words that talk about waiting: a number before them is the size of the limit ("5 hour limit").
 */
function parseDelay(text: string, now: number): number | null {
  const from = text.search(/\b(?:resets?|try\s+again|retry|wait|in\s+\d)/i)
  const wait = WAIT_RE.exec(text.slice(Math.max(0, from)))
  if (!wait) return null
  let ms = 0
  for (const [, count, unit] of wait[0].matchAll(/(\d+)\s*([a-z])/gi)) ms += Number(count) * UNIT_MS[unit!.toLowerCase()]!
  return now + ms
}

/**
 * Reads the reset time out of limit text. A clock time wins over a wait, and a wait is
 * only read when the line talks about waiting, so "5-hour limit reached" stays unknown
 * instead of guessing a reset.
 */
function parseResetsAt(text: string, now: number): number | null {
  const clock = parseClockTime(text, now)
  if (clock !== null) return clock
  if (!/resets?|try\s+again|retry|wait|\bin\s+\d/i.test(text)) return null
  return parseDelay(text, now)
}

/** The last row of a dialog in a round frame, and the first. */
const FRAME_END = /^\s*╰─+╯\s*$/u
const FRAME_START = /^\s*╭─+╮\s*$/u

/**
 * The rows a limit message is looked for in: the last ones, or the whole dialog when one in a frame ends the screen.
 * The usage limit choice of Gemini CLI 0.74.1 (components/ProQuotaDialog.tsx) is taller than the tail, and its message
 * stands at the top. In a frame of 12 rows and more, rows above the dialog are not read, so an older message does not count again. A shorter one is read with the last 12 rows as before.
 */
function limitRows(screen: string): string[] {
  const filled = screen.split('\n').filter((line) => line.trim().length > 0)
  const end = filled.findLastIndex((line) => FRAME_END.test(line))
  const start = filled.slice(0, end + 1).findLastIndex((line) => FRAME_START.test(line))
  const ends = end !== -1 && start !== -1 && end >= filled.length - 3
  return filled.slice(ends ? Math.max(0, Math.min(start, filled.length - TAIL_LINES)) : -TAIL_LINES)
}

/** Finds a usage limit message in the visible screen text. Pure, unit tested. */
export function detectLimit(screen: string, now: number): LimitInfo | null {
  const tail = limitRows(screen)
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i]!
    if (!isLimitLine(line)) continue
    const text = line.trim()
    // A reset time sometimes sits on the line under the message. Other lines have times of their own, such as
    // how long the turn took.
    const resetsAt = parseResetsAt(text, now) ?? parseResetsAt(tail[i + 1] ?? '', now)
    return { text, resetsAt, resumeScheduled: false }
  }
  return null
}

/** Blank space off the end, without eating the leading status column of git output. */
function trimTail(text: string): string {
  return text.replace(/\s+$/, '')
}

/** The carry-over brief typed into the new agent. Plain text, no model involved. */
export function buildBrief(input: {
  agentName: string
  lastPrompt: string
  gitStatus: string
  diffStat: string
  screenTail: string
}): string {
  const parts: string[] = [`Continuing work that ${input.agentName} started. It stopped at its usage limit.`]
  const lastPrompt = input.lastPrompt.trim()
  if (lastPrompt) parts.push(`What the user asked last:\n${lastPrompt}`)
  const changes = [input.gitStatus, input.diffStat].map(trimTail).filter((part) => part.trim().length > 0)
  if (changes.length > 0) parts.push(`Files changed so far (git status):\n${changes.join('\n\n')}`)
  const screenTail = trimTail(
    input.screenTail
      .split('\n')
      .filter((line) => line.trim().length > 0)
      // The line that reported the limit is left out: the new agent did not hit a limit, and
      // a copy of that line on its screen would put a relay card on a pane that is fine.
      .filter((line) => !isLimitLine(line))
      .slice(-BRIEF_SCREEN_LINES)
      .join('\n')
  )
  if (screenTail) parts.push(`The end of its screen:\n${screenTail}`)
  parts.push('Carry on from here.')
  return parts.join('\n\n')
}
