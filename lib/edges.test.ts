import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  formatLongDate,
  formatUtcOffset,
  getIsoWeek,
  getTimeZoneName,
  getWallClock,
  pad,
} from "./time"

const HOUR = 3_600_000
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
]
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]

interface Change {
  /** The instant the offset changes, in UTC. */
  at: string
  /** Minutes east of Greenwich before and after it. */
  before: number
  after: number
}

interface Zone {
  /** Minutes east of Greenwich in February and at the year end. */
  winter: number
  changes: Change[]
}

// Written out from the published rules, so nothing here asks Intl for the answer.
const ZONES: Record<string, Zone> = {
  "Europe/Zurich": {
    winter: 60,
    changes: [
      { at: "2026-03-29T01:00:00Z", before: 60, after: 120 },
      { at: "2026-10-25T01:00:00Z", before: 120, after: 60 },
    ],
  },
  "America/New_York": {
    winter: -300,
    changes: [
      { at: "2026-03-08T07:00:00Z", before: -300, after: -240 },
      { at: "2026-11-01T06:00:00Z", before: -240, after: -300 },
    ],
  },
  "Australia/Lord_Howe": {
    winter: 660,
    changes: [
      { at: "2026-04-04T15:00:00Z", before: 660, after: 630 },
      { at: "2026-10-03T15:30:00Z", before: 630, after: 660 },
    ],
  },
  "America/St_Johns": {
    winter: -210,
    changes: [
      { at: "2026-03-08T05:30:00Z", before: -210, after: -150 },
      { at: "2026-11-01T04:30:00Z", before: -150, after: -210 },
    ],
  },
  "Pacific/Chatham": {
    winter: 825,
    changes: [
      { at: "2026-04-04T14:00:00Z", before: 825, after: 765 },
      { at: "2026-09-26T14:00:00Z", before: 765, after: 825 },
    ],
  },
  "Asia/Kathmandu": { winter: 345, changes: [] },
  "Asia/Kolkata": { winter: 330, changes: [] },
  "Pacific/Tongatapu": { winter: 780, changes: [] },
  "Pacific/Kiritimati": { winter: 840, changes: [] },
}

/** The wall clock at `ms` in a zone `offset` minutes east, by plain arithmetic. */
function expectedWall(ms: number, offset: number) {
  const shifted = new Date(ms + offset * 60_000)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    weekday: WEEKDAYS[shifted.getUTCDay()],
  }
}

/** The ISO week by counting from the year's first Thursday, not the way lib/time does it. */
function expectedWeek(year: number, month: number, day: number): number {
  const date = Date.UTC(year, month - 1, day)
  const weekday = new Date(date).getUTCDay() || 7
  const thursday = date + (4 - weekday) * 24 * HOUR
  const weekYear = new Date(thursday).getUTCFullYear()
  let firstThursday = Date.UTC(weekYear, 0, 1)
  while (new Date(firstThursday).getUTCDay() !== 4) firstThursday += 24 * HOUR
  return Math.round((thursday - firstThursday) / (7 * 24 * HOUR)) + 1
}

/** The instant a wall time happens in a zone `offset` minutes east. */
const instantOf = (wall: string, offset: number) =>
  Date.parse(`${wall}Z`) - offset * 60_000

/** Every instant worth a look in one zone, with the offset in force at it. */
function instantsOf(zone: Zone): [label: string, ms: number, offset: number][] {
  const list: [string, number, number][] = []
  for (const change of zone.changes) {
    const at = Date.parse(change.at)
    list.push(
      [`an hour before the change at ${change.at}`, at - HOUR, change.before],
      [`a second before the change at ${change.at}`, at - 1000, change.before],
      [`the change at ${change.at}`, at, change.after],
      [`a second after the change at ${change.at}`, at + 1000, change.after],
      [`an hour after the change at ${change.at}`, at + HOUR, change.after]
    )
  }
  for (const wall of [
    "2028-02-28T23:59:59",
    "2028-02-29T00:00:00",
    "2028-02-29T12:00:00",
    "2028-02-29T23:59:59",
    "2028-03-01T00:00:00",
    "2026-12-31T23:59:59",
    "2027-01-01T00:00:00",
    "2027-01-03T23:59:59",
    "2027-01-04T00:00:00",
  ]) {
    list.push([
      `${wall} on the wall`,
      instantOf(wall, zone.winter),
      zone.winter,
    ])
  }
  return list
}

describe.each(Object.entries(ZONES))("the clock in %s", (name, zone) => {
  it.each(instantsOf(zone))("shows the right time %s", (_, ms, offset) => {
    const date = new Date(ms)
    const want = expectedWall(ms, offset)

    expect(getWallClock(date, name)).toEqual(want)
    expect(formatLongDate(date, name)).toBe(
      `${want.weekday}, ${want.day} ${MONTHS[want.month - 1]} ${want.year}`
    )
    expect(getIsoWeek(getWallClock(date, name))).toBe(
      expectedWeek(want.year, want.month, want.day)
    )
  })

  it.each(zone.changes)("renames the zone at the change at $at", (change) => {
    const at = Date.parse(change.at)
    const before = getTimeZoneName(new Date(at - 1000), name)
    const after = getTimeZoneName(new Date(at), name)

    expect(before).not.toBe("")
    expect(after).not.toBe("")
    expect(after).not.toBe(before)
  })

  // The page passes no zone and reads the offset from the Date, so this part runs with TZ set to the zone.
  describe("as the device's own zone", () => {
    beforeEach(() => {
      vi.stubEnv("TZ", name)
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it.each(instantsOf(zone))(
      "shows the right time and offset as the device's own zone %s",
      (_, ms, offset) => {
        const date = new Date(ms)
        const want = expectedWall(ms, offset)
        const sign = offset < 0 ? "-" : "+"
        const size = Math.abs(offset)

        expect(getWallClock(date)).toEqual(want)
        expect(formatLongDate(date)).toBe(
          `${want.weekday}, ${want.day} ${MONTHS[want.month - 1]} ${want.year}`
        )
        expect(formatUtcOffset(-date.getTimezoneOffset())).toBe(
          `UTC${sign}${pad(Math.floor(size / 60))}:${pad(size % 60)}`
        )
        expect(getTimeZoneName(date)).toBe(getTimeZoneName(date, name))
      }
    )
  })
})
