import publicApiContract from "./contracts/public-api-v1.json";

const DEFAULT_API_BASE = String(import.meta.env.VITE_API_BASE_URL || "").trim();
const PRIVATE_REQUEST_POLICY = Object.freeze({
  cache: "no-store",
  credentials: "omit",
  referrerPolicy: "no-referrer",
  redirect: "error",
});
const READ_TIMEOUT_MS = 15_000;
// Allow large uploads to finish before the proxy's 120-second upstream read window.
const SUBMIT_TIMEOUT_MS = 180_000;

export class ApiError extends Error {
  constructor(message, status = 0, code = "request_failed") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export function normalizeApiBase(value) {
  const base = String(value || "")
    .trim()
    .replace(/\/+$/, "");
  if (!base) return "";
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw new ApiError("The analysis API address is not a valid URL.", 0, "invalid_api_base");
  }
  // URL.hostname retains brackets around IPv6 literals in browsers and Node.
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (
    (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new ApiError("The analysis API must use HTTPS.", 0, "insecure_api_base");
  }
  return parsed.origin;
}

function createUrl(base, path) {
  const normalized = normalizeApiBase(base);
  if (!normalized) {
    throw new ApiError(
      "The site operator has not configured the analysis API.",
      0,
      "api_not_configured",
    );
  }
  return `${normalized}${path.startsWith("/") ? path : `/${path}`}`;
}

function contractPath(name, values = {}) {
  let path = publicApiContract.routes[name].path;
  for (const [key, value] of Object.entries(values)) {
    path = path.replace(`{${key}}`, encodeURIComponent(value));
  }
  if (path.includes("{")) {
    throw new ApiError("The analysis API route is incomplete.", 0, "invalid_api_route");
  }
  return path;
}

async function parseJsonResponse(response) {
  let payload = null;
  try {
    payload = await response.json();
  } catch (error) {
    // Keep cancellation and transport failures distinguishable from invalid JSON.
    if (error.name === "AbortError" || (response.ok && error instanceof TypeError)) throw error;
  }
  if (!response.ok) {
    const detail = payload?.detail;
    const message = typeof detail === "string" ? detail : detail?.message;
    throw new ApiError(
      message || `The analysis service returned status ${response.status}.`,
      response.status,
      detail?.code,
    );
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    !Object.keys(payload).length
  ) {
    throw new ApiError("The analysis service returned an invalid response.", 0, "invalid_response");
  }
  return payload;
}

function unconfirmedRequest(method, authenticated) {
  if (method === "POST") {
    return "The service did not confirm the submission. Your job may already have been queued. Check your connection before submitting again.";
  }
  if (method === "DELETE") {
    return "Cancellation could not be confirmed. The service is unreachable or did not respond. Keep your recovery link and retry. The job may still be running.";
  }
  if (authenticated) {
    return "Job status could not be refreshed. The analysis service is unreachable or took too long to respond. Your recovery link is still available.";
  }
  return "The analysis service is unreachable or took too long to respond.";
}

async function boundedResponse(response, maxBytes, message) {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    Number(response.headers.get("content-length")) > maxBytes
  ) {
    await response.body?.cancel();
    throw new ApiError(message);
  }
  if (!response.body) throw new ApiError("The requested file is empty.");
  // Keep the browser's native blob buffering for large archives. Also count
  // actual bytes when Content-Length is missing or describes compressed data.
  let bytes = 0;
  const stream = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new ApiError(message);
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(stream, {
    headers: { "Content-Type": response.headers.get("content-type") || "" },
  });
}

