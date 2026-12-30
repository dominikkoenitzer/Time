import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest"

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

const START = Date.UTC(2026, 11, 18, 12)

describe("the page against a server time answer it cannot use", () => {
  const json =
    (body: unknown, status = 200): Fetch =>
    async () =>
      Response.json(body, { status })
  const text =
    (body: string): Fetch =>
    async () =>
      new Response(body, { headers: { "Content-Type": "application/json" } })
  // Answers after `ms` with the device time then plus `aheadMs`, and gives up when the request is aborted.
  const after =
    (ms: number, aheadMs: number): Fetch =>
    (_url, init) =>
      new Promise((resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        )
        setTimeout(
          () => resolve(Response.json({ now: Date.now() + aheadMs })),
          ms
        )
      })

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
    vi.setSystemTime(START)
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

  it.each([
    ["no time", json({})],
    ["null", json({ now: null })],
    ["text", json({ now: "1797595200000" })],
    ["true", json({ now: true })],
    ["a list", json({ now: [START] })],
    ["a record", json({ now: { ms: START } })],
    ["a body that is null", json(null)],
    ["a body that is a number", json(START)],
    ["a body that is not JSON", text("<html>502</html>")],
    ["an empty body", text("")],
    ["a time cut off in the middle", text('{"now":17975')],
    ["an error status", json({ now: START + 5000 }, 503)],
  ])("stays on the device clock when the answer holds %s", async (_, reply) => {
    const sync = await startSync(reply)

    expect(sync.correctedNowMs()).toBe(Date.now())
    expect(sync.getDeviceClock()).toBeNull()
  })

  it.each([
    ["past the last day a date can hold", 8.64e15 + 1],
    ["before the first day a date can hold", -8.64e15 - 1],
    ["far past it", 1e300],
    ["far before it", -1e300],
  ])("stays on the device clock when the time is %s", async (_, now) => {
    const sync = await startSync(json({ now }))

    expect(sync.correctedNowMs()).toBe(Date.now())
    expect(new Date(sync.correctedNowMs()).toISOString()).toBe(
      new Date(START).toISOString()
    )
    expect(sync.getDeviceClock()).toBeNull()
  })

  it.each([
    ["the year 1900", Date.UTC(1900, 0, 1)],
    ["the year 1969", -1],
    ["the year 2038", 2 ** 31 * 1000 + 1],
    ["the year 9999", Date.UTC(9999, 11, 31, 23, 59, 59)],
  ])("follows a server that says it is %s", async (_, now) => {
    const sync = await startSync(json({ now }))

    expect(sync.correctedNowMs()).toBe(now)
  })

  it("takes an answer that comes just inside the time limit, with its wide margin", async () => {
    fineClock()
    const sync = await startSync(after(9_900, 50))
    await vi.advanceTimersByTimeAsync(5 * 9_900)

    expect(sync.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 4950 })
  })

  it("drops an answer that would come after the time limit", async () => {
    const sync = await startSync(after(10_001, 5000))
    await vi.advanceTimersByTimeAsync(5 * 10_001)

    expect(sync.correctedNowMs()).toBe(Date.now())
    expect(sync.getDeviceClock()).toBeNull()
  })

  it("keeps the quickest answer when a slow one comes before or after it", async () => {
    fineClock()
    const slowFirst = await startSync(after(8000, 9000), after(100, 4950))
    await vi.advanceTimersByTimeAsync(8000 + 4 * 100)
    expect(slowFirst.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 50 })

    vi.resetModules()
    fineClock()
    const slowLast = await startSync(
      after(100, 4950),
      after(100, 4950),
      after(100, 4950),
      after(100, 4950),
      after(8000, 9000)
    )
    await vi.advanceTimersByTimeAsync(4 * 100 + 8000)
    expect(slowLast.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 50 })
  })

  it("leaves a clock alone that a slow answer cannot tell from a right one", async () => {
    // The device is exact; the four seconds the answer took are not its fault.
    fineClock()
    const sync = await startSync(after(4000, 0))
    await vi.advanceTimersByTimeAsync(5 * 4000)

    expect(sync.getDeviceClock()).toEqual({ offsetMs: 2000, errorMs: 2000 })
    expect(sync.correctedNowMs()).toBe(Date.now())
  })

  it("still corrects a wrong clock from slow answers", async () => {
    const sync = await startSync(after(4000, 3_600_000))
    await vi.advanceTimersByTimeAsync(5 * 4000)

    expect(sync.correctedNowMs()).toBe(Date.now() + 3_602_000)
  })

  it("uses the answer it has once a later request runs into the time limit", async () => {
    const sync = await startSync(after(100, 3_600_000), after(10_001, 0))
    await vi.advanceTimersByTimeAsync(100 + 10_000)

    expect(sync.correctedNowMs()).toBe(Date.now() + 3_600_050)
  })

  it("moves the clock on a resync once a request runs into the time limit, not after four more", async () => {
    const sync = await startSync(
      after(100, 4950),
      after(100, 4950),
      after(100, 4950),
      after(100, 4950),
      after(100, 4950),
      after(100, 9950),
      after(60_000, 0)
    )
    await vi.advanceTimersByTimeAsync(5 * 100)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)

    // The resync starts at 305 s; its second request is given up at 315.1 s.
    await vi.advanceTimersByTimeAsync(315_200 - 500)
    expect(sync.correctedNowMs()).toBe(Date.now() + 10_000)
  })

  it("counts the first answer at once when it comes after a failed sync", async () => {
    const lost: Fetch = async () => {
      throw new TypeError("Failed to fetch")
    }
    const sync = await startSync(
      lost,
      lost,
      lost,
      lost,
      lost,
      after(100, 4950),
      after(60_000, 0)
    )
    expect(sync.getSyncState()).toBe("failed")

    // The retry starts at 35 s and its first answer comes 100ms later.
    await vi.advanceTimersByTimeAsync(35_200)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
    expect(sync.getSyncState()).toBe("checked")
  })

  it("lets a quicker answer replace a slow one from a server that checked nothing", async () => {
    const unchecked =
      (ms: number, aheadMs: number): Fetch =>
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve(
                Response.json({
                  now: Date.now() + aheadMs,
                  source: "uncorrected",
                })
              ),
            ms
          )
        )
    const sync = await startSync(unchecked(400, 5200), unchecked(100, 4950))
    await vi.advanceTimersByTimeAsync(400 + 4 * 100)

    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
  })

  it("moves the clock once on a resync, not on each quicker answer", async () => {
    fineClock()
    const sync = await startSync(
      ...Array.from({ length: 5 }, () => after(100, 4950)),
      after(400, 9800),
      after(300, 9850),
      after(200, 9900),
      after(100, 9950)
    )
    await vi.advanceTimersByTimeAsync(5 * 100)
    const told = vi.fn()
    sync.subscribeDeviceClock(told)

    // The resync starts at 305 s and its first answer comes 400ms later.
    await vi.advanceTimersByTimeAsync(305_401 - 500)
    expect(sync.correctedNowMs()).toBe(Date.now() + 5000)
    expect(told).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1000)
    expect(sync.correctedNowMs()).toBe(Date.now() + 10_000)
    expect(told).toHaveBeenCalledTimes(1)
    expect(sync.getDeviceClock()).toEqual({ offsetMs: 10_000, errorMs: 50 })
  })

  it("is not moved by a server whose answers go back in time", async () => {
    fineClock()
    const sync = await startSync(
      after(100, 4950),
      after(200, -60_000),
      after(300, -120_000)
    )
    await vi.advanceTimersByTimeAsync(100 + 200 + 3 * 300)

    expect(sync.getDeviceClock()).toEqual({ offsetMs: 5000, errorMs: 50 })
  })
})

