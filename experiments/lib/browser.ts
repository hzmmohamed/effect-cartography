/** Shared by the spike runners: a Vite server on a free port and headless Chromium. */
import { chromium, type Browser } from "playwright-core"
import { createServer, type ViteDevServer } from "vite"

export const root = new URL("..", import.meta.url).pathname

export const log = (...xs: Array<unknown>) => process.stdout.write(xs.join(" ") + "\n")

export const withTimeout = <A>(label: string, ms: number, p: Promise<A>): Promise<A> =>
  Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${label}`)), ms))
  ])

export interface Session {
  readonly server: ViteDevServer
  readonly browser: Browser
  readonly url: string
  close(): Promise<void>
}

export const open = async (options: { readonly headers?: Record<string, string>; readonly args?: ReadonlyArray<string> } = {}): Promise<Session> => {
  const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
  if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell (STAGEMAP_CHROMIUM)")
  const server = await createServer({ root, server: { port: 0, headers: options.headers ?? {} }, logLevel: "error" })
  await server.listen()
  const url = server.resolvedUrls!.local[0]!
  const browser = await chromium.launch({
    executablePath,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", ...(options.args ?? [])]
  })
  return {
    server,
    browser,
    url,
    close: async () => {
      await browser.close()
      await server.close()
    }
  }
}