export function createApiClient(baseUrl = DEFAULT_API_BASE, fetchImpl = globalThis.fetch) {
  const endpoint = (path) => createUrl(baseUrl, path);
  const jobHeaders = (accessToken, extra = {}) => ({
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    ...extra,
  });

  async function jsonRequest(path, { signal, method = "GET", accessToken, body } = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      method === "POST" ? SUBMIT_TIMEOUT_MS : READ_TIMEOUT_MS,
    );
    const headers = accessToken ? jobHeaders(accessToken) : { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try {
      return await parseJsonResponse(
        await fetchImpl(endpoint(path), {
          ...PRIVATE_REQUEST_POLICY,
          method,
          headers,
          body,
          signal: controller.signal,
        }),
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timedOut || error instanceof TypeError) {
        throw new ApiError(
          unconfirmedRequest(method, Boolean(accessToken)),
          0,
          timedOut ? "request_timeout" : "network_error",
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  return {
    configured: Boolean(String(baseUrl || "").trim()),
    displayBase: String(baseUrl || "")
      .trim()
      .replace(/\/+$/, ""),

    async catalogSummary({ signal } = {}) {
      return jsonRequest(contractPath("catalog_summary"), { signal });
    },

    async catalogPage(entity, filters = {}, { signal } = {}) {
      const routes = {
        assemblies: "catalog_assemblies",
        arrays: "catalog_arrays",
        repeats: "catalog_repeats",
        spacers: "catalog_spacers",
        cas_genes: "catalog_cas_genes",
        cas_systems: "catalog_cas_systems",
      };
      if (!routes[entity])
        throw new ApiError("Unknown database record type.", 0, "invalid_catalog_entity");
      const query = new URLSearchParams();
      for (const key of ["q", "assembly_accession", "array_id", "cursor", "limit", "match"]) {
        if (filters[key] !== undefined && filters[key] !== null && filters[key] !== "") {
          query.set(key, String(filters[key]));
        }
      }
      return jsonRequest(`${contractPath(routes[entity])}?${query}`, { signal });
    },

    async catalogArray(arrayId, { signal } = {}) {
      return jsonRequest(contractPath("catalog_array", { array_id: arrayId }), { signal });
    },

    async health({ signal } = {}) {
      return jsonRequest(contractPath("health"), { signal });
    },

    async config({ signal } = {}) {
      return jsonRequest(contractPath("config"), { signal });
    },

    async submit(payload, { signal } = {}) {
      return jsonRequest(contractPath("submit_job"), {
        method: publicApiContract.routes.submit_job.method,
        body: JSON.stringify(payload),
        signal,
      });
    },

    async getJob(jobId, accessToken, { signal } = {}) {
      return jsonRequest(contractPath("job_status", { job_id: jobId }), { accessToken, signal });
    },

    async cancelJob(jobId, accessToken, { signal } = {}) {
      return jsonRequest(contractPath("cancel_job", { job_id: jobId }), {
        accessToken,
        method: publicApiContract.routes.cancel_job.method,
        signal,
      });
    },

    async downloadBundle(jobId, accessToken, { signal } = {}) {
      const response = await fetchImpl(endpoint(contractPath("result_bundle", { job_id: jobId })), {
        ...PRIVATE_REQUEST_POLICY,
        headers: jobHeaders(accessToken, { Accept: "application/zip, application/octet-stream" }),
        signal,
      });
      if (!response.ok) return parseJsonResponse(response);
      return response.blob();
    },

    async downloadArtifact(jobId, artifactId, accessToken, { signal, maxBytes } = {}) {
      const response = await fetchImpl(
        endpoint(contractPath("artifact", { job_id: jobId, artifact_id: artifactId })),
        {
          ...PRIVATE_REQUEST_POLICY,
          headers: jobHeaders(accessToken, { Accept: "application/octet-stream" }),
          signal,
        },
      );
      if (!response.ok) return parseJsonResponse(response);
      if (maxBytes === undefined) return response.blob();
      const bounded = await boundedResponse(
        response,
        maxBytes,
        "The download exceeds its expected size.",
      );
      return bounded.blob();
    },

    async readSequenceArtifact(
      jobId,
      artifactId,
      accessToken,
      { signal, maxBytes = 20_000_000 } = {},
    ) {
      const response = await fetchImpl(
        endpoint(contractPath("artifact", { job_id: jobId, artifact_id: artifactId })),
        {
          ...PRIVATE_REQUEST_POLICY,
          headers: jobHeaders(accessToken),
          signal,
        },
      );
      if (!response.ok) return parseJsonResponse(response);
      const bounded = await boundedResponse(
        response,
        Math.min(maxBytes, 20_000_000),
        "This sequence file exceeds the input byte limit.",
      );
      return new TextDecoder("utf-8", { fatal: true }).decode(await bounded.arrayBuffer());
    },
  };
}

export const api = createApiClient();
