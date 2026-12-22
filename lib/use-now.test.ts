import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useNow } from "@/hooks/use-now"

const hook = vi.hoisted(() => ({
  setNow: (() => {}) as (now: Date) => void,
  cleanup: () => {},
  ensureClockSync: () => {},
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
  correctedNowMs: () => Date.now() + 5250,
  ensureClockSync: () => hook.ensureClockSync(),
}))

describe("useNow", () => {
  const shown: number[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 0, 0, 100))
    vi.stubGlobal("window", globalThis)
    shown.length = 0
    hook.setNow = (now) => shown.push(now.getTime())
    hook.ensureClockSync = vi.fn()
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

  it("stops ticking once unmounted", () => {
    useNow()
    hook.cleanup()
    vi.advanceTimersByTime(5000)

    expect(shown).toHaveLength(1)
  })
})
