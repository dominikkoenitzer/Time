"use client"

const SAMPLES = 5
const RESYNC_AFTER_MS = 5 * 60_000
// The two clocks further apart than this since the last look: the device clock was set.
const ADJUSTMENT_THRESHOLD_MS = 150
// Some browsers round both clocks to whole steps of 100ms, up or down, which alone can look like a jump of 300ms.
const COARSE_STEP_MS = 100
const COARSE_THRESHOLD_MS = 350
// A step larger than this is measured at once; smaller ones no more often than RETRY_AFTER_FAILURE_MS.
const LARGE_STEP_MS = 1000
const WATCH_INTERVAL_MS = 5000
// After a failed measurement (offline, a flaky first request) the watchdog
// tries again this often instead of waiting for the tab to be hidden and shown.
const RETRY_AFTER_FAILURE_MS = 30_000
// A request still open after this, body included, is dropped so syncs go on.
const REQUEST_TIMEOUT_MS = 10_000
// An answer less sure than this moves the clock only when it disagrees with it by more than its own doubt.
const DOUBT_LIMIT_MS = 500
// The most a device clock is taken to drift, 50 millionths, once a resync has failed or the page is shown again or wakes with an old answer.
const MAX_DRIFT = 50e-6

export interface SyncSample {
  offsetMs: number
  rttMs: number
}

/**
 * The NTP offset for one sample.
 *
 * The server's stamp is assumed to sit halfway through the round trip, so the
 * device clock is off by `serverNow − (start + rtt/2)`. Exported so the maths
 * can be tested without a network round trip.
 */
export function sampleOffsetMs(
  serverNowMs: number,
  startWallMs: number,
  rttMs: number
): number {
  return serverNowMs - (startWallMs + rttMs / 2)
}

/**
 * The sample with the smallest round trip. Its offset cannot be wrong by more
 * than rtt/2, so the fastest sample is the most trustworthy one. Averaging
 * would let a single slow response drag the result.
 */
export function pickBestSample<T extends SyncSample>(samples: readonly T[]): T {
  return samples.reduce((a, b) => (b.rttMs < a.rttMs ? b : a))
}

let started = false
let measuring = false
// A clock jump seen while a measurement is in flight: that measurement used
// the old clock, so one more runs as soon as it finishes.
let remeasure = false

// Offset applied to Date.now() to get server-corrected time. Kept in its own
// variable so the corrected clock never jumps back to raw device time while a
// re-measurement is in flight.
let appliedOffsetMs = 0
// Whether the applied offset still rests on an answer; a jump forward, sleep or a setting, ends that.
let offsetKnown = false

// Minimal record for the watchdog: whether the last measurement succeeded and
// when it ran.
let lastSync = { ok: false, measuredAt: 0 }

/**
 * What the time on the page rests on, for the caption under the face:
 * `syncing` before the first answer, `failed` when no request got one,
 * `checked` against a time source, and `unchecked` when the server could not
 * check its own clock. A failed resync leaves the state alone.
 */
export type SyncState = "syncing" | "failed" | "checked" | "unchecked"

let state: SyncState = "syncing"

// Whether the applied offset came from a server clock that was checked.
let offsetChecked = false

/**
 * What the last good measurement found about the device's own clock, for the
 * caption that shows it: the offset (server minus device) and the most it can
 * be wrong by, half the winning round trip plus half the server's own to its
 * time source, plus two steps on clocks the browser rounds, plus what the
 * device may have drifted since once a resync has failed, or the page is shown
 * again or wakes with an old answer. Null until one has succeeded, and null
 * while the server answers with a clock it could not check.
 */
export interface DeviceClock {
  offsetMs: number
  errorMs: number
}

let deviceClock: DeviceClock | null = null
// The margin of the answer behind deviceClock, the monotonic time it came, and whether it ages: a sync failed or it is old.
let answerErrorMs = 0
let answerMono = 0
let answerAging = false
const listeners = new Set<() => void>()

/** For useSyncExternalStore: called when the device clock or the state changes. */
export function subscribeDeviceClock(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => listeners.delete(onChange)
}

function tellListeners() {
  for (const listener of listeners) listener()
}

export function getSyncState(): SyncState {
  return state
}

export function getDeviceClock(): DeviceClock | null {
  return deviceClock
}

/** The current moment, corrected to the server's clock. */
export function correctedNowMs(): number {
  // A step of the device clock counts from the first read after it, not from the watchdog's next look.
  if (started) {
    const jumpMs = noticeJump(false)
    if (jumpMs > 0) {
      stepWaiting = true
      if (jumpMs > LARGE_STEP_MS) largeStep = true
      queueMicrotask(tellListeners)
    }
  }
  return Date.now() + appliedOffsetMs
}

interface Sample extends SyncSample {
  errorMs: number
  /** The monotonic time the answer came. */
  mono: number
  /** False when the server had no time source to check its own clock. */
  checked: boolean
}

