import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

interface FakeAnimation {
  keyframes: Keyframe[]
  options: KeyframeAnimationOptions
  currentTime: number
  cancel: () => void
}

const face = vi.hoisted(() => ({
  animations: [] as FakeAnimation[],
  cleanup: (() => {}) as void | (() => void),
}))

// An element that records the animations started on it.
function element(pair?: string) {
  return {
    dataset: { pair },
    animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      const animation = { keyframes, options, currentTime: 0, cancel() {} }
      face.animations.push(animation)
      return animation
    },
  }
}

// Runs the component outside React, with its layout effect fired at once on a stand-in face.
vi.mock("react", () => ({
  useRef: () => ({
    current: {
      querySelectorAll: (selector: string) =>
        selector === "[data-pair]"
          ? ["0", "1", "2"].map(element)
          : [element(), element()],
    },
  }),
  useSyncExternalStore: <T>(_subscribe: unknown, getSnapshot: () => T) =>
    getSnapshot(),
  useLayoutEffect: (effect: () => void | (() => void)) => {
    face.cleanup = effect()
  },
}))
vi.mock("@/hooks/use-now", () => ({ useNow: () => new Date(Date.now()) }))
// The sync found the device 5.25 s behind.
vi.mock("@/lib/clock-sync", () => ({
  correctedNowMs: () => Date.now() + 5250,
  getDeviceClock: () => null,
  getSyncState: () => "checked",
  subscribeDeviceClock: () => () => {},
}))

describe("the colons on the clock face", () => {
  let reduceMotion = false

  const pauses = () =>
    face.animations.filter(({ options }) => options.iterations === Infinity)

  async function showClock() {
    const { Clock } = await import("@/components/clock")
    Clock()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 0, 0, 100))
    vi.resetModules()
    vi.stubGlobal("window", globalThis)
    vi.stubGlobal("matchMedia", () => ({ matches: reduceMotion }))
    reduceMotion = false
    face.animations.length = 0
    face.cleanup = undefined
  })

  afterEach(() => {
    face.cleanup?.()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("stay still for a visitor who asked for less motion", async () => {
    reduceMotion = true
    await showClock()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(face.animations).toEqual([])
  })

  it("go dark for the last tenth of each second", async () => {
    await showClock()
    await vi.advanceTimersByTimeAsync(620)

    expect(pauses()).toHaveLength(2)
    expect(pauses()[0].keyframes).toEqual([
      { opacity: 1, offset: 0 },
      { opacity: 1, offset: 0.9 },
      { opacity: 0, offset: 0.9 },
      { opacity: 0, offset: 1 },
    ])
  })

  it("keep the corrected second, not the device's", async () => {
    // The pause starts 620ms in, at device .720 and corrected .970.
    await showClock()
    await vi.advanceTimersByTimeAsync(620)
    expect(pauses().map((pause) => pause.currentTime)).toEqual([970, 970])

    // Inside a frame of the true phase, so the next resync leaves them be.
    for (const pause of pauses()) pause.currentTime = 980
    await vi.advanceTimersByTimeAsync(5000)
    expect(pauses().map((pause) => pause.currentTime)).toEqual([980, 980])
  })

  it("are back in step within a second of waking", async () => {
    await showClock()
    await vi.advanceTimersByTimeAsync(620)

    // Asleep, the wall clock goes on while timers and animations stand still.
    vi.setSystemTime(Date.UTC(2026, 0, 1, 14, 0, 0, 0))
    await vi.advanceTimersByTimeAsync(1000)
    expect(pauses().map((pause) => pause.currentTime)).toEqual([250, 250])
  })
})
