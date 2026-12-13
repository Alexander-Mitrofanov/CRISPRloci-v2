import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { fireEvent, render, screen, waitFor } from "@testing-library/vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "../src/App.vue";
import { api } from "../src/api.js";
import snapshot from "../public/example-result.json";
import { EXAMPLE_FASTA_PATH, exampleAssetsFor } from "../src/example.js";

const exampleFasta = readFileSync(resolve("public", EXAMPLE_FASTA_PATH), "utf8");
const job = { job_id: "0123456789abcdef0123456789abcdef", status: "queued", mode: "detection" };
const token = "a".repeat(43);
const configured = api.configured;

beforeEach(() => {
  api.configured = true;
  vi.spyOn(api, "health").mockResolvedValue({ version: "2.1.0" });
  vi.spyOn(api, "config").mockResolvedValue({ api_version: "v1" });
  vi.spyOn(api, "submit").mockResolvedValue({ job, access_token: token });
  vi.spyOn(api, "getJob").mockResolvedValue(job);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) =>
      String(url).endsWith(exampleAssetsFor("orientation").input)
        ? { ok: true, text: async () => exampleFasta }
        : { ok: true, text: async () => JSON.stringify(snapshot) },
    ),
  );
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  api.configured = configured;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

async function openExample() {
  render(App);
  await fireEvent.click(screen.getByRole("link", { name: "Orientation-aware evolution" }));
  await fireEvent.click(screen.getByRole("button", { name: "Load example" }));
  await fireEvent.click(await screen.findByRole("button", { name: "View precomputed result" }));
  await screen.findByRole("heading", { name: "Orientation-aware evolution results" });
}

describe("navigation from an existing example session", () => {
  it("replaces an example with the job selected by a recovery fragment", async () => {
    await openExample();
    window.history.pushState(null, "", `/#job=${job.job_id}.${token}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(await screen.findByRole("heading", { name: "Queued" })).toBeInTheDocument();
    expect(screen.queryByText(/Precomputed example result ready/)).not.toBeInTheDocument();
  });

  it("keeps a fresh submission credential when the browser clock is ahead", async () => {
    api.submit.mockResolvedValueOnce({
      job: { ...job, expires_at: "2030-01-02T00:00:00Z" },
      access_token: token,
    });
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-03T00:00:00Z"));
    render(App);
    await fireEvent.click(screen.getByRole("link", { name: "Detect arrays" }));
    await fireEvent.update(screen.getByRole("textbox"), ">a\nACGT\n");
    await fireEvent.click(screen.getByRole("button", { name: "Compute", exact: true }));
    expect(window.location.hash).toBe(`#job=${job.job_id}.${token}`);
    expect(api.getJob).toHaveBeenCalledOnce();
  });

  it("keeps a single submission in flight across cached method forms", async () => {
    let finish;
    api.submit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(App);
    await fireEvent.click(screen.getByRole("link", { name: "Detect arrays" }));
    await fireEvent.update(screen.getByRole("textbox"), ">a\nACGT\n");
    await fireEvent.click(screen.getByRole("button", { name: "Compute", exact: true }));
    await fireEvent.click(screen.getByRole("link", { name: "Methods" }));
    await fireEvent.click(screen.getByRole("link", { name: "Orientation-aware evolution" }));
    await fireEvent.update(screen.getByRole("textbox"), ">a\nACGT\n>b\nACGA\n");
    const compute = screen.getByRole("button", { name: "Compute", exact: true });
    expect(compute).toBeDisabled();
    await fireEvent.submit(compute.closest("form"));
    expect(api.submit).toHaveBeenCalledOnce();
    finish({ job, access_token: token });
    expect(await screen.findByRole("heading", { name: "Queued" })).toBeInTheDocument();
    expect(window.location.hash).toBe(`#job=${job.job_id}.${token}`);
  });

  it("opens a newly submitted job and preserves its recovery fragment", async () => {
    await openExample();
    await fireEvent.click(screen.getByRole("link", { name: "Methods" }));
    await fireEvent.click(screen.getByRole("link", { name: "Detect arrays" }));
    await fireEvent.update(screen.getByRole("textbox"), ">a\nACGT\n");
    const historyLength = window.history.length;
    await fireEvent.click(screen.getByRole("button", { name: "Compute", exact: true }));

    expect(await screen.findByRole("heading", { name: "Queued" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel job" })).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Orientation-aware evolution results" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /contigs/i })).not.toBeInTheDocument();
    expect(window.location.hash).toBe(`#job=${job.job_id}.${token}`);
    expect(window.history.length).toBe(historyLength);
    await waitFor(() => expect(api.submit).toHaveBeenCalledOnce());
  });

  it("can view the same prepared example again without reloading it", async () => {
    await openExample();
    await fireEvent.click(screen.getByRole("link", { name: "Methods" }));
    await fireEvent.click(screen.getByRole("link", { name: "Orientation-aware evolution" }));
    const historyLength = window.history.length;
    await fireEvent.click(screen.getByRole("button", { name: "View precomputed result" }));

    expect(
      await screen.findByRole("heading", { name: "Orientation-aware evolution results" }),
    ).toBeInTheDocument();
    expect(api.submit).not.toHaveBeenCalled();
    expect(window.history.length).toBe(historyLength);
  });
});
