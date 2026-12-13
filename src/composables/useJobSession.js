import { onBeforeUnmount, ref, watch } from "vue";

import { api } from "../api.js";
import contract from "../contracts/public-api-v1.json";
import {
  isRecoveryHash,
  installRecoverySectionNavigation,
  normalizeJobCredential,
  readBrowserRecovery,
  replaceBrowserRecovery,
} from "../features/recovery/index.js";
import { TERMINAL_STATUSES } from "../science.js";
import { revealSection } from "../utils/dom.js";

export function useJobSession(client = api, browser = window) {
  const recovered = readBrowserRecovery(browser);
  const credential = ref(recovered.credential);
  const job = ref(null);
  const exampleSnapshot = ref(null);
  const pollError = ref(recovered.error);
  const cancelling = ref(false);
  let cancelController;
  let pollTimer;
  let pollController;
  let revealTimer;

  function stopPolling() {
    window.clearTimeout(pollTimer);
    pollController?.abort();
    pollController = undefined;
  }

  function stopCancellation() {
    cancelController?.abort();
    cancelController = undefined;
    cancelling.value = false;
  }

  function recordStatus(current, latest) {
    if (
      !(
        contract.enums.job_statuses.includes(latest?.status) ||
        TERMINAL_STATUSES.has(latest?.status)
      ) ||
      (latest.job_id !== undefined && latest.job_id !== current.jobId)
    ) {
      throw new Error("The service returned an invalid job status. We will retry automatically.");
    }
    if (latest.expires_at && latest.expires_at !== current.expiresAt) {
      // The server decides expiry. A clock ahead of the server must not reject
      // an accessible result, and metadata changes must not restart polling.
      current.expiresAt = normalizeJobCredential(
        { ...current, expiresAt: latest.expires_at },
        0,
      ).expiresAt;
    }
    job.value = latest;
    pollError.value = "";
  }

  async function poll() {
    const current = credential.value;
    if (!current) return;
    const request = new AbortController();
    pollController = request;
    try {
      const latest = await client.getJob(current.jobId, current.accessToken, {
        signal: request.signal,
      });
      if (request.signal.aborted || credential.value !== current) return;
      recordStatus(current, latest);
      if (!TERMINAL_STATUSES.has(latest.status)) pollTimer = window.setTimeout(poll, 2_500);
    } catch (error) {
      if (request.signal.aborted || credential.value !== current) return;
      if ([401, 403, 404, 410].includes(error.status)) {
        credential.value = null;
        job.value = null;
      }
      pollError.value = error.message || "Job status could not be refreshed.";
      if (![401, 403, 404, 410].includes(error.status)) pollTimer = window.setTimeout(poll, 5_000);
    } finally {
      if (pollController === request) pollController = undefined;
    }
  }

  function refresh() {
    if (cancelling.value) return;
    stopPolling();
    if (credential.value) void poll();
  }

  function retryWhenAvailable() {
    if (pollError.value && credential.value) refresh();
  }

  browser.addEventListener("online", retryWhenAvailable);
  browser.addEventListener("focus", retryWhenAvailable);

  watch(
    credential,
    (next) => {
      stopPolling();
      stopCancellation();
      replaceBrowserRecovery(next, browser);
      if (next) void poll();
    },
    { flush: "sync", immediate: true },
  );

  function onHashChange() {
    if (isRecoveryHash(browser.location.hash)) {
      const next = readBrowserRecovery(browser);
      if (next.credential) {
        exampleSnapshot.value = null;
        if (sameJobCapability(credential.value, next.credential)) return;
        credential.value = next.credential;
        job.value = null;
        pollError.value = "";
      } else {
        credential.value = null;
        job.value = null;
        pollError.value = next.error;
        replaceBrowserRecovery(null, browser);
      }
      return;
    }
    if (credential.value) replaceBrowserRecovery(credential.value, browser);
  }

  browser.addEventListener("hashchange", onHashChange);
  const removeRecoveryNavigation = installRecoverySectionNavigation(
    () => Boolean(credential.value),
    browser,
  );

  function onSubmitted(nextCredential, initialJob) {
    exampleSnapshot.value = null;
    credential.value = nextCredential;
    job.value = initialJob;
    pollError.value = "";
    window.clearTimeout(revealTimer);
    revealTimer = window.setTimeout(() => revealSection("job-status", "#job-heading"), 50);
  }

  function onExampleLoaded(snapshot) {
    if (credential.value) return;
    exampleSnapshot.value = snapshot;
    window.clearTimeout(revealTimer);
    if (snapshot)
      revealTimer = window.setTimeout(
        () => revealSection("example-result", "#results-heading"),
        50,
      );
  }

  async function cancel() {
    const current = credential.value;
    if (
      !current ||
      cancelController ||
      job.value?.cancel_requested ||
      TERMINAL_STATUSES.has(job.value?.status)
    )
      return;
    const request = new AbortController();
    cancelController = request;
    cancelling.value = true;
    stopPolling();
    pollError.value = "";
    try {
      const response = await client.cancelJob(current.jobId, current.accessToken, {
        signal: request.signal,
      });
      if (request.signal.aborted) return;
      recordStatus(current, response?.job || response);
    } catch (error) {
      if (request.signal.aborted) return;
      pollError.value = error.message || "The cancellation request failed.";
    } finally {
      if (cancelController === request) {
        cancelController = undefined;
        cancelling.value = false;
        if (!TERMINAL_STATUSES.has(job.value?.status)) pollTimer = window.setTimeout(poll, 2_500);
      }
    }
  }

  function forget() {
    window.clearTimeout(revealTimer);
    credential.value = null;
    job.value = null;
    pollError.value = "";
  }

  onBeforeUnmount(() => {
    window.clearTimeout(revealTimer);
    stopPolling();
    stopCancellation();
    browser.removeEventListener("hashchange", onHashChange);
    browser.removeEventListener("online", retryWhenAvailable);
    browser.removeEventListener("focus", retryWhenAvailable);
    removeRecoveryNavigation();
  });
  return {
    credential,
    job,
    exampleSnapshot,
    pollError,
    cancelling,
    onSubmitted,
    onExampleLoaded,
    cancel,
    refresh,
    forget,
  };
}

function sameJobCapability(left, right) {
  return Boolean(
    left && right && left.jobId === right.jobId && left.accessToken === right.accessToken,
  );
}
