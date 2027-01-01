import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest"

import {
  pickBestSample,
  sampleOffsetMs,
  type DeviceClock,
  type SyncSample,
} from "./clock-sync"
import {
  formatDeviceOffset,
  formatLongDate,
  formatUtcOffset,
  getIsoWeek,
  getTimeZoneName,
  getWallClock,
  pad,
} from "./time"

describe("sampleOffsetMs: the NTP measurement", () => {
  it("reports no offset when the device clock already agrees", () => {
    // Request left at t=1000, took 200ms, so the server stamp should read 1100.
    expect(sampleOffsetMs(1100, 1000, 200)).toBe(0)
  })

  it("measures a device clock running behind", () => {
    // Server is 5s ahead: it stamps 6100 where a correct clock would read 1100.
    expect(sampleOffsetMs(6100, 1000, 200)).toBe(5000)
  })

  it("measures a device clock running ahead", () => {
    expect(sampleOffsetMs(1100, 6000, 200)).toBe(-5000)
  })

  it("attributes exactly half the round trip to the outbound leg", () => {
    // Same true offset, different latency. The correction must absorb it.
    expect(sampleOffsetMs(1000, 1000, 0)).toBe(0)
    expect(sampleOffsetMs(1050, 1000, 100)).toBe(0)
    expect(sampleOffsetMs(1500, 1000, 1000)).toBe(0)
  })

  it("bounds the error by half the round trip", () => {
    // Whatever the true offset, a sample can only be wrong by rtt/2, which is
    // the whole reason the fastest sample is preferred.
    const rtt = 80
    const truth = 4321
    const measured = sampleOffsetMs(1000 + truth + rtt / 2, 1000, rtt)
    expect(Math.abs(measured - truth)).toBeLessThanOrEqual(rtt / 2)
  })
})

describe("pickBestSample", () => {
  const samples: SyncSample[] = [
    { offsetMs: 400, rttMs: 300 },
    { offsetMs: 12, rttMs: 18 },
    { offsetMs: -900, rttMs: 1200 },
    { offsetMs: 55, rttMs: 42 },
  ]

  it("takes the lowest round trip, not the average or the last", () => {
    expect(pickBestSample(samples)).toEqual({ offsetMs: 12, rttMs: 18 })
  })

  it("is unmoved by one pathologically slow response", () => {
    const withOutlier = [...samples, { offsetMs: 99_999, rttMs: 30_000 }]
    expect(pickBestSample(withOutlier).offsetMs).toBe(12)
  })

  it("handles a single sample", () => {
    expect(pickBestSample([{ offsetMs: 7, rttMs: 9 }]).offsetMs).toBe(7)
  })
})

describe("the sync against /api/time", () => {
  type Fetch = (url: string, init?: RequestInit) => Promise<Response>

  const reply =
    (body: unknown, status = 200): Fetch =>
    async () =>
      Response.json(body, { status })

  // The server is 5s ahead of the device.
  const ahead: Fetch = async () => Response.json({ now: Date.now() + 5000 })

  // The network drops the request, as a phone link does now and then.
  const lost: Fetch = async () => {
    throw new TypeError("Failed to fetch")
  }

  // The server reached no time source and answers with its own clock.
  const unchecked: Fetch = async () =>
    Response.json({ now: Date.now() + 5000, source: "uncorrected" })

  // Like a real fetch, it only ever ends when its signal aborts.
  const hung: Fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
    })

  // Headers arrive, then the body stalls until the signal aborts.
  const stalled: Fetch = async (_url, init) =>
    new Response(
      new ReadableStream({
        start(body) {
          init?.signal?.addEventListener("abort", () =>
            body.error(init.signal?.reason)
          )
        },
      })
    )

  // A clock finer than whole steps of 100ms: its first reading comes 40ms early, so the sync does not take it for a rounded one.
  function fineClock() {
    const now = performance.now.bind(performance)
    const spy = vi
      .spyOn(performance, "now")
      .mockImplementationOnce(() => now() - 40)
    onTestFinished(() => spy.mockRestore())
  }

  async function startSync(...replies: Fetch[]) {
    let call = 0
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      replies[Math.min(call++, replies.length - 1)](url, init)
    )
    const sync = await import("./clock-sync")
    sync.ensureClockSync()
    await vi.advanceTimersByTimeAsync(0)
    return sync
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    vi.stubGlobal("window", globalThis)
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => {},
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("applies the offset the server reports", async () => {
    fineClock()
    const sync = await startSync(ahead)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
    expect(sync.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 0 })
  })

  it("takes half the round trip as the most the offset can be off by", async () => {
    // 20ms out, stamped, 20ms back.
    const sync = await startSync(async () => {
      await new Promise((done) => setTimeout(done, 20))
      const now = Date.now() + 5000
      await new Promise((done) => setTimeout(done, 20))
      return Response.json({ now })
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 20 })
  })

  it("gives an ordinary browser the margin of a first answer that stays the quickest", async () => {
    // Answers in `ms`, stamped halfway.
    const answerIn =
      (ms: number): Fetch =>
      async () => {
        await new Promise((done) => setTimeout(done, ms / 2))
        const now = Date.now() + 5000
        await new Promise((done) => setTimeout(done, ms / 2))
        return Response.json({ now })
      }
    const sync = await startSync(answerIn(100), answerIn(130))
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 50 })
  })

  it("asks the server past any cache", async () => {
    const asked: RequestInit[] = []
    await startSync(async (_url, init) => {
      asked.push(init ?? {})
      return Response.json({ now: Date.now() })
    })

    expect(asked.length).toBeGreaterThan(0)
    for (const init of asked) expect(init.cache).toBe("no-store")
  })

  it("tells subscribers about each measurement until they leave", async () => {
    vi.stubGlobal("fetch", ahead)
    const sync = await import("./clock-sync")
    const listener = vi.fn()
    const unsubscribe = sync.subscribeDeviceClock(listener)
    sync.ensureClockSync()
    await vi.advanceTimersByTimeAsync(0)
    expect(listener).toHaveBeenCalledTimes(1)

    unsubscribe()
    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("tries again half a minute after every request failed", async () => {
    const sync = await startSync(lost, lost, lost, lost, lost, ahead)
    expect(sync.getDeviceClock()).toBeNull()
    await vi.advanceTimersByTimeAsync(35_000)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
  })

  it.each([
    ["an error reply in JSON", reply({ error: "Bad gateway" }, 502)],
    ["an error reply that carries a time", reply({ now: 0 }, 500)],
    ["a reply without now", reply({ source: "uncorrected" })],
    ["a reply with a null now", reply({ now: null })],
  ])("keeps the device clock after %s", async (_name, bad) => {
    const sync = await startSync(bad)
    expect(sync.correctedNowMs()).toBe(Date.now())
    expect(sync.getDeviceClock()).toBeNull()
  })

  it("keeps the last good offset when a later reply is bad", async () => {
    const sync = await startSync(ahead, ahead, ahead, ahead, ahead, reply({}))
    // A clock step makes the watchdog measure again.
    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
  })

  it.each([
    ["the first", [lost, ahead]],
    ["a middle", [ahead, ahead, lost, ahead]],
    ["the last", [ahead, ahead, ahead, ahead, reply({}, 502)]],
  ])(
    "measures with the rest when %s request is lost",
    async (_name, replies) => {
      fineClock()
      const sync = await startSync(...replies)
      expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
      expect(sync.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 0 })
    }
  )

  it("does not call the device exact against a server that checked nothing", async () => {
    const sync = await startSync(unchecked)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
    expect(sync.getDeviceClock()).toBeNull()
  })

  it("keeps a checked offset when a later server reply is unchecked", async () => {
    const sync = await startSync(ahead, ahead, ahead, ahead, ahead, async () =>
      Response.json({ now: Date.now() + 9000, source: "uncorrected" })
    )
    expect(sync.getSyncState()).toBe("checked")
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
    expect(sync.getSyncState()).toBe("unchecked")
  })

  it.each([
    ["checked", ahead],
    ["unchecked", unchecked],
  ] as const)(
    "still says %s after a resync where every request is lost",
    async (said, answer) => {
      const sync = await startSync(answer, answer, answer, answer, answer, lost)
      expect(sync.getSyncState()).toBe(said)
      await vi.advanceTimersByTimeAsync(6 * 60_000)
      expect(sync.getSyncState()).toBe(said)
      expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
    }
  )

  it("takes a checked reply over a quicker unchecked one", async () => {
    const sync = await startSync(unchecked, async () => {
      await new Promise((done) => setTimeout(done, 100))
      return Response.json({ now: Date.now() + 7050, source: "ntp:test" })
    })
    expect(sync.getSyncState()).toBe("unchecked")
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync.correctedNowMs()).toBe(Date.now() + 7100)
    expect(sync.getSyncState()).toBe("checked")
  })

  it("says it is syncing, then not synced, then synced", async () => {
    const sync = await startSync(hung, lost, lost, lost, lost, ahead)
    expect(sync.getSyncState()).toBe("syncing")
    const listener = vi.fn()
    sync.subscribeDeviceClock(listener)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sync.getSyncState()).toBe("failed")
    expect(listener).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(35_000)
    expect(sync.getSyncState()).toBe("checked")
  })

  it("counts the first answer at once and lets a quicker one replace it", async () => {
    const after =
      (ms: number, aheadMs: number): Fetch =>
      async () => {
        await new Promise((done) => setTimeout(done, ms))
        return Response.json({ now: Date.now() + aheadMs })
      }
    const sync = await startSync(
      after(200, 5000),
      after(2000, 0),
      after(20, 5000)
    )
    await vi.advanceTimersByTimeAsync(200)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5100)
    await vi.advanceTimersByTimeAsync(2000)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5100)
    await vi.advanceTimersByTimeAsync(60)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5010)
    expect(sync.getDeviceClock()).toEqual({ offsetMs: 5010, errorMs: 10 })
  })

  it("adds the server's own margin to the round trip's", async () => {
    const sync = await startSync(async () => {
      await new Promise((done) => setTimeout(done, 10))
      return Response.json({
        now: Date.now(),
        source: "http:cloudflare",
        rttMs: 80,
      })
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(sync.getDeviceClock()?.errorMs).toBe(45)
  })

  it.each([
    ["null", null],
    ["a text", "80"],
    ["a negative number", -80],
  ])("ignores a server margin that is %s", async (_name, rttMs) => {
    fineClock()
    const sync = await startSync(async () =>
      Response.json({ now: Date.now(), rttMs })
    )
    expect(sync.getDeviceClock()?.errorMs).toBe(0)
  })

  it("drops the device caption when a later server reply is unchecked", async () => {
    const sync = await startSync(ahead, ahead, ahead, ahead, ahead, unchecked)
    expect(sync.getDeviceClock()).not.toBeNull()
    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(sync.getDeviceClock()).toBeNull()
  })

  it("widens the margin with the age of the answer while it cannot sync", async () => {
    // The device's clocks run 50 millionths slow against true time.
    const startTrue = Date.now()
    const startMono = performance.now()
    const trueNow = () =>
      startTrue + (performance.now() - startMono) * (1 + 50e-6)
    let online = true
    fineClock()
    const sync = await startSync(async () => {
      if (!online) throw new TypeError("Failed to fetch")
      return Response.json({ now: trueNow() })
    })
    expect(sync.getDeviceClock()?.errorMs).toBe(0)

    online = false
    for (const hours of [1, 8]) {
      await vi.advanceTimersByTimeAsync(
        hours * 3_600_000 - (performance.now() - startMono)
      )
      const errorMs = Math.abs(trueNow() - sync.correctedNowMs())
      expect(errorMs).toBeGreaterThan(hours * 170)
      expect(sync.getDeviceClock()?.errorMs).toBeGreaterThanOrEqual(errorMs)
    }

    // Back online, the next answer brings the margin back down.
    online = true
    await vi.advanceTimersByTimeAsync(35_000)
    expect(sync.getDeviceClock()?.errorMs).toBe(0)
    expect(Math.abs(trueNow() - sync.correctedNowMs())).toBeLessThan(1)
  })

  it.each([
    ["a hung request", hung],
    ["a reply whose body stalls", stalled],
  ])("gives up on %s, so a later sync can still run", async (_name, slow) => {
    fineClock()
    const sync = await startSync(slow, ahead)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sync.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 0 })
  })
  // Every reading here lies on a whole step of 100ms, so the clocks count as rounded.
  it("keeps the two steps of rounded clocks while the margin ages", async () => {
    let online = true
    const sync = await startSync((url, init) =>
      online ? ahead(url, init) : lost(url, init)
    )
    expect(sync.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 200 })

    online = false
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(sync.getDeviceClock()?.errorMs).toBeGreaterThan(200 + 170)
  })

  it("asks on after a hung request when rounded clocks leave the answer in doubt", async () => {
    let asked = 0
    // 400ms off at most as it reads, 600ms with the two steps.
    await startSync(async (url, init) => {
      if (++asked > 1) return hung(url, init)
      await new Promise((done) => setTimeout(done, 800))
      return ahead(url, init)
    })
    await vi.advanceTimersByTimeAsync(11_000)
    expect(asked).toBe(3)
  })
})

