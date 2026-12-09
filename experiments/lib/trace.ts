/**
 * Read a Chrome trace (the Tracing domain, as playwright's stopTracing returns
 * it): the V8 sampling profile of every thread, and how long each thread was
 * busy running tasks. Self time of a sample is its time delta; a sample is
 * attributed to the deepest frame on its stack that a category names.
 */
export interface Frame {
  readonly fn: string
  readonly url: string
  readonly line: number
}

interface Node {
  readonly frame: Frame
  readonly parent: number | undefined
}

export interface ThreadProfile {
  readonly thread: string
  readonly pid: number
  readonly tid: number
  /** sampled time outside (idle), ms */
  readonly activeMs: number
  readonly self: Map<string, number>
  readonly inclusive: Map<string, number>
  readonly category: Map<string, number>
  /** self time of the frames no category claimed */
  readonly uncategorised: Map<string, number>
}

export type Category = readonly [name: string, match: RegExp]

export interface Summary {
  readonly threads: ReadonlyArray<ThreadProfile>
  /** per thread: time inside top-level tasks (wall) and the longest ones, ms */
  readonly tasks: ReadonlyArray<{ thread: string; pid: number; tid: number; busyMs: number; longest: ReadonlyArray<number>; over50: number; count: number }>
}

const key = (f: Frame) => `${f.fn || "(anonymous)"} ${f.url.replace(/^.*\/(?=[^/]+$)/, "").replace(/\?.*$/, "")}:${f.line}`

/**
 * Only what happens between the `performance.mark`s named `from` and `to` is
 * counted. Starting the trace is itself work (the V8 profiler starting costs
 * 35–60 ms on the main thread and 200–300 ms in a worker with a big heap), so
 * the runner waits before the first mark.
 */
