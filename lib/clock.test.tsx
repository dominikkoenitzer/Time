import { renderToStaticMarkup } from "react-dom/server"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { Clock } from "@/components/clock"
import type { DeviceClock, SyncState } from "@/lib/clock-sync"

// The time the sync settled on, far from the device's own clock below.
const corrected = new Date("2026-08-17T21:34:56.000Z")

const shown = vi.hoisted(() => ({
  mounted: true,
  device: { offsetMs: 340, errorMs: 20 } as DeviceClock | null,
  state: "checked" as SyncState,
}))

vi.mock("@/hooks/use-now", () => ({
  useNow: () => (shown.mounted ? corrected : null),
}))
vi.mock("@/lib/clock-sync", () => ({
  correctedNowMs: () => corrected.getTime(),
  getDeviceClock: () => shown.device,
  getSyncState: () => shown.state,
  subscribeDeviceClock: () => () => {},
}))
// Reads the client snapshot during a server render, so the device caption shows.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>()
  return {
    ...actual,
    useSyncExternalStore: <T,>(
      subscribe: (onChange: () => void) => () => void,
      getSnapshot: () => T
    ) => actual.useSyncExternalStore(subscribe, getSnapshot, getSnapshot),
  }
})

describe("the clock face", () => {
  afterEach(() => {
    shown.mounted = true
    shown.device = { offsetMs: 340, errorMs: 20 }
    shown.state = "checked"
  })

  beforeAll(() => {
    vi.stubEnv("TZ", "Europe/Zurich")
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.UTC(2030, 0, 1))
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) })
  })

  afterAll(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("shows the corrected time in the visitor's zone, not the device's", () => {
    const html = renderToStaticMarkup(<Clock />)
    const pairs = [...html.matchAll(/data-pair="\d"[^>]*>([^<]*)</g)]

    expect(pairs.map((pair) => pair[1])).toEqual(["23", "34", "56"])
    expect(html).toContain('dateTime="2026-08-17T21:34:56.000Z"')
  })

  it("writes an hour before ten with two digits", () => {
    corrected.setTime(Date.parse("2026-08-17T05:04:03.000Z"))
    try {
      const html = renderToStaticMarkup(<Clock />)
      const pairs = [...html.matchAll(/data-pair="\d"[^>]*>([^<]*)</g)]

      expect(pairs.map((pair) => pair[1])).toEqual(["07", "04", "03"])
    } finally {
      corrected.setTime(Date.parse("2026-08-17T21:34:56.000Z"))
    }
  })

  it("captions it with the date, week, zone and offset of that moment", () => {
    const html = renderToStaticMarkup(<Clock />)

    expect(html).toContain("Monday, 17 August 2026")
    expect(html).toContain("W34")
    expect(html).toContain("Central European Summer Time")
    expect(html).toContain("UTC+02:00")
    expect(html).toContain("Device 0.34 s behind ±0.02 s")
  })

  it.each([
    ["syncing", "Syncing"],
    ["failed", "Not synced"],
    ["unchecked", "Server time unchecked"],
  ] as const)("says so while the sync is %s", (state, said) => {
    shown.device = null
    shown.state = state

    expect(renderToStaticMarkup(<Clock />)).toContain(`>${said}</p>`)
  })

  it("says it needs JavaScript in the page the server sends, and only there", () => {
    expect(renderToStaticMarkup(<Clock />)).not.toContain("<noscript>")
    shown.mounted = false
    shown.device = null
    shown.state = "syncing"
    const html = renderToStaticMarkup(<Clock />)

    expect(html).toContain(
      "<noscript>The clock needs JavaScript to run</noscript>"
    )
    expect(html).not.toContain("Syncing")
  })
})
