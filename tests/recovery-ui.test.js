import { fireEvent, render, screen, waitFor } from "@testing-library/vue";
import { flushPromises } from "@vue/test-utils";
import { defineComponent } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "../src/App.vue";
import { ApiError, api } from "../src/api.js";
import RecoveryLink from "../src/components/jobs/RecoveryLink.vue";
import { useJobSession } from "../src/composables/useJobSession.js";
import { serializeRecoveryHash } from "../src/jobStore.js";

const credential = {
  jobId: "0123456789abcdef0123456789abcdef",
  accessToken: "a".repeat(43),
  expiresAt: "2099-01-01T00:00:00Z",
};
const nextCredential = {
  jobId: "fedcba9876543210fedcba9876543210",
  accessToken: "z".repeat(43),
  expiresAt: "2099-01-01T00:00:00Z",
};
const configured = api.configured;

afterEach(() => {
  vi.useRealTimers();
  api.configured = configured;
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

function openRecovery(value) {
  window.history.replaceState(null, "", `/${serializeRecoveryHash(value)}`);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

function mountSession(client) {
  let state;
  openRecovery(credential);
  const view = render(
    defineComponent({
      setup() {
        state = useJobSession(client);
        return () => null;
      },
    }),
  );
  return { ...state, unmount: view.unmount };
}

describe("private job recovery links", () => {
  it("does not fetch completed results again just to record their expiry", async () => {
    vi.useFakeTimers();
    const client = {
      getJob: vi.fn().mockResolvedValue({ status: "completed", expires_at: credential.expiresAt }),
    };
    const session = mountSession(client);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.credential.value.expiresAt).toBe(credential.expiresAt);
    expect(client.getJob).toHaveBeenCalledOnce();
  });

  it.each([
    { job_id: nextCredential.jobId, status: "completed" },
    { job_id: credential.jobId, status: "unexpected" },
    {},
  ])("preserves the previous job when an invalid status is returned %j", async (done) => {
    vi.useFakeTimers();
    const running = { job_id: credential.jobId, status: "running" };
    const client = {
      getJob: vi.fn().mockResolvedValueOnce(running).mockResolvedValue(done),
      cancelJob: vi.fn().mockResolvedValue({ job: done }),
    };
    const session = mountSession(client);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(session.job.value).toEqual(running);
    expect(session.pollError.value).toBeTruthy();
    await session.cancel();
    expect(session.job.value).toEqual(running);
    expect(session.pollError.value).toBeTruthy();
  });

  it("discards a late cancellation if a different job was opened and the first reopened", async () => {
    vi.useFakeTimers();
    let finish;
    const client = {
      getJob: vi.fn().mockResolvedValue({ status: "running" }),
      cancelJob: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ),
    };
    const session = mountSession(client);
    const pending = session.cancel();
    openRecovery(nextCredential);
    openRecovery(credential);
    await flushPromises();
    finish({ job: { status: "cancelled" } });
    await pending;
    expect(session.job.value.status).toBe("running");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(client.getJob).toHaveBeenCalledTimes(4);
  });

  it("does not restart polling after a cancellation resolves past unmount", async () => {
    vi.useFakeTimers();
    let finish;
    const client = {
      getJob: vi.fn().mockResolvedValue({ status: "running" }),
      cancelJob: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ),
    };
    const session = mountSession(client);
    const pending = session.cancel();
    session.unmount();
    finish({ job: { status: "running", cancel_requested: true } });
    await pending;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.getJob).toHaveBeenCalledOnce();
  });

  it("shows a pending cancellation until the worker confirms it", async () => {
    vi.useFakeTimers();
    openRecovery(credential);
    const running = { status: "running", cancel_requested: true };
    vi.spyOn(api, "getJob")
      .mockResolvedValueOnce(running)
      .mockResolvedValue({ status: "cancelled", cancel_requested: true });
    render(App);
    await flushPromises();
    expect(screen.getByRole("button", { name: /cancelling/i })).toBeDisabled();
    expect(screen.getByRole("heading", { name: "Cancellation requested" })).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(screen.getByRole("heading", { name: "Analysis cancelled" })).toBeInTheDocument();
  });

  it("copies the fragment link and explains its bearer capability", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(RecoveryLink, { props: { credential } });

    const notice = screen.getByRole("complementary", { name: /private job recovery link/i });
    expect(notice).toHaveTextContent(/reopen this job until it expires/i);
    expect(notice).toHaveTextContent(/anyone with the full link can access/i);
    await fireEvent.click(screen.getByRole("button", { name: /copy recovery link/i }));

    expect(writeText).toHaveBeenCalledOnce();
    expect(new URL(writeText.mock.calls[0][0]).hash).toBe(serializeRecoveryHash(credential));
    expect(await screen.findByText(/keep the link private/i)).toBeInTheDocument();
  });

  it("resets copied state when the active job capability changes", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const view = render(RecoveryLink, { props: { credential } });
    await fireEvent.click(screen.getByRole("button", { name: /copy recovery link/i }));
    expect(await screen.findByRole("button", { name: /link copied/i })).toBeInTheDocument();

    await view.rerender({ credential: nextCredential });
    expect(screen.getByRole("button", { name: /copy recovery link/i })).toBeInTheDocument();
    expect(screen.queryByText(/keep the link private/i)).not.toBeInTheDocument();
  });

  it("ignores clipboard completion from the previous job capability", async () => {
    let finishCopy;
    const writeText = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishCopy = resolve;
        }),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const view = render(RecoveryLink, { props: { credential } });
    await fireEvent.click(screen.getByRole("button", { name: /copy recovery link/i }));
    await view.rerender({ credential: nextCredential });
    finishCopy();
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByRole("button", { name: /copy recovery link/i })).toBeInTheDocument();
    expect(screen.queryByText(/keep the link private/i)).not.toBeInTheDocument();
  });

  it("restores a job directly from a valid hash link", async () => {
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
    window.history.replaceState(null, "", `/${serializeRecoveryHash(credential)}`);
    vi.spyOn(api, "health").mockResolvedValue({ version: "1.0.0" });
    vi.spyOn(api, "config").mockResolvedValue({ api_version: "1.0.0" });
    vi.spyOn(api, "getJob").mockResolvedValue({ status: "queued", mode: "orientation" });

    render(App);
    const heading = await screen.findByRole("heading", { name: "Queued" });
    await waitFor(() =>
      expect(api.getJob).toHaveBeenCalledWith(
        credential.jobId,
        credential.accessToken,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect(heading).toBeInTheDocument();
    expect(window.location.hash).toBe(serializeRecoveryHash(credential));
    expect(screen.queryByText(/recovery file/i)).not.toBeInTheDocument();

    const historyLength = window.history.length;
    await fireEvent.click(screen.getByRole("link", { name: "References" }));
    expect(window.location.hash).toBe(serializeRecoveryHash(credential));
    expect(window.history.length).toBe(historyLength);
  });

  it("fails closed and removes a malformed recovery fragment", async () => {
    window.history.replaceState(null, "", "/#job=not-a-capability");
    vi.spyOn(api, "health").mockResolvedValue({ version: "1.0.0" });
    vi.spyOn(api, "config").mockResolvedValue({ api_version: "1.0.0" });
    const getJob = vi.spyOn(api, "getJob");

    render(App);
    expect(await screen.findByText(/recovery link is invalid/i)).toHaveAttribute("role", "alert");
    expect(window.location.hash).toBe("");
    expect(getJob).not.toHaveBeenCalled();
  });

  it("lets an unreachable job be left after saving its link without cancelling it", async () => {
    window.history.replaceState(null, "", `/${serializeRecoveryHash(credential)}`);
    vi.spyOn(api, "health").mockResolvedValue({ version: "1.0.0" });
    vi.spyOn(api, "config").mockResolvedValue({ api_version: "1.0.0" });
    vi.spyOn(api, "getJob").mockRejectedValue(
      new ApiError("Job status could not be refreshed.", 0, "network_error"),
    );
    const cancelJob = vi.spyOn(api, "cancelJob");
    render(App);

    expect(
      await screen.findByRole("heading", { name: "Job status unavailable" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Queued" })).not.toBeInTheDocument();
    const leave = screen.getByRole("button", { name: "Leave this job and start another" });
    expect(leave).toBeDisabled();
    expect(window.location.hash).toBe(serializeRecoveryHash(credential));
    await fireEvent.click(
      screen.getByRole("checkbox", { name: "I have saved the recovery link." }),
    );
    await fireEvent.click(leave);
    expect(window.location.hash).toBe("");
    expect(cancelJob).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("heading", { name: "Job status unavailable" }),
    ).not.toBeInTheDocument();
  });

  it("recovers current job status when the connection returns", async () => {
    window.history.replaceState(null, "", `/${serializeRecoveryHash(credential)}`);
    vi.spyOn(api, "health").mockResolvedValue({ version: "1.0.0" });
    vi.spyOn(api, "config").mockResolvedValue({ api_version: "1.0.0" });
    vi.spyOn(api, "getJob")
      .mockRejectedValueOnce(new ApiError("Job status could not be refreshed.", 0, "network_error"))
      .mockResolvedValue({ status: "cancelled", mode: "detection" });
    render(App);
    await screen.findByRole("heading", { name: "Job status unavailable" });
    window.dispatchEvent(new Event("online"));
    expect(await screen.findByRole("heading", { name: "Analysis cancelled" })).toBeInTheDocument();
    expect(window.location.hash).toBe(serializeRecoveryHash(credential));
    expect(screen.getByRole("button", { name: "Leave this job and start another" })).toBeEnabled();
  });

  it("rechecks service health when a previously connected job loses contact", async () => {
    api.configured = true;
    window.history.replaceState(null, "", `/${serializeRecoveryHash(credential)}`);
    vi.spyOn(api, "health")
      .mockResolvedValueOnce({ version: "1.0.0" })
      .mockRejectedValue(new TypeError("Failed to fetch"));
    vi.spyOn(api, "config").mockResolvedValue({ api_version: "1.0.0" });
    let loseConnection;
    vi.spyOn(api, "getJob").mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          loseConnection = reject;
        }),
    );
    render(App);
    await screen.findByText("Service ready", { exact: true });
    loseConnection(new ApiError("Job status could not be refreshed.", 0, "network_error"));
    expect(await screen.findByText("Service unavailable", { exact: true })).toBeInTheDocument();
    expect(window.location.hash).toBe(serializeRecoveryHash(credential));
  });

  it("does not let an older status response overwrite a confirmed cancellation", async () => {
    window.history.replaceState(null, "", `/${serializeRecoveryHash(credential)}`);
    let finishPoll;
    vi.spyOn(api, "getJob").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishPoll = resolve;
        }),
    );
    vi.spyOn(api, "cancelJob").mockResolvedValue({ job: { status: "cancelled" } });
    const Harness = defineComponent({
      setup: () => useJobSession(api),
      template: `<p data-testid="status">{{ job?.status }}</p><button @click="cancel">Cancel</button>`,
    });
    render(Harness);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("cancelled")).toBeInTheDocument();
    finishPoll({ status: "running" });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByTestId("status")).toHaveTextContent("cancelled");
  });

  it("scrubs a malformed recovery fragment introduced after boot", async () => {
    vi.spyOn(api, "health").mockResolvedValue({ version: "1.0.0" });
    vi.spyOn(api, "config").mockResolvedValue({ api_version: "1.0.0" });
    const getJob = vi.spyOn(api, "getJob");
    render(App);

    window.history.pushState(null, "", "/#job=not-a-capability");
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    expect(await screen.findByText(/recovery link is invalid/i)).toHaveAttribute("role", "alert");
    expect(window.location.hash).toBe("");
    expect(getJob).not.toHaveBeenCalled();
  });

  it("ignores stale cancellation results after switching recovery links", async () => {
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
    window.history.replaceState(null, "", `/${serializeRecoveryHash(credential)}`);
    vi.spyOn(api, "getJob").mockImplementation(async (jobId) => ({
      status: "running",
      marker: jobId === credential.jobId ? "job-a" : "job-b",
    }));
    let resolveFirstCancel;
    let resolveSecondCancel;
    const cancelJob = vi.spyOn(api, "cancelJob").mockImplementation(
      (jobId) =>
        new Promise((resolve) => {
          if (jobId === credential.jobId) resolveFirstCancel = resolve;
          else resolveSecondCancel = resolve;
        }),
    );
    const Harness = defineComponent({
      setup: () => useJobSession(api),
      template: `<p data-testid="job-marker">{{ job && job.marker }}</p><p data-testid="poll-error">{{ pollError }}</p><button type="button" :disabled="cancelling" @click="cancel">Cancel</button>`,
    });
    render(Harness);
    expect(await screen.findByText("job-a")).toBeInTheDocument();

    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    window.history.pushState(null, "", `/${serializeRecoveryHash(nextCredential)}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(await screen.findByText("job-b")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).not.toBeDisabled();

    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancelJob).toHaveBeenCalledTimes(2);
    resolveSecondCancel({ job: { status: "cancelled", marker: "job-b-cancelled" } });
    expect(await screen.findByText("job-b-cancelled")).toBeInTheDocument();
    resolveFirstCancel({ job: { status: "cancelled", marker: "stale-job-a" } });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByTestId("job-marker")).toHaveTextContent("job-b-cancelled");
    expect(screen.getByTestId("poll-error")).toBeEmptyDOMElement();
  });
});
