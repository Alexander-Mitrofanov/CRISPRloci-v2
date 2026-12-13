import { validAssociationGrouping } from "./association.js";
import { computed, inject, onScopeDispose, provide, ref } from "vue";

import { ApiError, api } from "../../api.js";
import {
  exampleAssetsFor,
  exampleSubmissionMatches,
  readExampleResponse,
  validateExampleInput,
} from "../../example.js";
import { inspectSequenceInput } from "./sequenceInput.js";
import { normalizeJobCredential } from "../../jobStore.js";
import { ANALYSIS_MODES, DEFAULT_CATEGORY_POLICY, analysisModeAvailable } from "../../science.js";
import { buildSubmission } from "../../submission.js";
import { toolOptionCount, toolOptionErrors, toolsForMode } from "../../toolOptions.js";

const INITIAL_OPTIONS = Object.freeze({
  categoryPolicy: DEFAULT_CATEGORY_POLICY,
  spacerEditDistance: 1,
  biasCorrection: true,
  tracrModelType: "II",
  leaderFlankLength: 500,
  molecule: "DNA",
  associationGrouping: "",
  viralMaxMismatches: 2,
  toolOptions: {},
});

const submissionKey = Symbol("submission");

// Keep the lock and the one-time credential recipient alive across cached
// method changes, including eviction of the form that initiated the request.
export function provideSubmissionSession(submitted) {
  const session = { pending: ref(false), submitted };
  provide(submissionKey, session);
  onScopeDispose(() => {
    session.submitted = null;
  });
}

