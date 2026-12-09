/** Run one step of a page under a Chrome trace and say what each thread did meanwhile. */
import type { Browser, Page } from "playwright-core"
import { withTimeout } from "./browser.ts"
import { analyse, type Category, type Summary } from "./trace.ts"

export const categoriesForTrace = ["toplevel", "devtools.timeline", "v8.execute", "disabled-by-default-v8.cpu_profiler", "disabled-by-default-v8.cpu_profiler.hires", "blink.user_timing", "__metadata"]

export const traced = async <A>(
  browser: Browser,
  page: Page,
  act: () => Promise<A>,
  categories: ReadonlyArray<Category> = []
): Promise<{ result: A; summary: Summary; wallMs: number }> => {
  await browser.startTracing(page, { categories: categoriesForTrace })
  // starting the profiler is work of its own; let it finish before the part that counts
  await page.waitForTimeout(500)
  await page.evaluate(() => performance.mark("scenario-start"))
  const t0 = Date.now()
  const result = await act()
  const wallMs = Date.now() - t0
  await page.evaluate(() => performance.mark("scenario-end"))
  const trace = JSON.parse((await withTimeout("stopTracing", 60_000, browser.stopTracing())).toString())
  return { result, summary: analyse(trace, categories), wallMs }
}

/** Busy time and long tasks of the threads that matter. */
export const threads = (summary: Summary) => {
  const pick = (name: string) => summary.tasks.filter((t) => t.thread === name)
  const sum = (xs: ReadonlyArray<{ busyMs: number }>) => +xs.reduce((a, b) => a + b.busyMs, 0).toFixed(0)
  const main = pick("CrRendererMain")
  const workers = pick("DedicatedWorker thread")
  return {
    mainBusyMs: sum(main),
    mainLongestMs: Math.max(0, ...main.flatMap((t) => t.longest)),
    mainOver50: main.reduce((a, b) => a + b.over50, 0),
    workerBusyMs: sum(workers),
    gpuProcessBusyMs: sum(pick("CrGpuMain"))
  }
}