/** The quickest checked answer, or the quickest of all when none was checked. */
function pickSample(samples: readonly Sample[]): Sample {
  const checked = samples.filter((sample) => sample.checked)
  return pickBestSample(checked.length > 0 ? checked : samples)
}

// Whether the clocks were taken for rounded ones when the page last settled.
let settledCoarse = true

/** The most a sample can be off by: rounded clocks add up to two of their steps to it. */
function doubtMs(sample: Sample): number {
  return sample.errorMs + (coarse ? 2 * COARSE_STEP_MS : 0)
}

/** Move the page to what a sample says. */
function settle(sample: Sample) {
  settledCoarse = coarse
  const best = { ...sample, errorMs: doubtMs(sample) }
  offsetKnown = true
  // A clock nobody checked never replaces a checked offset that still holds.
  if (best.checked || !offsetChecked) {
    if (
      best.errorMs < DOUBT_LIMIT_MS ||
      Math.abs(best.offsetMs - appliedOffsetMs) > best.errorMs
    ) {
      appliedOffsetMs = best.offsetMs
    }
    offsetChecked = best.checked
  }
  state = best.checked ? "checked" : "unchecked"
  // An unchecked server clock is no ground for calling the device exact.
  deviceClock = best.checked
    ? { offsetMs: best.offsetMs, errorMs: best.errorMs }
    : null
  answerErrorMs = best.errorMs
  answerMono = best.mono
  // An answer that outlived a resync before it was settled, as across a sleep, ages from the start.
  answerAging = isOld()
  widenMargin()
  tellListeners()
}

/** Whether the answer is older than a resync and a look. */
function isOld(): boolean {
  return performance.now() - answerMono > RESYNC_AFTER_MS + WATCH_INTERVAL_MS
}

/** While no resync succeeds, the margin grows with the age of the last answer. */
function widenMargin() {
  if (!answerAging || !deviceClock) return
  const errorMs = answerErrorMs + MAX_DRIFT * (performance.now() - answerMono)
  if (errorMs === deviceClock.errorMs) return
  deviceClock = { ...deviceClock, errorMs }
  tellListeners()
}

// Wall clock minus monotonic clock at the last look, and how often it jumped.
let baseline = 0
let jumps = 0

// Coarse until two readings are apart by anything but whole coarse steps.
let coarse = true
let lastMono = 0

// A step that still has to be measured, whether it was a large one, and when one last was.
let stepWaiting = false
let largeStep = false
let stepMeasuredAt = -Infinity

function thresholdMs(): number {
  return coarse ? COARSE_THRESHOLD_MS : ADJUSTMENT_THRESHOLD_MS
}

/**
 * A jump between the wall clock and the monotonic clock means the device
 * clock was adjusted, or the machine slept.
 *
 * Only an adjustment turns the wall clock back, so its size is known and the
 * offset takes it up at once. A jump forward can also be sleep, where the wall
 * clock is still right: the offset stays, and the next answer decides.
 *
 * Returns the size of the jump, 0 for none.
 */
function noticeJump(notify = true): number {
  const mono = performance.now()
  const offGrid = Math.abs(mono - lastMono) % COARSE_STEP_MS
  if (offGrid > 1 && offGrid < COARSE_STEP_MS - 1) coarse = false
  lastMono = mono

  const current = Date.now() - mono
  const jumpMs = current - baseline
  baseline = current
  if (Math.abs(jumpMs) <= thresholdMs()) return 0

  jumps++
  // A turn back has a known size, so an offset that still rests on an answer takes it up in every state.
  if (jumpMs > 0) offsetKnown = false
  else if (offsetKnown) appliedOffsetMs -= jumpMs
  if (state === "checked" || state === "unchecked") {
    if (jumpMs < 0) {
      if (deviceClock) {
        const offsetMs = deviceClock.offsetMs - jumpMs
        // The size was read off rounded clocks: too close to exact to say so before an answer.
        if (Math.abs(offsetMs) <= deviceClock.errorMs + thresholdMs()) {
          state = "syncing"
          deviceClock = null
        } else {
          deviceClock = { ...deviceClock, offsetMs }
        }
      }
    } else {
      state = "syncing"
      offsetChecked = false
      deviceClock = null
    }
  }
  if (notify) tellListeners()
  return Math.abs(jumpMs)
}

/**
 * NTP-style measurement. Each sample times one request to /api/time:
 *
 *   start ──────────> server stamps Date.now() ──────────> response
 *   └────────────────────── round trip (rtt) ──────────────────┘
 *
 * The server's stamp is assumed to sit halfway through the round trip, so
 * offset = serverNow − (start + rtt/2). The round trip itself is measured
 * with performance.now(), which is monotonic, so a device-clock step during
 * the measurement cannot corrupt it. The sample with the smallest round trip
 * wins; its offset cannot be wrong by more than rtt/2.
 *
 * With no offset in hand the first answer counts at once and a quicker one
 * replaces it. A resync waits for its best answer, so the face moves once.
 */
