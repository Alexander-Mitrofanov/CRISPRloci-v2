import { onScopeDispose, ref } from "vue";
import { readableBytes } from "../../utils/formatting.js";

export function useTextFile(props, emit, { fastq = false } = {}) {
  const fileError = ref("");
  let revision = 0;
  onScopeDispose(() => {
    revision++;
  });

  function updateSequence(value) {
    revision++;
    emit("file-pending", false);
    emit("update:sequence", value);
    emit("update:filename", fastq ? "pasted-reads.fastq" : "pasted-input.fasta");
    fileError.value = "";
  }

  async function onFile(event) {
    const [file] = event.target.files || [];
    event.target.value = "";
    if (!file) return;
    const current = ++revision;
    fileError.value = "";
    emit("file-pending", true);
    try {
      // Reject oversized files before buffering. The form separately checks
      // the exact serialized request, including JSON escaping and options.
      const requestLimit = props.maxRequestBytes || 20_000_000;
      const limit = fastq ? Math.min(20_000_000, requestLimit) : requestLimit;
      if (file.size > limit) {
        fileError.value = `The selected file is ${readableBytes(file.size)}. The upload limit is ${readableBytes(limit)}.`;
        return;
      }
      if (fastq && /\.(?:gz|bz2|xz|zip)$/i.test(file.name)) {
        fileError.value = "Upload an uncompressed plain-text FASTQ file.";
        return;
      }
      const text = await file.text();
      if (current !== revision) return;
      emit("update:sequence", text);
      emit("update:filename", file.name);
    } catch {
      if (current === revision)
        fileError.value = "The selected file could not be read as plain text.";
    } finally {
      if (current === revision) emit("file-pending", false);
    }
  }

  return { fileError, onFile, updateSequence };
}