describe("the server time when the NTP seconds have wrapped", () => {
  const NTP_UNIX_EPOCH_DIFF = 2_208_988_800

  /** A healthy NTP reply stamped with the host's own clock, in whatever era that falls. */
  function ntpReply(): Buffer {
    const reply = Buffer.alloc(48)
    reply[0] = 0x24
    reply[1] = 1
    const seconds =
      (Math.floor(Date.now() / 1000) + NTP_UNIX_EPOCH_DIFF) % 2 ** 32
    reply.writeUInt32BE(seconds, 32)
    reply.writeUInt32BE(seconds, 40)
    return reply
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.resetModules()
    // No other source answers, so a reply NTP turns away shows as uncorrected.
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("offline")
    })
    vi.doMock("node:dgram", () => ({
      default: {
        createSocket: () => {
          let onMessage = (_msg: Buffer) => {}
          return {
            once: (type: string, listener: (msg: Buffer) => void) => {
              if (type === "message") onMessage = listener
            },
            close: () => {},
            send: (...args: unknown[]) => {
              ;(args[3] as (err: Error | null) => void)(null)
              onMessage(ntpReply())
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

  it.each([
    ["the last second before the wrap", Date.UTC(2036, 1, 7, 6, 28, 15)],
    ["a minute after the wrap", Date.UTC(2036, 1, 7, 6, 29, 16)],
    ["a year after the wrap", Date.UTC(2037, 1, 7)],
    ["today", START],
  ])("agrees with a host clock that is right at %s", async (_, hostNow) => {
    vi.setSystemTime(hostNow)
    const { getServerTime } = await import("./server-time")
    const time = await getServerTime()

    expect(time.source).toMatch(/^ntp:/)
    expect(time.offsetMs).toBe(0)
    expect(time.now).toBe(hostNow)
  })
})