async function measure() {
  if (measuring) {
    remeasure = true
    return
  }
  measuring = true

  try {
    noticeJump()
    stepWaiting = false
    largeStep = false
    const jumpsBefore = jumps
    const waiting = state === "syncing" || state === "failed"
    const samples: Sample[] = []
    let settled: Sample | null = null
    // Samples from before a step used the old clock, so all of them go.
    const stepped = () => noticeJump() > 0 || jumps !== jumpsBefore

    for (let i = 0; i < SAMPLES; i++) {
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS)
      // A lost or bad reply costs only its own sample.
      try {
        const startWall = Date.now()
        const startMono = performance.now()
        const response = await fetch("/api/time", {
          cache: "no-store",
          signal: abort.signal,
        })
        const rttMs = performance.now() - startMono
        if (!response.ok) {
          throw new Error(`/api/time answered ${response.status}`)
        }
        const {
          now,
          source,
          rttMs: serverRttMs,
        } = (await response.json()) as {
          now?: unknown
          source?: unknown
          rttMs?: unknown
        }
        // A reply without a time a date can hold counts as a lost one.
        if (typeof now !== "number" || Number.isNaN(new Date(now).getTime())) {
          throw new Error("/api/time sent no time")
        }

        if (stepped()) {
          remeasure = true
          return
        }

        const serverErrorMs =
          typeof serverRttMs === "number" && serverRttMs > 0
            ? serverRttMs / 2
            : 0
        samples.push({
          offsetMs: sampleOffsetMs(now, startWall, rttMs),
          rttMs,
          errorMs: rttMs / 2 + serverErrorMs,
          mono: startMono + rttMs,
          checked: source !== "uncorrected",
        })
        const best = pickSample(samples)
        if (waiting && best !== settled) {
          settled = best
          settle(best)
        }
      } catch {
        if (stepped()) {
          remeasure = true
          return
        }
        // One request ran into the limit: a sure answer in hand counts now, not after four more.
        if (
          abort.signal.aborted &&
          samples.length > 0 &&
          doubtMs(pickSample(samples)) < DOUBT_LIMIT_MS
        ) {
          break
        }
        continue
      } finally {
        clearTimeout(timer)
      }
    }

    if (samples.length === 0) throw new Error("/api/time never answered")
    const best = pickSample(samples)
    if (best !== settled || settledCoarse !== coarse) settle(best)
    lastSync = { ok: true, measuredAt: Date.now() }
  } catch {
    lastSync = { ok: false, measuredAt: Date.now() }
    if (state === "syncing") {
      state = "failed"
      tellListeners()
    }
    answerAging = true
    widenMargin()
  } finally {
    measuring = false
    if (remeasure) {
      remeasure = false
      void measure()
    }
  }
}

function startWatchdogs() {
  lastMono = performance.now()
  baseline = Date.now() - lastMono

  let lastLook = performance.now()
  window.setInterval(() => {
    // Looks missed in view mean the page slept or froze: an old answer ages until the resync answers.
    const missed = performance.now() - lastLook > 2 * WATCH_INTERVAL_MS
    lastLook = performance.now()
    if (missed && isOld()) answerAging = true
    widenMargin()
    const jumpMs = noticeJump()
    if (jumpMs > 0) stepWaiting = true
    if (jumpMs > LARGE_STEP_MS) largeStep = true
    const sinceStepMs = performance.now() - stepMeasuredAt

    if (stepWaiting && (largeStep || sinceStepMs >= RETRY_AFTER_FAILURE_MS)) {
      stepMeasuredAt = performance.now()
      void measure()
    } else if (
      // A hidden page waits: it measures at once when it is shown again.
      !measuring &&
      document.visibilityState === "visible" &&
      !lastSync.ok &&
      Date.now() - lastSync.measuredAt > RETRY_AFTER_FAILURE_MS
    ) {
      void measure()
    } else if (
      // A device's time service slews its clock too gently for the jump check,
      // so a result that is old gets measured again while the page is in view.
      !measuring &&
      document.visibilityState === "visible" &&
      Date.now() - lastSync.measuredAt > RESYNC_AFTER_MS
    ) {
      void measure()
    }
  }, WATCH_INTERVAL_MS)

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return

    const old =
      lastSync.ok && Date.now() - lastSync.measuredAt > RESYNC_AFTER_MS
    // Shown again with an old answer: its margin grows with its age until the resync answers.
    if (old) answerAging = true
    widenMargin()

    const stale = !lastSync.ok || old

    if (stale && !measuring) void measure()
  })
}

/** Starts the first measurement and the resync watchdogs, once per page. */
export function ensureClockSync() {
  if (started || typeof window === "undefined") return

  started = true
  startWatchdogs()
  void measure()
}