export const analyse = (
  trace: { traceEvents: ReadonlyArray<any> },
  categories: ReadonlyArray<Category>,
  window: { readonly from: string; readonly to: string } = { from: "scenario-start", to: "scenario-end" }
): Summary => {
  let t0 = -Infinity
  let t1 = Infinity
  for (const e of trace.traceEvents) {
    if (e.cat?.includes("blink.user_timing") && e.name === window.from) t0 = e.ts
    if (e.cat?.includes("blink.user_timing") && e.name === window.to) t1 = e.ts
  }
  const names = new Map<string, string>()
  const profileThread = new Map<string, { pid: number; tid: number; start: number }>()
  const chunks = new Map<string, Array<any>>()
  const tasks = new Map<string, Array<{ ts: number; ms: number }>>()

  for (const e of trace.traceEvents) {
    if (e.ph === "M" && e.name === "thread_name") names.set(`${e.pid}:${e.tid}`, e.args.name)
    else if (e.name === "Profile") profileThread.set(`${e.pid}:${e.id}`, { pid: e.pid, tid: e.tid, start: e.args.data.startTime })
    else if (e.name === "ProfileChunk") {
      const k = `${e.pid}:${e.id}`
      if (!chunks.has(k)) chunks.set(k, [])
      chunks.get(k)!.push(e)
    } else if (e.ph === "X" && (e.name === "RunTask" || e.name === "ThreadControllerImpl::RunTask") && typeof e.dur === "number" && e.ts >= t0 && e.ts <= t1) {
      const k = `${e.pid}:${e.tid}`
      if (!tasks.has(k)) tasks.set(k, [])
      tasks.get(k)!.push({ ts: e.ts, ms: e.dur / 1000 })
    }
  }

  const threads: Array<ThreadProfile> = []
  const artefacts: Array<{ pid: number; tid: number; from: number; to: number }> = []
  for (const [k, list] of chunks) {
    const at = profileThread.get(k)
    if (!at) continue
    const nodes = new Map<number, Node>()
    const self = new Map<string, number>()
    const inclusive = new Map<string, number>()
    const category = new Map<string, number>()
    const uncategorised = new Map<string, number>()
    const stackCache = new Map<number, { keys: Array<string>; cat: string }>()
    let activeMs = 0
    let clock = at.start
    let first = true
    list.sort((a, b) => a.ts - b.ts)

    const stackOf = (id: number) => {
      let hit = stackCache.get(id)
      if (hit) return hit
      const keys: Array<string> = []
      let cat: string | undefined
      for (let cur: number | undefined = id; cur !== undefined;) {
        const node: Node | undefined = nodes.get(cur)
        if (!node) break
        const fk = key(node.frame)
        if (!keys.includes(fk)) keys.push(fk)
        if (cat === undefined) {
          const subject = `${node.frame.fn} ${node.frame.url}`
          cat = categories.find(([, re]) => re.test(subject))?.[0]
        }
        cur = node.parent
      }
      hit = { keys, cat: cat ?? "other" }
      stackCache.set(id, hit)
      return hit
    }

    for (const e of list) {
      const data = e.args.data
      for (const nd of data.cpuProfile?.nodes ?? []) {
        nodes.set(nd.id, {
          frame: { fn: nd.callFrame.functionName, url: nd.callFrame.url ?? "", line: nd.callFrame.lineNumber ?? 0 },
          parent: nd.parent
        })
      }
      const samples: Array<number> = data.cpuProfile?.samples ?? []
      const deltas: Array<number> = data.timeDeltas ?? []
      for (let i = 0; i < samples.length; i++) {
        clock += deltas[i] ?? 0
        const node = nodes.get(samples[i]!)
        if (!node) continue
        const ms = Math.max(0, deltas[i] ?? 0) / 1000
        if (clock < t0 || clock > t1) continue
        if (node.frame.fn === "(idle)") continue
        // A thread's first busy sample in the window, when it is one long sample, is V8's
        // profiler starting on that thread (a worker starts it at its first task after the
        // trace begins: 200–300 ms with a big heap). Not the app's work: set it aside.
        if (first) {
          first = false
          if (ms > 50) {
            artefacts.push({ pid: at.pid, tid: at.tid, from: clock - (deltas[i] ?? 0), to: clock })
            continue
          }
        }
        activeMs += ms
        const leaf = key(node.frame)
        self.set(leaf, (self.get(leaf) ?? 0) + ms)
        const stack = stackOf(samples[i]!)
        for (const fk of stack.keys) inclusive.set(fk, (inclusive.get(fk) ?? 0) + ms)
        category.set(stack.cat, (category.get(stack.cat) ?? 0) + ms)
        if (stack.cat === "other") uncategorised.set(leaf, (uncategorised.get(leaf) ?? 0) + ms)
      }
    }
    threads.push({ thread: names.get(`${at.pid}:${at.tid}`) ?? "?", pid: at.pid, tid: at.tid, activeMs, self, inclusive, category, uncategorised })
  }

  return {
    threads: threads.sort((a, b) => b.activeMs - a.activeMs),
    tasks: [...tasks].map(([k, all]) => {
      const [pid, tid] = k.split(":").map(Number) as [number, number]
      const durs = all
        .filter((t) => !artefacts.some((a) => a.pid === pid && a.tid === tid && a.to >= t.ts && a.from <= t.ts + t.ms * 1000))
        .map((t) => t.ms)
      const sorted = [...durs].sort((a, b) => b - a)
      return {
        thread: names.get(k) ?? "?",
        pid,
        tid,
        busyMs: durs.reduce((a, b) => a + b, 0),
        longest: sorted.slice(0, 5).map((x) => +x.toFixed(1)),
        over50: sorted.filter((x) => x > 50).length,
        count: durs.length
      }
    }).filter((t) => t.busyMs > 1).sort((a, b) => b.busyMs - a.busyMs)
  }
}

export const top = (m: ReadonlyMap<string, number>, n: number) =>
  [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, +v.toFixed(1)] as const)

export const quantiles = (xs: ReadonlyArray<number>) => {
  if (xs.length === 0) return { n: 0, median: 0, p95: 0, max: 0, sum: 0 }
  const s = [...xs].sort((a, b) => a - b)
  const at = (p: number) => +s[Math.min(s.length - 1, Math.floor(s.length * p))]!.toFixed(2)
  return { n: s.length, median: at(0.5), p95: at(0.95), max: +s[s.length - 1]!.toFixed(2), sum: +s.reduce((a, b) => a + b, 0).toFixed(1) }
}
