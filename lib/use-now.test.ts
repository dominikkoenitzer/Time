import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useNow } from "@/hooks/use-now"

const hook = vi.hoisted(() => ({
  setNow: (() => {}) as (now: Date) => void,
  cleanup: () => {},
  ensureClockSync: () => {},
  offsetMs: 5250,
  onSync: () => {},
}))

// Runs the hook outside React: the effect fires at once and every render's state is recorded.
vi.mock("react", () => ({
  useState: () => [null, (now: Date) => hook.setNow(now)],
  useEffect: (effect: () => () => void) => {
    hook.cleanup = effect()
  },
}))
// The sync found the device 5.25 s behind.
vi.mock("@/lib/clock-sync", () => ({
  correctedNowMs: () => Date.now() + hook.offsetMs,
  ensureClockSync: () => hook.ensureClockSync(),
  subscribeDeviceClock: (onChange: () => void) => {
    hook.onSync = onChange
    return () => (hook.onSync = () => {})
  },
}))

describe("useNow", () => {
  const shown: number[] = []
  let page = new EventTarget()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 0, 0, 100))
    vi.stubGlobal("window", globalThis)
    page = new EventTarget()
    vi.stubGlobal("document", page)
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page))
    vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page))
    shown.length = 0
    hook.setNow = (now) => shown.push(now.getTime())
    hook.ensureClockSync = vi.fn()
    hook.offsetMs = 5250
  })

  afterEach(() => {
    hook.cleanup()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("starts the sync and shows the corrected time at once", () => {
    useNow()

    expect(hook.ensureClockSync).toHaveBeenCalledTimes(1)
    expect(shown).toEqual([Date.UTC(2026, 0, 1, 12, 0, 5, 350)])
  })

  it("ticks on the corrected second, not the device's", () => {
    useNow()
    vi.advanceTimersByTime(649)
    expect(shown).toHaveLength(1)

    vi.advanceTimersByTime(1)
    expect(shown).toEqual([
      Date.UTC(2026, 0, 1, 12, 0, 5, 350),
      Date.UTC(2026, 0, 1, 12, 0, 6),
    ])
  })

  it("moves to the new second as soon as the sync moves the clock", () => {
    useNow()
    vi.advanceTimersByTime(100)
    // A quicker answer finds the device 600ms further behind: corrected 12:00:06.050.
    hook.offsetMs = 5850
    hook.onSync()
    expect(shown.at(-1)).toBe(Date.UTC(2026, 0, 1, 12, 0, 6, 50))

    vi.advanceTimersByTime(949)
    expect(shown).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(shown.at(-1)).toBe(Date.UTC(2026, 0, 1, 12, 0, 7))
  })

  it("keeps one tick a second after a sync", () => {
    useNow()
    vi.advanceTimersByTime(200)
    hook.onSync()
    vi.advanceTimersByTime(2000)

    expect(shown).toEqual([
      Date.UTC(2026, 0, 1, 12, 0, 5, 350),
      Date.UTC(2026, 0, 1, 12, 0, 5, 550),
      Date.UTC(2026, 0, 1, 12, 0, 6),
      Date.UTC(2026, 0, 1, 12, 0, 7),
    ])
  })

  it("does not flash the second just left after a small step back", () => {
    useNow()
    // Ten milliseconds into 12:00:06 the sync moves the time back by 20ms, then by 20ms more.
    vi.advanceTimersByTime(660)
    hook.offsetMs = 5230
    hook.onSync()
    hook.offsetMs = 5210
    hook.onSync()
    vi.advanceTimersByTime(1200)

    expect(shown).toEqual([
      Date.UTC(2026, 0, 1, 12, 0, 5, 350),
      Date.UTC(2026, 0, 1, 12, 0, 6),
      Date.UTC(2026, 0, 1, 12, 0, 6),
      Date.UTC(2026, 0, 1, 12, 0, 7),
    ])
  })

  it("shows a larger step back at once, also into the second before", () => {
    useNow()
    // At 12:00:06.050 the time moves back by 950ms, most of a second before the one shown.
    vi.advanceTimersByTime(700)
    hook.offsetMs = 4300
    hook.onSync()

    expect(shown.at(-1)).toBe(Date.UTC(2026, 0, 1, 12, 0, 5, 100))
    vi.advanceTimersByTime(900)
    expect(shown.at(-1)).toBe(Date.UTC(2026, 0, 1, 12, 0, 6))
  })

  it("stops ticking once unmounted", () => {
    useNow()
    hook.cleanup()
    vi.advanceTimersByTime(5000)
    page.dispatchEvent(new Event("visibilitychange"))
    page.dispatchEvent(new Event("pageshow"))

    expect(shown).toHaveLength(1)
  })

  // Setting the clock without running the timers is what a frozen page wakes up to.
  it.each(["visibilitychange", "pageshow"])(
    "shows the right time at once on %s, with one timer",
    (event) => {
      useNow()
      vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 30, 0, 100))
      page.dispatchEvent(new Event(event))

      expect(shown.at(-1)).toBe(Date.UTC(2026, 0, 1, 12, 30, 5, 350))
      expect(vi.getTimerCount()).toBe(1)

      vi.advanceTimersByTime(650)
      expect(shown).toHaveLength(3)
      expect(shown.at(-1)).toBe(Date.UTC(2026, 0, 1, 12, 30, 6))
    }
  )
})