export function useAnalysisForm(props, emit, client = api, fetcher = globalThis.fetch) {
  const session = inject(submissionKey, {
    pending: ref(false),
    submitted: (...args) => emit("submitted", ...args),
  });
  const mode = ref(props.initialMode || "loci");
  const sequence = ref(props.initialInput?.sequence || "");
  const filename = ref(props.initialInput?.filename || "input.fasta");
  const options = ref({ ...INITIAL_OPTIONS, molecule: props.initialInput?.molecule || "DNA" });
  const submitting = ref(false);
  const loadingExample = ref(false);
  const readingFile = ref(false);
  const error = ref("");
  const preparedExample = ref(null);
  const preparedExampleSequence = ref("");
  let exampleController;
  onScopeDispose(() => exampleController?.abort());

  const molecule = computed(() =>
    ["repeats", "rna_family"].includes(mode.value) ? options.value.molecule : "DNA",
  );
  const hasExample = computed(() => Boolean(exampleAssetsFor(mode.value, options.value)));
  const inputLimits = computed(() =>
    mode.value === "metagenomic"
      ? { ...props.limits, maxRecords: 100_000, maxRecordBases: 500 }
      : ["locus_compare", "rna_family"].includes(mode.value)
        ? {
            ...props.limits,
            maxRecords: Math.min(
              props.limits.maxRecords || 50,
              mode.value === "locus_compare" ? 8 : 50,
            ),
            maxRecordBases: Math.min(
              props.limits.maxRecordBases || 50000,
              mode.value === "locus_compare" ? 50000 : 500,
            ),
          }
        : ["prophage_context", "insertion_context", "defense_context"].includes(mode.value)
          ? {
              ...props.limits,
              maxRecords: Math.min(props.limits.maxRecords || 20, 20),
              maxBases: Math.min(props.limits.maxBases || 2_000_000, 2_000_000),
              maxRecordBases: Math.min(props.limits.maxRecordBases || 2_000_000, 2_000_000),
            }
          : mode.value === "viral_search"
            ? { ...props.limits, maxRecordBases: Math.min(props.limits.maxRecordBases || 80, 80) }
            : ["repeats", "repeat_map", "repeat_type", "spacer_association"].includes(mode.value)
              ? {
                  ...props.limits,
                  maxRecords: Math.min(
                    props.limits.maxRecords || 1000,
                    mode.value === "repeat_map" ? 100 : 1000,
                  ),
                  maxRecordBases: Math.min(props.limits.maxRecordBases || 200, 200),
                }
              : mode.value === "protospacer"
                ? {
                    ...props.limits,
                    maxBases: Math.min(props.limits.maxBases || 5_000_000, 5_000_000),
                    maxRecordBases: Math.min(props.limits.maxRecordBases || 5_000_000, 5_000_000),
                  }
                : mode.value === "repeat_context"
                  ? { ...props.limits, maxRecords: Math.min(props.limits.maxRecords || 1000, 1000) }
                  : props.limits,
  );

  const inspection = computed(() =>
    inspectSequenceInput(sequence.value, {
      mode: mode.value,
      maxHeaderCharacters: props.limits.maxHeaderCharacters || 200,
      molecule: molecule.value,
    }),
  );
  const selectedMode = computed(() => ANALYSIS_MODES.find((item) => item.id === mode.value));
  const submission = computed(() =>
    buildSubmission({
      sequence: sequence.value,
      filename: filename.value,
      mode: mode.value,
      options: options.value,
    }),
  );
  const requestBytes = computed(
    () => new TextEncoder().encode(JSON.stringify(submission.value)).byteLength,
  );
  const precomputedPolicyMatches = computed(() => {
    const recorded = preparedExample.value?.job?.options;
    return Boolean(
      preparedExample.value &&
      sequence.value === preparedExampleSequence.value &&
      mode.value === preparedExample.value.job?.mode &&
      (preparedExample.value.schema.name === "crisprloci.web-example"
        ? exampleSubmissionMatches(preparedExample.value, submission.value)
        : toolOptionCount(mode.value, options.value.toolOptions) === 0 &&
          submission.value.category_policy === recorded?.category_policy &&
          submission.value.spacer_distance === recorded?.spacer_distance &&
          submission.value.bias_corrections === recorded?.bias_corrections_requested),
    );
  });
  const withinLimits = computed(
    () =>
      (!inputLimits.value.maxRecords ||
        inspection.value.recordCount <= inputLimits.value.maxRecords) &&
      (!inputLimits.value.maxBases || inspection.value.baseCount <= inputLimits.value.maxBases) &&
      (!inputLimits.value.maxRecordBases ||
        inspection.value.records.every(
          (record) => record.sequence.length <= inputLimits.value.maxRecordBases,
        )),
  );
  const withinRequest = computed(
    () => !props.limits.maxRequestBytes || requestBytes.value <= props.limits.maxRequestBytes,
  );
  const optionIssues = computed(() => {
    const errors = toolOptionErrors(mode.value, options.value.toolOptions);
    const issues = toolsForMode(mode.value, options.value.toolOptions).flatMap((tool) =>
      tool.flags
        .filter((field) => errors[tool.id]?.[field.flag])
        .map((field) => ({
          field: `tool-${tool.id}-${field.flag.replace(/^-+/, "")}`,
          message: `${field.label}: ${errors[tool.id][field.flag]}`,
        })),
    );
    if (
      ["loci", "leader"].includes(mode.value) &&
      !(
        Number.isInteger(options.value.leaderFlankLength) &&
        options.value.leaderFlankLength >= 1 &&
        options.value.leaderFlankLength <= 5000
      )
    ) {
      issues.push({
        field: "leader-flank-length",
        message: "Leader context window: enter a whole number from 1 to 5,000 nt.",
      });
    }
    return issues;
  });
  // Submission and visible readiness use this single list of blocking reasons.
  const validationIssues = computed(() => {
    const issues = [...optionIssues.value];
    if (readingFile.value) issues.push({ message: "Reading the selected file." });
    if (loadingExample.value) issues.push({ message: "Loading the example." });
    const inputIssue = (message) => issues.push({ field: "fasta-input", message });
    if (!inspection.value.valid) inputIssue(inspection.value.errors[0] || "Enter sequence input.");
    else {
      if (inspection.value.recordCount < selectedMode.value.minimumRecords)
        inputIssue(`Supply at least ${selectedMode.value.minimumRecords} input records.`);
      if (
        mode.value === "rna_family" &&
        (!inspection.value.records.every(
          (record) => record.sequence.length >= 30 && /^[ACGTU]+$/.test(record.sequence),
        ) ||
          new Set(inspection.value.records.map((record) => record.sequence.replaceAll("T", "U")))
            .size < 2)
      )
        inputIssue("Supply at least two distinct, unambiguous family sequences, 30–500 nt each.");
    }
    if (!precomputedPolicyMatches.value) {
      if (!withinLimits.value)
        inputIssue("Input exceeds the selected method’s record or sequence-length limit.");
      if (!withinRequest.value) inputIssue("Input and options exceed the upload limit.");
      if (props.service.state !== "online")
        issues.push({
          message:
            "The analysis service is unavailable. A matching precomputed example can still be viewed.",
        });
      else if (!analysisModeAvailable(mode.value, props.service))
        issues.push({ message: "This analysis is unavailable on the current service." });
    }
    if (
      mode.value === "spacer_association" &&
      (!validAssociationGrouping(sequence.value, options.value.associationGrouping) ||
        (options.value.associationGrouping === "per_record" && inspection.value.recordCount > 100))
    )
      issues.push({
        field: "association-grouping",
        message: "Choose a compatible spacer grouping with no more than 100 groups.",
      });
    if (props.hasActiveJob)
      issues.push({
        message: "Another job is open. Save its recovery link, then finish or leave it.",
      });
    else if (session.pending.value && !submitting.value)
      issues.push({
        message: "Wait for the current submission to finish before starting another.",
      });
    return issues;
  });
  const ready = computed(() => validationIssues.value.length === 0);

  async function loadExample() {
    const assets = exampleAssetsFor(mode.value, options.value);
    if (
      exampleController ||
      !assets ||
      props.hasActiveJob ||
      readingFile.value ||
      submitting.value ||
      props.initialInput
    )
      return;
    const draft = submission.value;
    const request = new AbortController();
    exampleController = request;
    const timer = setTimeout(() => request.abort(), 30_000);
    loadingExample.value = true;
    error.value = "";
    try {
      const [inputResponse, resultResponse] = await Promise.all([
        fetcher(`${import.meta.env.BASE_URL}${assets.input}`, {
          signal: request.signal,
          cache: "no-store",
          credentials: "omit",
          referrerPolicy: "no-referrer",
        }),
        fetcher(`${import.meta.env.BASE_URL}${assets.result}`, {
          signal: request.signal,
          cache: "no-store",
          credentials: "omit",
          referrerPolicy: "no-referrer",
        }),
      ]);
      if (!inputResponse.ok || !resultResponse.ok) {
        throw new Error("The example demonstration could not be loaded.");
      }
      const [exampleSequence, snapshotText] = await Promise.all([
        readExampleResponse(inputResponse),
        readExampleResponse(resultResponse),
      ]);
      const rawSnapshot = JSON.parse(snapshotText);
      const { snapshot } = await validateExampleInput(rawSnapshot, exampleSequence, {
        maxHeaderCharacters: props.limits.maxHeaderCharacters || 200,
      });
      if (request.signal.aborted || submission.value !== draft || props.hasActiveJob) return;
      if (snapshot.job.mode !== mode.value)
        throw new Error("The example result belongs to a different method.");
      const recorded = snapshot.example.submission_options || {};
      options.value = {
        ...INITIAL_OPTIONS,
        categoryPolicy: recorded.category_policy || INITIAL_OPTIONS.categoryPolicy,
        spacerEditDistance: recorded.spacer_distance ?? INITIAL_OPTIONS.spacerEditDistance,
        biasCorrection: recorded.bias_corrections ?? INITIAL_OPTIONS.biasCorrection,
        molecule: recorded.molecule || "DNA",
        tracrModelType: recorded.tracr_model_type || "II",
        leaderFlankLength: recorded.leader_flank_length ?? 500,
        viralMaxMismatches: recorded.viral_max_mismatches ?? 2,
        associationGrouping: recorded.association_grouping || "",
        toolOptions: recorded.tool_options || {},
      };
      sequence.value = exampleSequence;
      filename.value = snapshot.example.input.filename;
      preparedExample.value = snapshot;
      preparedExampleSequence.value = exampleSequence;
      emit("example-loaded", null);
    } catch (loadError) {
      if (submission.value === draft)
        error.value = request.signal.aborted
          ? "Loading the example timed out. Please try again."
          : loadError.message || "The example demonstration could not be loaded.";
    } finally {
      clearTimeout(timer);
      request.abort();
      exampleController = undefined;
      loadingExample.value = false;
    }
  }

  async function submit() {
    if (!ready.value || session.pending.value) return;
    session.pending.value = true;
    submitting.value = true;
    error.value = "";
    try {
      if (precomputedPolicyMatches.value) {
        const snapshot = preparedExample.value;
        const exampleSequence = sequence.value;
        await validateExampleInput(snapshot, exampleSequence, {
          maxHeaderCharacters: props.limits.maxHeaderCharacters || 200,
        });
        if (
          !precomputedPolicyMatches.value ||
          preparedExample.value !== snapshot ||
          sequence.value !== exampleSequence ||
          props.hasActiveJob
        )
          throw new Error("The example input or options changed. Review them before continuing.");
        emit("example-loaded", snapshot);
        return;
      }
      const response = await client.submit(submission.value);
      const submittedJob = response?.job || response;
      const jobId = response?.job_id || submittedJob?.job_id || submittedJob?.id;
      if (!jobId || !response?.access_token) {
        throw new ApiError("The service returned an incomplete job credential.");
      }
      // Only the server knows whether a newly accepted job has expired. Keep
      // its one-time credential even if the browser clock is ahead.
      const credential = normalizeJobCredential(
        {
          jobId,
          accessToken: response.access_token,
          expiresAt: response?.expires_at || submittedJob?.expires_at,
        },
        0,
      );
      session.submitted?.(credential, { ...submittedJob, mode: mode.value });
    } catch (submitError) {
      error.value = submitError.message || "The analysis could not be submitted.";
    } finally {
      session.pending.value = false;
      submitting.value = false;
    }
  }

  return {
    mode,
    molecule,
    inputLimits,
    sequence,
    filename,
    options,
    submitting,
    loadingExample,
    readingFile,
    hasExample,
    error,
    inspection,
    selectedMode,
    requestBytes,
    precomputedPolicyMatches,
    ready,
    optionIssues,
    validationIssues,
    loadExample,
    submit,
  };
}
