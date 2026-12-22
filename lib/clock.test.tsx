import { renderToStaticMarkup } from "react-dom/server"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { Clock } from "@/components/clock"

// The time the sync settled on, far from the device's own clock below.
const corrected = new Date("2026-08-17T21:34:56.000Z")

vi.mock("@/hooks/use-now", () => ({ useNow: () => corrected }))
vi.mock("@/lib/clock-sync", () => ({
  correctedNowMs: () => corrected.getTime(),
  getDeviceClock: () => ({ offsetMs: 340, errorMs: 20 }),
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
  const zone = process.env.TZ

  beforeAll(() => {
    process.env.TZ = "Europe/Zurich"
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.UTC(2030, 0, 1))
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) })
  })

  afterAll(() => {
    process.env.TZ = zone
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("shows the corrected time in the visitor's zone, not the device's", () => {
    const html = renderToStaticMarkup(<Clock />)
    const pairs = [...html.matchAll(/data-pair="\d"[^>]*>([^<]*)</g)]

    expect(pairs.map((pair) => pair[1])).toEqual(["23", "34", "56"])
    expect(html).toContain('dateTime="2026-08-17T21:34:56.000Z"')
  })

  it("captions it with the date, week, zone and offset of that moment", () => {
    const html = renderToStaticMarkup(<Clock />)

    expect(html).toContain("Monday, 17 August 2026")
    expect(html).toContain("W34")
    expect(html).toContain("Central European Summer Time")
    expect(html).toContain("UTC+02:00")
    expect(html).toContain("Device 0.34 s behind ±0.02 s")
  })
})
