import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, createApiClient, normalizeApiBase } from "../src/api.js";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => vi.useRealTimers());

describe("API client", () => {
  it("enforces the registered artifact size even without Content-Length", async () => {
    const client = createApiClient(
      "https://analysis.example.org",
      async () => new Response("tree"),
    );
    await expect(client.downloadArtifact("job", "id", "token", { maxBytes: 3 })).rejects.toThrow(
      /size/i,
    );
    const exact = await client.downloadArtifact("job", "id", "token", { maxBytes: 4 });
    expect(await exact.text()).toBe("tree");
  });

  it.each(["<html>offline</html>", "null", "[]", "{}", ""])(
    "rejects a successful response with invalid API content %j",
    async (body) => {
      const client = createApiClient(
        "https://analysis.example.org",
        async () => new Response(body),
      );
      await expect(client.health()).rejects.toMatchObject({ code: "invalid_response" });
      await expect(client.getJob("job-1", "token")).rejects.toMatchObject({
        code: "invalid_response",
      });
    },
  );

  it("keeps the HTTP status when the proxy returns an HTML error page", async () => {
    const fetcher = async () => new Response("<html>outage</html>", { status: 503 });
    const client = createApiClient("https://analysis.example.org", fetcher);
    await expect(client.config()).rejects.toMatchObject({
      status: 503,
      message: "The analysis service returned status 503.",
    });
  });

  it.each(["health", "config", "cancelJob"])(
    "applies the %s request deadline while reading the body",
    async (method) => {
      vi.useFakeTimers();
      const fetcher = async (_url, { signal }) => ({
        ok: true,
        json: () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      });
      const client = createApiClient("https://analysis.example.org", fetcher);
      const request = method === "cancelJob" ? client.cancelJob("job", "token") : client[method]();
      const pending = expect(request).rejects.toMatchObject({ code: "request_timeout" });
      await vi.advanceTimersByTimeAsync(15_000);
      await pending;
    },
  );

  it("releases a stalled submission without automatically submitting again", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    const client = createApiClient("https://analysis.example.org", fetcher);
    const pending = expect(client.submit({})).rejects.toMatchObject({
      code: "request_timeout",
      message: expect.stringContaining("may already have been queued"),
    });
    await vi.advanceTimersByTimeAsync(180_000);
    await pending;
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("reads sequence artifacts with bounded bytes and header-only authentication", async () => {
    const fetchMock = vi.fn(async () => new Response('{"records":[]}'));
    const client = createApiClient("https://analysis.example.org", fetchMock);
    expect(
      await client.readSequenceArtifact("job", "port", "private-token", { maxBytes: 100 }),
    ).toBe('{"records":[]}');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).not.toContain("private-token");
    expect(options).toMatchObject({
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { Authorization: "Bearer private-token" },
    });
    await expect(
      client.readSequenceArtifact("job", "port", "private-token", { maxBytes: 3 }),
    ).rejects.toThrow(/byte limit/);
  });

  it("rejects a declared oversized sequence file before reading it", async () => {
    const cancel = vi.fn();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      headers: new Headers({ "content-length": "20000001" }),
      body: { cancel },
    }));
    const client = createApiClient("https://analysis.example.org", fetchMock);
    await expect(client.readSequenceArtifact("job", "port", "token")).rejects.toThrow(/byte limit/);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("requires HTTPS except on a local development host", () => {
    expect(normalizeApiBase("https://analysis.example.org/")).toBe("https://analysis.example.org");
    expect(normalizeApiBase("http://localhost:8080")).toBe("http://localhost:8080");
    expect(normalizeApiBase("http://[::1]:8080")).toBe("http://[::1]:8080");
    expect(() => normalizeApiBase("http://analysis.example.org")).toThrow(ApiError);
    expect(() => normalizeApiBase("https://user@example.org")).toThrow(ApiError);
    expect(() => normalizeApiBase("https://analysis.example.org/api")).toThrow(ApiError);
    expect(() => normalizeApiBase("https://analysis.example.org?x=1")).toThrow(ApiError);
    expect(() => normalizeApiBase("https://analysis.example.org:bad")).toThrow(ApiError);
  });

  it("submits JSON without placing a job token in the request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ job_id: "abc", access_token: "secret" }, 202));
    const client = createApiClient("https://analysis.example.org", fetchMock);
    const payload = { sequence: ">a\nACGT\n", mode: "detection" };

    await client.submit(payload);

    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe("https://analysis.example.org/api/v1/jobs");
    expect(request.method).toBe("POST");
    expect(request.headers.Authorization).toBeUndefined();
    expect(JSON.parse(request.body)).toEqual(payload);
  });

  it("authenticates job polling with a Bearer header and never a URL token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: "job-1", status: "queued" }));
    const client = createApiClient("https://analysis.example.org", fetchMock);

    await client.getJob("job/one", "private-token");

    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe("https://analysis.example.org/api/v1/jobs/job%2Fone");
    expect(url).not.toContain("private-token");
    expect(request.headers.Authorization).toBe("Bearer private-token");
  });

  it("authenticates cancellation with the same credential", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: "job-1", status: "cancelled" }));
    const client = createApiClient("https://analysis.example.org", fetchMock);

    await client.cancelJob("job-1", "private-token");

    const [, request] = fetchMock.mock.calls[0];
    expect(request.method).toBe("DELETE");
    expect(request.headers.Authorization).toBe("Bearer private-token");
  });

  it("explains an unconfirmed cancellation without exposing the browser network error", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError("NetworkError when attempting to fetch resource."));
    const client = createApiClient("https://analysis.example.org", fetchMock);
    await expect(client.cancelJob("job-1", "private-token")).rejects.toMatchObject({
      code: "network_error",
      message: expect.stringContaining("Cancellation could not be confirmed"),
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("times out a hung cancellation so it can be retried", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    const client = createApiClient("https://analysis.example.org", fetchMock);
    const pending = expect(client.cancelJob("job-1", "private-token")).rejects.toMatchObject({
      code: "request_timeout",
      message: expect.stringContaining("may still be running"),
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("preserves caller cancellation instead of reporting a network outage", async () => {
    const fetchMock = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    const controller = new AbortController();
    const client = createApiClient("https://analysis.example.org", fetchMock);
    const pending = expect(
      client.getJob("job-1", "private-token", { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await pending;
  });

  it("downloads artifacts as authenticated blobs without token-bearing links", async () => {
    const blob = new Blob(["tree"], { type: "text/plain" });
    const fetchMock = vi.fn().mockResolvedValue(new Response(blob));
    const client = createApiClient("https://analysis.example.org", fetchMock);

    const result = await client.downloadArtifact("job-1", "tree.nwk", "private-token");

    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe("https://analysis.example.org/api/v1/jobs/job-1/artifacts/tree.nwk");
    expect(url).not.toContain("private-token");
    expect(request.headers.Authorization).toBe("Bearer private-token");
    expect(result).toBeInstanceOf(Blob);
  });

  it("omits ambient cookies and cache state from every service request", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    const client = createApiClient("https://analysis.example.org", fetchMock);

    await client.health();
    await client.config();
    await client.submit({ sequence: ">a\nACGT\n", mode: "detection" });
    await client.getJob("a".repeat(32), "private-token");
    await client.cancelJob("a".repeat(32), "private-token");
    await client.downloadBundle("a".repeat(32), "private-token");
    await client.downloadArtifact("a".repeat(32), "b".repeat(24), "private-token");

    expect(fetchMock).toHaveBeenCalledTimes(7);
    for (const [, request] of fetchMock.mock.calls) {
      expect(request).toMatchObject({
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
      });
    }
  });
});
