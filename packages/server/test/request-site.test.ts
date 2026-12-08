import fs from "node:fs/promises"
import path from "node:path"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { RequestSite } from "../src/request-site"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

it.live("rejects API navigations and calls from other sites while other clients pass", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "page.html"), "<p>hi</p>"))
    const server = yield* startServer(path.join(tmp.path, "config"))
    const read = new URL("/api/fs/read/page.html", server.base)
    read.searchParams.set("location[directory]", tmp.path)
    const status = (url: URL | string, headers: Record<string, string>, method = "GET") =>
      Effect.promise(async () => {
        const response = await fetch(new URL(url, server.base), {
          method,
          headers: { ...server.headers, ...headers },
        })
        return response.status
      })
    const navigate = (site: string) => ({
      "sec-fetch-site": site,
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    })

    // Native clients, same-origin pages and typed-in URLs.
    expect(yield* status(read, {})).toBe(200)
    expect(yield* status(read, navigate("same-origin"))).toBe(200)
    expect(yield* status(read, navigate("none"))).toBe(200)
    expect(yield* status(read, { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" })).toBe(200)

    // Another site opening an API URL as a page.
    expect(yield* status(read, navigate("cross-site"))).toBe(403)
    expect(yield* status(read, navigate("same-site"))).toBe(403)
    expect(yield* status("/api/path", navigate("cross-site"))).toBe(403)
    expect(yield* status("/api/path", navigate("cross-site"), "POST")).toBe(403)

    // Calls from other sites need an allowed origin; media elements send none.
    const cors = (origin: string) => ({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors", origin })
    expect(yield* status(read, cors("https://app.opencode.ai"))).toBe(200)
    expect(yield* status(read, cors("oc://renderer"))).toBe(200)
    expect(yield* status(read, cors("http://localhost:3000"))).toBe(200)
    expect(yield* status(read, cors("https://example.com"))).toBe(403)
    expect(yield* status("/api/path", cors("null"), "POST")).toBe(403)
    expect(
      yield* status(
        "/api/path",
        { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", origin: "https://example.com" },
        "POST",
      ),
    ).toBe(403)
    expect(
      yield* status(read, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "video" }),
    ).toBe(200)

    // Pairing links and artifact pages are opened from elsewhere on purpose.
    expect(yield* status("/auth/connect/expired", { ...navigate("cross-site"), accept: "text/html" })).toBe(401)
    const artifact = new URL("/api/experimental/artifacts/art_missing/view/", server.base)
    artifact.searchParams.set("location[directory]", tmp.path)
    const opened = yield* Effect.promise(() =>
      fetch(artifact, { headers: { ...server.headers, ...navigate("cross-site") } }).then((response) =>
        response.json(),
      ),
    )
    expect(opened.message).not.toBe("Cross-site requests to the API are not allowed")
  }),
)

test("RequestSite rejects duplicate slashes, case/percent-encoding variants, and traversal into artifact views without throwing", () => {
  const crossSiteNav = {
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  }
  const check = (url: string, headers: Record<string, string> = crossSiteNav) =>
    RequestSite.rejected({ url, headers } as unknown as HttpServerRequest.HttpServerRequest)

  expect(check("//api/experimental/machine/file/read")).toBe(true)
  expect(check("///api//path")).toBe(true)
  expect(check("/API/path")).toBe(true)
  expect(check("/%61pi/path")).toBe(true)
  expect(check("/api;foo=1")).toBe(true)
  expect(check("/api/fs/read/../../../api/experimental/artifacts/art_1/view/")).toBe(true)
  expect(check("//a:b/api/info")).toBe(false)
  expect(check("/api/experimental/artifacts/art_1/view/")).toBe(false)
})

it.live("isolates the Coda API from web previews while retaining the desktop and native clients", () =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = { client: process.env.CODA_CLIENT, dev: process.env.CODA_DESKTOP_DEV }
        process.env.CODA_CLIENT = "coda"
        process.env.CODA_DESKTOP_DEV = "1"
        return previous
      }),
      (previous) =>
        Effect.sync(() => {
          if (previous.client === undefined) delete process.env.CODA_CLIENT
          else process.env.CODA_CLIENT = previous.client
          if (previous.dev === undefined) delete process.env.CODA_DESKTOP_DEV
          else process.env.CODA_DESKTOP_DEV = previous.dev
        }),
    )
    const tmp = yield* tmpdirScoped()
    const server = yield* startServer(tmp.path)
    const info = (headers: Record<string, string>) =>
      Effect.promise(() =>
        fetch(new URL("/api/info", server.base), { headers: { ...server.headers, ...headers } }).then((r) => r.status),
      )
    expect(yield* info({})).toBe(200)
    expect(yield* info({ origin: "tauri://localhost", "sec-fetch-site": "cross-site" })).toBe(200)
    expect(yield* info({ origin: "http://localhost:1420" })).toBe(200)
    expect(yield* info({ origin: "http://localhost:5173" })).toBe(403)
    expect(yield* info({ origin: "null" })).toBe(403)
    expect(yield* info({ "sec-fetch-site": "same-site" })).toBe(403)
    expect(yield* info({ host: "preview.example", origin: "http://preview.example" })).toBe(403)
  }),
)