describe("pad", () => {
  it("pads single digits to two", () => {
    expect(pad(0)).toBe("00")
    expect(pad(7)).toBe("07")
    expect(pad(59)).toBe("59")
  })

  it("leaves anything already two or more digits alone", () => {
    expect(pad(100)).toBe("100")
  })
})

describe("the sync in the browser", () => {
  // True time runs on the monotonic clock; the device starts 2s behind it.
  let trueBaseMs = 0
  const trueNow = () => trueBaseMs + performance.now()
  let visibility = "visible"
  let requests = 0
  let onVisibilityChange = () => {}

  function hideAndShow() {
    visibility = "hidden"
    onVisibilityChange()
    visibility = "visible"
    onVisibilityChange()
  }

  // A clock finer than whole steps of 100ms: its first reading comes 40ms early, so the sync does not take it for a rounded one.
  function fineClock() {
    const now = performance.now.bind(performance)
    const spy = vi
      .spyOn(performance, "now")
      .mockImplementationOnce(() => now() - 40)
    onTestFinished(() => spy.mockRestore())
  }

  async function startSync() {
    const sync = await import("./clock-sync")
    sync.ensureClockSync()
    await vi.advanceTimersByTimeAsync(0)
    return sync
  }

  // Each request takes 6s, so one measurement of five takes 30s.
  function answerSlowly() {
    vi.stubGlobal("fetch", async () => {
      requests++
      await new Promise((done) => setTimeout(done, 6000))
      return Response.json({ now: trueNow() })
    })
  }

  // The device's own time service pulls its clock forward 10ms a second,
  // far too gently for the jump check to notice.
  async function slewDeviceForward(ms: number) {
    for (let done = 0; done < ms; done += 50) {
      vi.setSystemTime(Date.now() + 50)
      await vi.advanceTimersByTimeAsync(5000)
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    visibility = "visible"
    requests = 0
    trueBaseMs = Date.now() + 2000 - performance.now()
    vi.stubGlobal("window", globalThis)
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibility
      },
      addEventListener: (_type: string, listener: () => void) => {
        onVisibilityChange = listener
      },
    })
    vi.stubGlobal("fetch", async () => {
      requests++
      return Response.json({ now: trueNow() })
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("starts one sync however many clocks ask for it", async () => {
    const sync = await startSync()
    sync.ensureClockSync()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(requests).toBe(5)
  })

  it("widens the margin of an old answer when the page is shown again", async () => {
    // The device's clocks run 50 millionths slow against true time.
    const startTrue = trueNow()
    const startMono = performance.now()
    const driftedNow = () =>
      startTrue + (performance.now() - startMono) * (1 + 50e-6)
    vi.stubGlobal("fetch", async () => Response.json({ now: driftedNow() }))
    fineClock()
    const sync = await startSync()
    expect(sync.getDeviceClock()?.errorMs).toBe(0)

    visibility = "hidden"
    onVisibilityChange()
    await vi.advanceTimersByTimeAsync(8 * 3_600_000)
    // Shown again on a network that holds every request open.
    vi.stubGlobal(
      "fetch",
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error()))
        )
    )
    visibility = "visible"
    onVisibilityChange()
    const errorMs = Math.abs(driftedNow() - sync.correctedNowMs())
    expect(errorMs).toBeGreaterThan(1400)
    expect(sync.getDeviceClock()?.errorMs).toBeGreaterThanOrEqual(errorMs)
  })

  it("widens the margin of an old answer when the page wakes in view", async () => {
    const mono = performance.now.bind(performance)
    // The device's clocks run 50 millionths slow against true time.
    const startTrue = trueNow()
    const startMono = performance.now()
    const driftedNow = () =>
      startTrue + (performance.now() - startMono) * (1 + 50e-6)
    vi.stubGlobal("fetch", async () => Response.json({ now: driftedNow() }))
    fineClock()
    const sync = await startSync()
    expect(sync.getDeviceClock()?.errorMs).toBe(0)

    // Asleep for a week in view, on a device whose monotonic clock runs on in sleep: no timer ran.
    const weekMs = 7 * 24 * 3_600_000
    const spy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => mono() + weekMs)
    onTestFinished(() => spy.mockRestore())
    vi.setSystemTime(Date.now() + weekMs)
    // Woken on a network that holds every request open.
    vi.stubGlobal(
      "fetch",
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error()))
        )
    )
    await vi.advanceTimersByTimeAsync(5000)
    const errorMs = Math.abs(driftedNow() - sync.correctedNowMs())
    expect(errorMs).toBeGreaterThan(30_000)
    expect(sync.getDeviceClock()?.errorMs).toBeGreaterThanOrEqual(errorMs)
  })

  it("widens the margin of an answer a sleep in the middle of the measurement made old", async () => {
    const mono = performance.now.bind(performance)
    // The device's clocks run 50 millionths slow against true time.
    const startTrue = trueNow()
    const startMono = performance.now()
    const driftedNow = () =>
      startTrue + (performance.now() - startMono) * (1 + 50e-6)
    // The first request answers at once, the second only after the sleep, the rest are lost.
    let release = () => {}
    let asked = 0
    vi.stubGlobal("fetch", async () => {
      asked++
      if (asked === 2) await new Promise<void>((done) => (release = done))
      if (asked > 2) throw new TypeError("Failed to fetch")
      return Response.json({ now: driftedNow() })
    })
    fineClock()
    const sync = await startSync()
    expect(sync.getDeviceClock()?.errorMs).toBe(0)

    // Asleep for a week in view, on a device whose monotonic clock runs on in sleep: no timer ran.
    const weekMs = 7 * 24 * 3_600_000
    const spy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => mono() + weekMs)
    onTestFinished(() => spy.mockRestore())
    vi.setSystemTime(Date.now() + weekMs)
    release()
    await vi.advanceTimersByTimeAsync(5000)
    expect(asked).toBe(5)

    const errorMs = Math.abs(driftedNow() - sync.correctedNowMs())
    expect(errorMs).toBeGreaterThan(30_000)
    expect(sync.getDeviceClock()?.errorMs).toBeGreaterThanOrEqual(errorMs)
  })

  it("does not take answers a sleep cut off from their resync for fresh ones", async () => {
    const mono = performance.now.bind(performance)
    // The device's clocks run 50 millionths slow against true time.
    const startTrue = trueNow()
    const startMono = performance.now()
    const driftedNow = () =>
      startTrue + (performance.now() - startMono) * (1 + 50e-6)
    // The resync's first two requests answer at once; its third is held open until it is dropped.
    let asked = 0
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      asked++
      if (asked === 8) {
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error()))
        )
      }
      return Promise.resolve(Response.json({ now: driftedNow() }))
    })
    fineClock()
    const sync = await startSync()
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 5000)
    expect(asked).toBe(8)

    // Asleep for a week in view, on a device whose monotonic clock runs on in sleep: no timer ran.
    const weekMs = 7 * 24 * 3_600_000
    const spy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => mono() + weekMs)
    onTestFinished(() => spy.mockRestore())
    vi.setSystemTime(Date.now() + weekMs)
    await vi.advanceTimersByTimeAsync(10_000)

    const errorMs = Math.abs(driftedNow() - sync.correctedNowMs())
    expect(errorMs).toBeGreaterThan(30_000)
    expect(sync.getDeviceClock()?.errorMs).toBeGreaterThanOrEqual(errorMs)
  })

  it("keeps the caption's margin while every sync succeeds in view", async () => {
    // The first request of each measurement answers at once, the other four take 1.5s each.
    let asked = 0
    vi.stubGlobal("fetch", async () => {
      if (asked++ % 5 !== 0) await new Promise((done) => setTimeout(done, 1500))
      return Response.json({ now: trueNow() })
    })
    const sync = await import("./clock-sync")
    fineClock()
    const margins: (number | undefined)[] = []
    sync.subscribeDeviceClock(() =>
      margins.push(sync.getDeviceClock()?.errorMs)
    )
    sync.ensureClockSync()
    await vi.advanceTimersByTimeAsync(0)
    expect(sync.getDeviceClock()).toEqual({ offsetMs: 2000, errorMs: 0 })

    // Two regular resyncs, all answered: no failure, no hiding, no sleep.
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(asked).toBe(15)
    expect(margins).toEqual(margins.map(() => 0))
  })

  it("measures once after the device clock is stepped", async () => {
    const sync = await startSync()
    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(requests).toBe(10)
    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  // Answers take 36ms, stamped halfway, so the page sees that its clocks are fine.
  function answerInTime() {
    vi.stubGlobal("fetch", async () => {
      requests++
      await new Promise((done) => setTimeout(done, 18))
      const now = trueNow()
      await new Promise((done) => setTimeout(done, 18))
      return Response.json({ now })
    })
  }

  async function startFineSync() {
    answerInTime()
    const sync = await startSync()
    await vi.advanceTimersByTimeAsync(1000)
    return sync
  }

  it.each([160, 200, 800, -200, -800])(
    "is right again soon after the device clock is stepped by %ims",
    async (stepMs) => {
      const sync = await startFineSync()
      vi.setSystemTime(Date.now() + stepMs)
      await vi.advanceTimersByTimeAsync(5000)

      expect(requests).toBe(10)
      expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
      expect(sync.getDeviceClock()?.offsetMs).toBeCloseTo(2000 - stepMs, 0)
    }
  )

  // Known limit: seen only by the ordinary measurement, up to five minutes later.
  it.each([140, -140])(
    "leaves a step of %ims to the next measurement",
    async (stepMs) => {
      const sync = await startFineSync()
      vi.setSystemTime(Date.now() + stepMs)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(requests).toBe(5)

      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
    }
  )

  it.each([200, 800, -200, -800])(
    "does not call the device exact between a step of %ims and the answer",
    async (stepMs) => {
      // Off by the step before it and right after it, the case closest to "exact".
      trueBaseMs += stepMs - 2000
      const sync = await startFineSync()
      vi.stubGlobal("fetch", () => new Promise(() => {}))
      vi.setSystemTime(Date.now() + stepMs)
      await vi.advanceTimersByTimeAsync(5000)

      expect(sync.getSyncState()).toBe("syncing")
      expect(sync.getDeviceClock()).toBeNull()
    }
  )

  it("measures a second large step at once, though the first was measured just before", async () => {
    const sync = await startFineSync()
    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(requests).toBe(10)

    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(requests).toBe(15)
    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  it("does not ask for every step of a clock that is set again and again", async () => {
    const sync = await startFineSync()
    for (let i = 0; i < 10; i++) {
      vi.setSystemTime(Date.now() + 200)
      await vi.advanceTimersByTimeAsync(6000)
    }
    // At most one measurement of five requests every 30 seconds.
    expect(requests).toBeLessThanOrEqual(5 + 3 * 5)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
    expect(sync.getSyncState()).toBe("checked")
  })

  it("measures once when a step and an old result fall on the same look", async () => {
    await startFineSync()
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1500)
    expect(requests).toBe(5)
    vi.setSystemTime(Date.now() + 200)
    await vi.advanceTimersByTimeAsync(20_000)

    expect(requests).toBe(10)
  })

  describe.each([
    ["1ms, down", 1, () => 0],
    ["100ms, down", 100, () => 0],
    ["100ms, up or down", 100, Math.random],
  ])("in a browser that rounds both clocks to %s", (_name, stepMs, up) => {
    it("asks no more often in an hour of drift", async () => {
      const wall = Date.now.bind(Date)
      const mono = performance.now.bind(performance)
      const round = (ms: number) =>
        (Math.floor(ms / stepMs) + (up() < 0.5 ? 0 : 1)) * stepMs
      vi.spyOn(Date, "now").mockImplementation(() => round(wall()))
      vi.spyOn(performance, "now").mockImplementation(() => round(mono()))
      try {
        await startFineSync()
        // Hidden, so that only a jump could ask. The clock gains 500 millionths.
        visibility = "hidden"
        for (let i = 0; i < 720; i++) {
          vi.setSystemTime(wall() + (i % 2 ? 2 : 3))
          await vi.advanceTimersByTimeAsync(5007)
        }
        expect(requests).toBe(5)
      } finally {
        vi.restoreAllMocks()
      }
    })
  })

  // A fixed row in place of Math.random, so the rounding up or down is the same on every run.
  const fixedRow = () => {
    const row = [
      0.31, 0.86, 0.12, 0.67, 0.45, 0.93, 0.08, 0.54, 0.72, 0.19, 0.6,
    ]
    let i = 0
    return () => row[i++ % row.length]
  }

  describe.each([
    ["down", () => () => 0],
    ["up or down", fixedRow],
  ])("on clocks rounded %s to 100ms", (_name, makeUp) => {
    it.each([0, 13, 29, 46, 58, 71, 84, 92])(
      "keeps an exact device inside its margin when the wall clock starts %ims into a step",
      async (startMs) => {
        vi.setSystemTime(Date.UTC(2026, 11, 18, 12) + startMs)
        const wall = Date.now.bind(Date)
        const mono = performance.now.bind(performance)
        const up = makeUp()
        // The monotonic clock steps at its own moments, not with the wall clock.
        const round = (ms: number) =>
          (Math.floor(ms / 100) + (up() < 0.5 ? 0 : 1)) * 100
        vi.spyOn(Date, "now").mockImplementation(() => round(wall()))
        vi.spyOn(performance, "now").mockImplementation(() =>
          round(mono() + 63)
        )
        vi.stubGlobal("fetch", async () => {
          await new Promise((done) => setTimeout(done, 4))
          // The device is exact, so the server's time is its unrounded wall clock.
          const now = wall()
          await new Promise((done) => setTimeout(done, 4))
          return Response.json({ now })
        })
        try {
          const shown: (DeviceClock | null)[] = []
          const sync = await import("./clock-sync")
          sync.subscribeDeviceClock(() => shown.push(sync.getDeviceClock()))
          sync.ensureClockSync()
          await vi.advanceTimersByTimeAsync(1000)

          expect(sync.getDeviceClock()).not.toBeNull()
          for (const clock of [...shown, sync.getDeviceClock()]) {
            if (!clock) continue
            expect(Math.abs(clock.offsetMs)).toBeLessThanOrEqual(clock.errorMs)
          }
        } finally {
          vi.restoreAllMocks()
        }
      }
    )
  })

  it("takes up a device clock turned back at once, before the server answers", async () => {
    const sync = await startSync()
    vi.stubGlobal("fetch", () => new Promise(() => {}))
    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(5000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
    expect(sync.getDeviceClock()?.offsetMs).toBeCloseTo(3_602_000, 0)
  })

  it("tells the clock at once when the device clock is turned back", async () => {
    const sync = await startSync()
    vi.stubGlobal("fetch", () => new Promise(() => {}))
    const told = vi.fn()
    sync.subscribeDeviceClock(told)
    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(5000)

    expect(told).toHaveBeenCalled()
  })

  it("takes up a device clock turned back at the next read of the time, not the next look", async () => {
    const sync = await startSync()
    vi.stubGlobal("fetch", () => new Promise(() => {}))
    const told = vi.fn()
    sync.subscribeDeviceClock(told)
    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(1000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
    expect(sync.getDeviceClock()?.offsetMs).toBeCloseTo(3_602_000, 0)
    await Promise.resolve()
    expect(told).toHaveBeenCalled()
  })

  it("stops calling the device exact at the next read after its clock is set forward", async () => {
    const sync = await startSync()
    vi.stubGlobal("fetch", () => new Promise(() => {}))
    vi.setSystemTime(Date.now() + 3_600_000)
    await vi.advanceTimersByTimeAsync(1000)
    sync.correctedNowMs()

    expect(sync.getSyncState()).toBe("syncing")
    expect(sync.getDeviceClock()).toBeNull()
  })

  it("trusts the wall clock after sleep until the server answers", async () => {
    // Asleep for an hour: the wall clock went on, the monotonic one stood still.
    const sync = await startSync()
    vi.stubGlobal("fetch", () => new Promise(() => {}))
    vi.setSystemTime(Date.now() + 3_600_000)
    trueBaseMs += 3_600_000
    await vi.advanceTimersByTimeAsync(5000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
    expect(sync.getSyncState()).toBe("syncing")
    expect(sync.getDeviceClock()).toBeNull()
  })

  it("corrects a device clock turned forward with the first answer", async () => {
    const sync = await startSync()
    let answered = 0
    vi.stubGlobal("fetch", async () => {
      if (answered++ > 0) return new Promise(() => {})
      return Response.json({ now: trueNow() })
    })
    vi.setSystemTime(Date.now() + 3_600_000)
    await vi.advanceTimersByTimeAsync(5000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  describe.each([
    ["back", -3_600_000],
    ["forward", 3_600_000],
  ])("when the clock is turned %s and requests fail", (_side, stepMs) => {
    it.each([
      ["are lost", 2000],
      ["run into the time limit", Infinity],
    ])("drops the answer from before when the rest %s", async (_name, ms) => {
      const sync = await startSync()
      let asked = 0
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        if (asked++ === 0) return Response.json({ now: trueNow() })
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason)
          )
          if (ms < Infinity)
            setTimeout(() => reject(new TypeError("Failed to fetch")), ms)
        })
      })
      // The watchdog asks every five seconds: step until the resync is under way.
      while (asked < 2) await vi.advanceTimersByTimeAsync(100)
      vi.setSystemTime(Date.now() + stepMs)
      await vi.advanceTimersByTimeAsync(60_000)

      if (stepMs < 0) {
        expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
        expect(sync.getDeviceClock()?.offsetMs).toBeCloseTo(3_602_000, 0)
      } else {
        // How far forward it went is unknown until an answer comes, and it says so.
        expect(sync.getSyncState()).toBe("failed")
        expect(sync.getDeviceClock()).toBeNull()
      }
    })
  })

  it("follows a clock set forward by mistake and back again before an answer", async () => {
    const sync = await startSync()
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch")
    })
    vi.setSystemTime(Date.now() + 3_600_000)
    await vi.advanceTimersByTimeAsync(5000)
    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(5000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  it("takes up a clock turned back while a small turn back waits for its answer", async () => {
    // The device runs 200ms ahead, so turning it back 200ms makes it look exact.
    trueBaseMs -= 2200
    const sync = await startFineSync()
    vi.stubGlobal("fetch", () => new Promise(() => {}))
    vi.setSystemTime(Date.now() - 200)
    await vi.advanceTimersByTimeAsync(5000)
    expect(sync.getSyncState()).toBe("syncing")

    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(5000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  it("lets an unchecked server correct a device clock turned forward", async () => {
    const sync = await startSync()
    vi.stubGlobal("fetch", async () =>
      Response.json({ now: trueNow(), source: "uncorrected" })
    )
    vi.setSystemTime(Date.now() + 3_600_000)
    await vi.advanceTimersByTimeAsync(5000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
    expect(sync.getSyncState()).toBe("unchecked")
  })

  it("drops an answer whose request started before the clock was turned back", async () => {
    const sync = await startSync()
    vi.stubGlobal("fetch", async () => {
      await new Promise((done) => setTimeout(done, 100))
      return Response.json({ now: trueNow() - 50 })
    })
    // A resync is on its way when the clock is turned back between two looks.
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 5000)
    await vi.advanceTimersByTimeAsync(50)
    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(60)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  it("measures again when the device clock is stepped during a measurement", async () => {
    // Each request takes 6s and the server stamps it halfway.
    vi.stubGlobal("fetch", async () => {
      await new Promise((done) => setTimeout(done, 3000))
      const now = trueNow()
      await new Promise((done) => setTimeout(done, 3000))
      return Response.json({ now })
    })
    const sync = await startSync()
    await vi.advanceTimersByTimeAsync(7000)

    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(100_000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  it("measures again as soon as the measurement that saw the step ends", async () => {
    // Each request takes 6s and the server stamps it halfway.
    vi.stubGlobal("fetch", async () => {
      await new Promise((done) => setTimeout(done, 3000))
      const now = trueNow()
      await new Promise((done) => setTimeout(done, 3000))
      return Response.json({ now })
    })
    const sync = await startSync()
    await vi.advanceTimersByTimeAsync(7000)

    // The request in flight ends at 12s, and the first new answer comes at 18s.
    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(12_000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  it("measures at once when a page whose sync failed is shown", async () => {
    let fail = true
    vi.stubGlobal("fetch", async () => {
      requests++
      if (fail) throw new TypeError("Failed to fetch")
      return Response.json({ now: trueNow() })
    })
    const sync = await startSync()
    fail = false
    await vi.advanceTimersByTimeAsync(10_000)

    hideAndShow()
    await vi.advanceTimersByTimeAsync(0)

    expect(requests).toBe(10)
    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  it("does not measure when the page is being hidden", async () => {
    await startSync()
    visibility = "hidden"
    await vi.advanceTimersByTimeAsync(6 * 60_000)

    onVisibilityChange()
    await vi.advanceTimersByTimeAsync(0)

    expect(requests).toBe(5)
  })

  it("measures a slow first load once", async () => {
    answerSlowly()
    await startSync()

    await vi.advanceTimersByTimeAsync(60_000)

    expect(requests).toBe(5)
  })

  it("measures again once the result is old, so it follows the device's own correction", async () => {
    const sync = await startSync()
    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)

    await slewDeviceForward(2000)
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    expect(Math.abs(sync.correctedNowMs() - trueNow())).toBeLessThan(1)
  })

  it("measures an old result once, even when each request is slow", async () => {
    answerSlowly()
    await startSync()

    // The first measurement ends at 30s and the next one runs from 335s to 365s.
    await vi.advanceTimersByTimeAsync(400_000)

    expect(requests).toBe(10)
  })

  it("does not ask the server while the page is hidden", async () => {
    await startSync()
    visibility = "hidden"

    await vi.advanceTimersByTimeAsync(30 * 60_000)

    expect(requests).toBe(5)
  })

  it("does not ask the server while a page whose sync failed is hidden", async () => {
    vi.stubGlobal("fetch", async () => {
      requests++
      throw new TypeError("Failed to fetch")
    })
    await startSync()
    visibility = "hidden"

    await vi.advanceTimersByTimeAsync(30 * 60_000)

    expect(requests).toBe(5)
  })

  it("measures an old result once when the page is hidden and shown during it", async () => {
    answerSlowly()
    await startSync()
    await vi.advanceTimersByTimeAsync(336_000)

    hideAndShow()
    await vi.advanceTimersByTimeAsync(64_000)

    expect(requests).toBe(10)
  })

  it("measures an old result once when the page is shown twice in one tick", async () => {
    await startSync()
    visibility = "hidden"
    await vi.advanceTimersByTimeAsync(6 * 60_000)

    hideAndShow()
    hideAndShow()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(requests).toBe(10)
  })
})

describe("getWallClock", () => {
  const instant = new Date("2026-08-17T21:34:56.000Z")

  it("reads a UTC instant as UTC", () => {
    const w = getWallClock(instant, "UTC")
    expect(w).toMatchObject({
      year: 2026,
      month: 8,
      day: 17,
      hour: 21,
      minute: 34,
      second: 56,
    })
    expect(w.weekday).toBe("Monday")
  })

  it("shifts the same instant into another zone", () => {
    // Zurich is UTC+2 in August (CEST).
    expect(getWallClock(instant, "Europe/Zurich").hour).toBe(23)
    // Tokyo is UTC+9 year-round, so this instant is already the next day.
    const tokyo = getWallClock(instant, "Asia/Tokyo")
    expect(tokyo.day).toBe(18)
    expect(tokyo.hour).toBe(6)
  })

  it("uses a 24-hour clock rather than wrapping midnight to 24", () => {
    expect(getWallClock(new Date("2026-08-17T00:15:00.000Z"), "UTC").hour).toBe(
      0
    )
  })
})

describe("formatLongDate", () => {
  const instant = new Date("2026-09-02T12:00:00.000Z")

  it("puts the day before the month and drops the American comma", () => {
    // en-US would render this "Wednesday, September 2, 2026". The parts are
    // reassembled precisely so the caption does not move with the locale.
    expect(formatLongDate(instant, "UTC")).toBe("Wednesday, 2 September 2026")
  })

  it("names the day the visitor is actually having", () => {
    // Noon UTC is already the 3rd in Auckland, a Thursday.
    expect(formatLongDate(instant, "Pacific/Auckland")).toBe(
      "Thursday, 3 September 2026"
    )
  })

  it("pads nothing: the 2nd is 2, not 02", () => {
    expect(formatLongDate(instant, "UTC")).toContain(" 2 ")
  })
})

describe("getTimeZoneName", () => {
  it("names the zone in full", () => {
    expect(getTimeZoneName(new Date("2026-09-02T12:00:00Z"), "UTC")).toBe(
      "Coordinated Universal Time"
    )
  })

  it("follows a zone in and out of summer time", () => {
    const zurich = "Europe/Zurich"
    expect(getTimeZoneName(new Date("2026-09-02T12:00:00Z"), zurich)).toBe(
      "Central European Summer Time"
    )
    expect(getTimeZoneName(new Date("2026-01-02T12:00:00Z"), zurich)).toBe(
      "Central European Standard Time"
    )
  })
})

describe("formatUtcOffset", () => {
  it("labels Greenwich itself", () => {
    expect(formatUtcOffset(0)).toBe("UTC+00:00")
  })

  it("signs east as plus and west as minus", () => {
    // The caller negates Date#getTimezoneOffset, which counts the other way,
    // so New York (+300 from that method) arrives here as -300.
    expect(formatUtcOffset(120)).toBe("UTC+02:00")
    expect(formatUtcOffset(-300)).toBe("UTC-05:00")
  })

  it("keeps the zones that are not a whole hour off", () => {
    expect(formatUtcOffset(330)).toBe("UTC+05:30") // India
    expect(formatUtcOffset(345)).toBe("UTC+05:45") // Nepal
    expect(formatUtcOffset(-570)).toBe("UTC-09:30") // Marquesas
  })

  it("pads to two digits on both sides", () => {
    expect(formatUtcOffset(60)).toBe("UTC+01:00")
    expect(formatUtcOffset(-60)).toBe("UTC-01:00")
  })

  it("handles the far ends of the range", () => {
    expect(formatUtcOffset(840)).toBe("UTC+14:00") // Kiritimati
    expect(formatUtcOffset(-720)).toBe("UTC-12:00")
  })
})

describe("getIsoWeek", () => {
  const wall = (year: number, month: number, day: number) => ({
    year,
    month,
    day,
    hour: 12,
    minute: 0,
    second: 0,
    weekday: "",
  })

  /*
   * Weeks start on Monday and week 1 is the week holding the first Thursday of
   * the year, so the turn of the year is the only place this can go wrong.
   * These are the standard boundary cases.
   */
  it("puts the first Thursday's week at 1", () => {
    expect(getIsoWeek(wall(2026, 1, 1))).toBe(1) // Thursday
    expect(getIsoWeek(wall(2021, 1, 4))).toBe(1) // Monday
  })

  it("keeps early-January days in the previous year's last week", () => {
    expect(getIsoWeek(wall(2021, 1, 1))).toBe(53) // Fri, belongs to 2020-W53
    expect(getIsoWeek(wall(2021, 1, 3))).toBe(53) // Sun, still 2020-W53
  })

  it("pulls late-December days into the next year's week 1", () => {
    expect(getIsoWeek(wall(2019, 12, 30))).toBe(1) // Mon, 2020-W01
    expect(getIsoWeek(wall(2024, 12, 30))).toBe(1) // Mon, 2025-W01
  })

  it("recognises a 53-week year", () => {
    expect(getIsoWeek(wall(2020, 12, 31))).toBe(53)
  })

  it("stays within 1..53 for every day of several years", () => {
    for (const year of [2019, 2020, 2021, 2024, 2026]) {
      for (let m = 1; m <= 12; m++) {
        for (let d = 1; d <= 28; d++) {
          const week = getIsoWeek(wall(year, m, d))
          expect(week).toBeGreaterThanOrEqual(1)
          expect(week).toBeLessThanOrEqual(53)
        }
      }
    }
  })
})

describe("formatDeviceOffset: the caption under the face", () => {
  it("says behind when the server is ahead of the device", () => {
    expect(formatDeviceOffset(340, 20)).toBe("Device 0.34 s behind ±0.02 s")
  })

  it("says ahead when the device runs fast", () => {
    expect(formatDeviceOffset(-1234, 8)).toBe("Device 1.23 s ahead ±0.01 s")
  })

  it("calls the device exact inside the measurement's own margin", () => {
    expect(formatDeviceOffset(15, 20)).toBe("Device exact ±0.02 s")
    expect(formatDeviceOffset(-20, 20)).toBe("Device exact ±0.02 s")
  })

  it("calls an offset inside the printed margin exact, never 0.00 s", () => {
    expect(formatDeviceOffset(4, 1)).toBe("Device exact ±0.01 s")
    expect(formatDeviceOffset(-6, 3)).toBe("Device exact ±0.01 s")
    expect(formatDeviceOffset(12, 8)).toBe("Device 0.01 s behind ±0.01 s")
  })

  it("rounds the margin up, never down to zero", () => {
    expect(formatDeviceOffset(3130, 0.4)).toBe("Device 3.13 s behind ±0.01 s")
    expect(formatDeviceOffset(3130, 11)).toBe("Device 3.13 s behind ±0.02 s")
    expect(formatDeviceOffset(5, 0)).toBe("Device exact ±0.01 s")
  })

  it("prints a large margin no smaller than the one it judges by", () => {
    expect(formatDeviceOffset(10_040, 10_040)).toBe("Device exact ±10.1 s")
    expect(formatDeviceOffset(-10_200, 10_040)).toBe(
      "Device 10.2 s ahead ±10.1 s"
    )
    expect(formatDeviceOffset(60_000, 59_960)).toBe("Device exact ±60 s")
    expect(formatDeviceOffset(60_400, 60_400)).toBe("Device exact ±61 s")
    expect(formatDeviceOffset(62_000, 60_400)).toBe(
      "Device 1 min 2 s behind ±61 s"
    )
  })

  it("drops decimals as the error grows", () => {
    expect(formatDeviceOffset(12_345, 30)).toBe("Device 12.3 s behind ±0.03 s")
    expect(formatDeviceOffset(-125_400, 30)).toBe(
      "Device 2 min 5 s ahead ±0.03 s"
    )
  })

  it.each([
    [59_900, "59.9 s"],
    [119_600, "2 min"],
    [3_600_000, "1 h"],
    [5_430_000, "1 h 30 min"],
    [86_400_000, "1 d"],
    [90_061_000, "1 d 1 h"],
    [400 * 86_400_000, "400 d"],
  ])("says an offset of %i ms as %s", (offsetMs, said) => {
    expect(formatDeviceOffset(offsetMs, 5)).toBe(
      `Device ${said} behind ±0.01 s`
    )
    expect(formatDeviceOffset(-offsetMs, 5)).toBe(
      `Device ${said} ahead ±0.01 s`
    )
  })

  it("rounds before it picks how many decimals to show", () => {
    expect(formatDeviceOffset(9_996, 30)).toBe("Device 10.0 s behind ±0.03 s")
    expect(formatDeviceOffset(-59_960, 30)).toBe("Device 1 min ahead ±0.03 s")
    expect(formatDeviceOffset(0, 59_990)).toBe("Device exact ±60 s")
  })
})

describe("getServerTime after a failed lookup", () => {
  // The HTTP source answers with a clock 1.5 s ahead of the host.
  const answer = async () => new Response(`ts=${(Date.now() + 1500) / 1000}\n`)

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] })
    // The host has been up an hour, so its monotonic clock is not at zero.
    vi.advanceTimersByTime(60 * 60_000)
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    vi.resetModules()
    // Every NTP query fails at once, as it does where UDP is blocked.
    vi.doMock("node:dgram", () => ({
      default: {
        createSocket: () => ({
          once: () => {},
          close: () => {},
          send: (...args: unknown[]) =>
            (args[3] as (err: Error) => void)(new Error("blocked")),
        }),
      },
    }))
  })

  afterEach(() => {
    vi.doUnmock("node:dgram")
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  // Time passing moves the monotonic clock too; moving only Date is a clock step.
  const later = (ms: number) => vi.advanceTimersByTime(ms)

  it("tries again soon instead of serving the host clock for minutes", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(answer)
    vi.stubGlobal("fetch", fetch)
    const { getServerTime } = await import("./server-time")

    expect((await getServerTime()).source).toBe("uncorrected")
    later(30_000)
    const time = await getServerTime()
    expect(time.source).toBe("http:cloudflare")
    expect(time.offsetMs).toBe(1500)
  })

  it("does not ask the sources on every request while they are down", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("offline"))
    vi.stubGlobal("fetch", fetch)
    const { getServerTime } = await import("./server-time")

    await getServerTime()
    await getServerTime()
    later(29_000)
    const time = await getServerTime()
    expect(time.source).toBe("uncorrected")
    expect(time.now).toBe(Date.now())
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("takes the midpoint of the HTTP round trip", async () => {
    // 100ms round trip, and the stamp is 1.5 s ahead of the host at its midpoint.
    vi.stubGlobal("fetch", async () => {
      const sent = Date.now()
      later(100)
      return new Response(`ts=${(sent + 50 + 1500) / 1000}\n`)
    })
    const { getServerTime } = await import("./server-time")

    const time = await getServerTime()
    expect(time.offsetMs).toBe(1500)
    expect(time.rttMs).toBe(100)
    expect(time.now).toBe(Date.now() + 1500)
  })

  it("takes the HTTP answer that did not pay for opening the connection", async () => {
    // Opening takes 200ms, all of it before the stamp; an open connection takes 40ms.
    let opened = false
    vi.stubGlobal("fetch", async () => {
      if (!opened) later(200)
      opened = true
      later(20)
      const stamp = Date.now() + 1500
      later(20)
      return new Response(`ts=${stamp / 1000}\n`)
    })
    const { getServerTime } = await import("./server-time")

    const time = await getServerTime()
    expect(time.offsetMs).toBe(1500)
    expect(time.rttMs).toBe(40)
  })

  it("keeps the first HTTP answer when the second is slower", async () => {
    let asked = 0
    vi.stubGlobal("fetch", async () => {
      const slow = asked++ > 0
      later(slow ? 100 : 20)
      const stamp = Date.now() + (slow ? 1800 : 1500)
      later(slow ? 100 : 20)
      return new Response(`ts=${stamp / 1000}\n`)
    })
    const { getServerTime } = await import("./server-time")

    const time = await getServerTime()
    expect(time.offsetMs).toBe(1500)
    expect(time.rttMs).toBe(40)
  })

  it("keeps the first HTTP answer when the second request fails", async () => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(answer)
      .mockRejectedValue(new Error("offline"))
    vi.stubGlobal("fetch", fetch)
    const { getServerTime } = await import("./server-time")

    const time = await getServerTime()
    expect(time.source).toBe("http:cloudflare")
    expect(time.offsetMs).toBe(1500)
  })

  it("asks the sources once for requests that arrive together", async () => {
    const fetch = vi.fn().mockImplementation(answer)
    vi.stubGlobal("fetch", fetch)
    const { getServerTime } = await import("./server-time")

    await Promise.all([getServerTime(), getServerTime()])
    // One lookup is two requests, the second on the open connection.
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it("keeps the last measurement when a later lookup fails, with a margin grown by its age", async () => {
    const fetch = vi.fn().mockImplementation(answer)
    vi.stubGlobal("fetch", fetch)
    const { getServerTime } = await import("./server-time")

    expect((await getServerTime()).offsetMs).toBe(1500)
    later(5 * 60_000)
    fetch.mockRejectedValue(new Error("offline"))
    const time = await getServerTime()
    expect(time.source).toBe("http:cloudflare")
    expect(time.now).toBe(Date.now() + 1500)
    // Half the round trip is the margin; a host clock drifting 50 millionths moves 15ms in five minutes.
    expect(time.rttMs / 2).toBeGreaterThanOrEqual(15)

    // Still down half a minute on: asked again, kept again, the margin grown again.
    later(30_000)
    const again = await getServerTime()
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(again.now).toBe(Date.now() + 1500)
    expect(again.rttMs / 2).toBeGreaterThanOrEqual(16.5)
  })

  it("asks again half a minute after a failed lookup, not five minutes", async () => {
    const fetch = vi.fn().mockImplementation(answer)
    vi.stubGlobal("fetch", fetch)
    const { getServerTime } = await import("./server-time")

    await getServerTime()
    later(5 * 60_000)
    fetch.mockRejectedValueOnce(new Error("offline"))
    await getServerTime()
    expect(fetch).toHaveBeenCalledTimes(3)
    later(29_000)
    await getServerTime()
    expect(fetch).toHaveBeenCalledTimes(3)
    later(1_000)
    const time = await getServerTime()
    expect(fetch).toHaveBeenCalledTimes(5)
    expect(time.rttMs).toBe(0)
  })

  it("drops the last measurement when the host clock was stepped since", async () => {
    const fetch = vi.fn().mockImplementation(answer)
    vi.stubGlobal("fetch", fetch)
    const { getServerTime } = await import("./server-time")

    await getServerTime()
    later(60_000)
    vi.setSystemTime(Date.now() + 1500)
    fetch.mockRejectedValue(new Error("offline"))
    const time = await getServerTime()
    expect(time.source).toBe("uncorrected")
    expect(time.now).toBe(Date.now())
  })

  it("still trusts a real measurement for five minutes", async () => {
    const fetch = vi.fn().mockImplementation(answer)
    vi.stubGlobal("fetch", fetch)
    const { getServerTime } = await import("./server-time")

    await getServerTime()
    later(4 * 60_000)
    await getServerTime()
    expect(fetch).toHaveBeenCalledTimes(2)
    later(60_000)
    await getServerTime()
    expect(fetch).toHaveBeenCalledTimes(4)
  })
})

describe("getServerTime from an NTP reply", () => {
  const start = Date.UTC(2026, 0, 1)
  let reply: Buffer | null = null

  const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

  // Unix ms written as a 64-bit NTP timestamp.
  function stamp(packet: Buffer, at: number, ms: number) {
    packet.writeUInt32BE(Math.floor(ms / 1000) + 2_208_988_800, at)
    packet.writeUInt32BE(((ms % 1000) / 1000) * 2 ** 32, at + 4)
  }

  // The server stamps the request in at +1.5 s and out at +2.25 s by its own clock.
  function ntpReply({
    leap = 0,
    mode = 4,
    stratum = 1,
    transmit = start + 2250,
    length = 48,
  } = {}) {
    const packet = Buffer.alloc(48)
    packet[0] = (leap << 6) | (4 << 3) | mode
    packet[1] = stratum
    stamp(packet, 32, start + 1500)
    if (transmit) stamp(packet, 40, transmit)
    return packet.subarray(0, length)
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.setSystemTime(start)
    vi.resetModules()
    reply = ntpReply()
    vi.stubGlobal("fetch", async () => new Response(`ts=${start / 1000}\n`))
    // Only the first server answers: the lookup takes 10ms, the reply 1 s.
    vi.doMock("node:dgram", () => ({
      default: {
        createSocket: () => {
          let onMessage: (msg: Buffer) => void = () => {}
          return {
            once: (event: string, listener: (msg: Buffer) => void) => {
              if (event === "message") onMessage = listener
            },
            close: () => {},
            send: (...args: unknown[]) => {
              const sent = args[3] as (err: Error | null) => void
              if (args[2] !== "time.cloudflare.com") {
                sent(new Error("blocked"))
                return
              }
              later(10)
              sent(null)
              const answer = reply
              if (!answer) return
              queueMicrotask(() => {
                later(1000)
                onMessage(answer)
              })
            },
          }
        },
      },
    }))
  })

  afterEach(() => {
    vi.doUnmock("node:dgram")
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("corrects the host clock by the four-stamp offset", async () => {
    const { getServerTime } = await import("./server-time")

    // ((1500 - 10) + (2250 - 1010)) / 2, and 1000 - 750 on the wire.
    expect(await getServerTime()).toEqual({
      now: Date.now() + 1365,
      offsetMs: 1365,
      rttMs: 250,
      source: "ntp:time.cloudflare.com",
    })
  })

  it.each([
    ["an alarm leap indicator", { leap: 3 }],
    ["a reply that is not from a server", { mode: 3 }],
    ["a Kiss-o'-Death", { stratum: 0 }],
    ["an unsynchronised stratum", { stratum: 16 }],
    ["an empty transmit stamp", { transmit: 0 }],
    ["a short packet", { length: 44 }],
  ])("falls back to HTTP on %s", async (_name, fields) => {
    reply = ntpReply(fields)
    const { getServerTime } = await import("./server-time")

    expect((await getServerTime()).source).toBe("http:cloudflare")
  })

  it("widens the margin by the error the server reports for its own clock", async () => {
    // Root delay 125ms and root dispersion 375ms, in 16.16 seconds: the server may be 437.5ms off.
    reply = ntpReply()
    reply.writeUInt32BE(0.125 * 2 ** 16, 4)
    reply.writeUInt32BE(0.375 * 2 ** 16, 8)
    const { getServerTime } = await import("./server-time")

    const time = await getServerTime()
    expect(time.source).toBe("ntp:time.cloudflare.com")
    expect(time.rttMs / 2).toBeGreaterThanOrEqual(125 + 437.5)
  })

  it("falls back to HTTP when the server may be a second off itself", async () => {
    reply = ntpReply()
    reply.writeUInt32BE(1 * 2 ** 16, 8)
    const { getServerTime } = await import("./server-time")

    expect((await getServerTime()).source).toBe("http:cloudflare")
  })

  it("stops waiting for NTP after 800ms", async () => {
    reply = null
    const { getServerTime } = await import("./server-time")

    let source = ""
    void getServerTime().then((time) => (source = time.source))
    await vi.advanceTimersByTimeAsync(800)
    expect(source).toBe("http:cloudflare")
  })
})

describe("getServerTime when the NTP servers disagree", () => {
  // Per server: how far its clock is ahead of the host, and its round trip; no entry means no reply.
  let servers: Record<
    string,
    { aheadMs: number; rttMs: number; rootMs?: number }
  > = {}
  let httpAheadMs: number | null = 1500

  /** An NTP reply stamped in and out at `ms`, from a server that may be `rootMs` off itself. */
  const ntpReply = (ms: number, rootMs = 0) => {
    const msg = Buffer.alloc(48)
    msg[0] = 0x24
    msg[1] = 1
    msg.writeUInt32BE((rootMs / 1000) * 2 ** 16, 8)
    for (const at of [32, 40]) {
      msg.writeUInt32BE(Math.floor(ms / 1000) + 2_208_988_800, at)
      msg.writeUInt32BE(((ms % 1000) / 1000) * 2 ** 32, at + 4)
    }
    return msg
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
    })
    vi.advanceTimersByTime(60 * 60_000)
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    vi.resetModules()
    httpAheadMs = 1500
    vi.stubGlobal("fetch", async () => {
      if (httpAheadMs === null) throw new TypeError("offline")
      return new Response(`ts=${(Date.now() + httpAheadMs) / 1000}\n`)
    })
    vi.doMock("node:dgram", () => ({
      default: {
        createSocket: () => {
          let onMessage: (msg: Buffer) => void = () => {}
          return {
            once: (event: string, listener: (msg: Buffer) => void) => {
              if (event === "message") onMessage = listener
            },
            close: () => {},
            send: (...args: unknown[]) => {
              ;(args[3] as (err: Error | null) => void)(null)
              const server = servers[args[2] as string]
              if (!server) return
              // Stamped halfway through the round trip.
              setTimeout(() => {
                const reply = ntpReply(
                  Date.now() + server.aheadMs,
                  server.rootMs
                )
                setTimeout(() => onMessage(reply), server.rttMs / 2)
              }, server.rttMs / 2)
            },
          }
        },
      },
    }))
  })

  afterEach(() => {
    vi.doUnmock("node:dgram")
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  async function lookUp() {
    const { getServerTime } = await import("./server-time")
    const time = getServerTime()
    await vi.advanceTimersByTimeAsync(1000)
    return time
  }

  it("does not believe the first server alone when the other two agree", async () => {
    servers = {
      "time.cloudflare.com": { aheadMs: 90_000, rttMs: 10 },
      "time.google.com": { aheadMs: 1500, rttMs: 40 },
      "pool.ntp.org": { aheadMs: 1500, rttMs: 60 },
    }
    const time = await lookUp()
    expect(time.offsetMs).toBe(1500)
    expect(time.source).toBe("ntp:time.google.com")
  })

  it("asks HTTP when two servers disagree, and keeps the one it agrees with", async () => {
    servers = {
      "time.cloudflare.com": { aheadMs: 90_000, rttMs: 10 },
      "time.google.com": { aheadMs: 1500, rttMs: 40 },
    }
    const time = await lookUp()
    expect(time.offsetMs).toBe(1500)
    expect(time.source).toBe("ntp:time.google.com")
  })

  it("calls the time unchecked when two servers disagree and nothing breaks the tie", async () => {
    servers = {
      "time.cloudflare.com": { aheadMs: 90_000, rttMs: 10 },
      "time.google.com": { aheadMs: 1500, rttMs: 40 },
    }
    httpAheadMs = null
    const time = await lookUp()
    expect(time.source).toBe("uncorrected")
    expect(time.offsetMs).toBe(0)
  })

  it("serves the HTTP clock when it agrees with both of two servers that disagree", async () => {
    // Cloudflare and Google are 60ms apart, more than their margins allow; HTTP's 100ms round trip takes in both.
    servers = {
      "time.cloudflare.com": { aheadMs: 1560, rttMs: 10 },
      "time.google.com": { aheadMs: 1500, rttMs: 40 },
    }
    vi.stubGlobal("fetch", async () => {
      await new Promise((done) => setTimeout(done, 50))
      const stamp = Date.now() + 1500
      await new Promise((done) => setTimeout(done, 50))
      return new Response(`ts=${stamp / 1000}\n`)
    })
    const time = await lookUp()
    expect(time.source).toBe("http:cloudflare")
    expect(Math.abs(time.offsetMs - 1500)).toBeLessThanOrEqual(time.rttMs / 2)
  })

  it("gives a server that may be seconds off itself no say between two that disagree", async () => {
    servers = {
      "time.cloudflare.com": { aheadMs: 90_000, rttMs: 10 },
      "time.google.com": { aheadMs: 1500, rttMs: 40 },
      "pool.ntp.org": { aheadMs: 45_000, rttMs: 20, rootMs: 60_000 },
    }
    const time = await lookUp()
    expect(time.source).toBe("ntp:time.google.com")
    expect(time.offsetMs).toBe(1500)
  })

  it("does not let a quick server through on the doubt of a slow one", async () => {
    // Cloudflare agrees only with Google's wide margin; Google agrees with both.
    servers = {
      "time.cloudflare.com": { aheadMs: 1640, rttMs: 10 },
      "time.google.com": { aheadMs: 1500, rttMs: 300 },
      "pool.ntp.org": { aheadMs: 1500, rttMs: 20 },
    }
    const time = await lookUp()
    expect(time.offsetMs).toBe(1500)
    expect(time.source).toBe("ntp:time.google.com")
  })

  it("takes the quickest of servers that agree", async () => {
    servers = {
      "time.cloudflare.com": { aheadMs: 1502, rttMs: 30 },
      "time.google.com": { aheadMs: 1500, rttMs: 20 },
      "pool.ntp.org": { aheadMs: 1504, rttMs: 50 },
    }
    const time = await lookUp()
    expect(time.offsetMs).toBe(1500)
    expect(time.rttMs).toBe(20)
  })

  it("does not wait for a silent server once two others lie close together", async () => {
    servers = {
      "time.cloudflare.com": { aheadMs: 1500, rttMs: 30 },
      "time.google.com": { aheadMs: 1504, rttMs: 40 },
    }
    const { getServerTime } = await import("./server-time")
    let time: Awaited<ReturnType<typeof getServerTime>> | null = null
    void getServerTime().then((answer) => (time = answer))
    await vi.advanceTimersByTimeAsync(50)
    expect(time).toMatchObject({ offsetMs: 1500, rttMs: 30 })
  })

  it("still uses a single server that answers, within the 800ms wait", async () => {
    servers = { "pool.ntp.org": { aheadMs: 1500, rttMs: 30 } }
    const { getServerTime } = await import("./server-time")
    let time: Awaited<ReturnType<typeof getServerTime>> | null = null
    void getServerTime().then((answer) => (time = answer))
    await vi.advanceTimersByTimeAsync(800)
    expect(time).toMatchObject({ offsetMs: 1500, source: "ntp:pool.ntp.org" })
  })
})

describe("GET /api/time", () => {
  const time = {
    now: Date.UTC(2026, 0, 1),
    offsetMs: 1365,
    rttMs: 250,
    source: "ntp:time.cloudflare.com",
  }

  beforeEach(() => {
    vi.resetModules()
    vi.doMock("./server-time", () => ({ getServerTime: async () => time }))
  })

  afterEach(() => {
    vi.doUnmock("./server-time")
  })

  it("answers with the server time and lets nothing cache it", async () => {
    const { GET } = await import("../app/api/time/route")
    const response = await GET()

    expect(await response.json()).toEqual(time)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
  })

  it("runs on every request, on the runtime that can send UDP", async () => {
    const route = await import("../app/api/time/route")

    expect(route.dynamic).toBe("force-dynamic")
    expect(route.runtime).toBe("nodejs")
  })
})

describe("getServerTime across a host clock step", () => {
  // The HTTP source answers with true time, this far ahead of the host clock.
  let hostBehindMs = 0
  const answer = async () =>
    new Response(`ts=${(Date.now() + hostBehindMs) / 1000}\n`)

  /** An NTP server's reply stamped at true time `ms`. */
  const ntpReply = (ms: number) => {
    const msg = Buffer.alloc(48)
    msg[0] = 0x24 // LI = 0, VN = 4, Mode = 4 (server)
    msg[1] = 1 // stratum 1
    for (const at of [32, 40]) {
      msg.writeUInt32BE(Math.floor(ms / 1000) + 2_208_988_800, at)
      msg.writeUInt32BE(((ms % 1000) / 1000) * 2 ** 32, at + 4)
    }
    return msg
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] })
    vi.advanceTimersByTime(60 * 60_000)
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    vi.resetModules()
    vi.doMock("node:dgram", () => ({
      default: {
        createSocket: () => ({
          once: () => {},
          close: () => {},
          send: (...args: unknown[]) =>
            (args[3] as (err: Error) => void)(new Error("blocked")),
        }),
      },
    }))
    vi.stubGlobal("fetch", vi.fn().mockImplementation(answer))
  })

  afterEach(() => {
    vi.doUnmock("node:dgram")
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("re-measures when the host's time service steps its clock forward", async () => {
    hostBehindMs = 3000
    const { getServerTime } = await import("./server-time")
    expect((await getServerTime()).now).toBe(Date.now() + 3000)

    // A minute on, the host's own time service steps it to true time.
    vi.advanceTimersByTime(60_000)
    vi.setSystemTime(Date.now() + 3000)
    hostBehindMs = 0
    expect((await getServerTime()).now).toBe(Date.now())
  })

  it("re-measures when the host clock is stepped back", async () => {
    hostBehindMs = -3000
    const { getServerTime } = await import("./server-time")
    expect((await getServerTime()).now).toBe(Date.now() - 3000)

    vi.advanceTimersByTime(60_000)
    vi.setSystemTime(Date.now() - 3000)
    hostBehindMs = 0
    expect((await getServerTime()).now).toBe(Date.now())
  })

  // ntpd steps a clock that is more than 128ms off, systemd-timesyncd one more than 400ms off.
  it.each([200, -200, 600, -600])(
    "re-measures when the host clock is stepped by %ims",
    async (stepMs) => {
      hostBehindMs = stepMs
      const { getServerTime } = await import("./server-time")
      expect((await getServerTime()).now).toBe(Date.now() + stepMs)

      vi.advanceTimersByTime(60_000)
      vi.setSystemTime(Date.now() + stepMs)
      hostBehindMs = 0
      expect((await getServerTime()).now).toBe(Date.now())
    }
  )

  it("keeps an NTP measurement while the host clock runs steadily", async () => {
    const createSocket = vi.fn(() => {
      let onMessage: (msg: Buffer) => void = () => {}
      return {
        once: (event: string, cb: (msg: Buffer) => void) => {
          if (event === "message") onMessage = cb
        },
        close: () => {},
        send: (...args: unknown[]) => {
          ;(args[3] as (err: Error | null) => void)(null)
          onMessage(ntpReply(Date.now() + 3000))
        },
      }
    })
    vi.doMock("node:dgram", () => ({ default: { createSocket } }))
    const { getServerTime } = await import("./server-time")

    const first = await getServerTime()
    expect(first.source).toMatch(/^ntp:/)
    expect(first.offsetMs).toBe(3000)
    const queries = createSocket.mock.calls.length

    vi.advanceTimersByTime(4 * 60_000)
    expect((await getServerTime()).now).toBe(Date.now() + 3000)
    expect(createSocket).toHaveBeenCalledTimes(queries)
  })
})
