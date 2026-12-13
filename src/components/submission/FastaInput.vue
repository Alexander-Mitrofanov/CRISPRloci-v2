<script setup>
import { ref } from "vue";

import { readableBases } from "../../fasta.js";
import { useTextFile } from "../../features/submission/index.js";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps({
  sequence: { type: String, required: true },
  filename: { type: String, required: true },
  inspection: { type: Object, required: true },
  molecule: { type: String, default: "DNA" },
  repeatInput: Boolean,
  spacerInput: Boolean,
  arrayInput: Boolean,
  familyInput: Boolean,
  locusInput: Boolean,
  limits: { type: Object, default: () => ({}) },
  minimumRecords: { type: Number, default: 1 },
  loadingExample: Boolean,
  showExample: { type: Boolean, default: true },
  exampleDisabled: Boolean,
  maxRequestBytes: { type: Number, default: 0 },
});
const emit = defineEmits(["update:sequence", "update:filename", "load-example", "file-pending"]);
const fileInput = ref(null);
const { fileError, updateSequence, onFile } = useTextFile(props, emit);
</script>

<template>
  <div class="input-panel">
    <div
      id="example-entry"
      class="input-heading"
    >
      <div>
        <label for="fasta-input">{{
          arrayInput
            ? "Observed array JSON"
            : spacerInput
              ? "Spacer sequences"
              : repeatInput
                ? "Repeat sequences"
                : familyInput
                  ? "Homologous RNA-family sequences"
                  : locusInput
                    ? "Genomic neighborhoods"
                    : "Contigs or small genomes"
        }}</label>
        <p v-if="arrayInput">
          Upload arrays.json from detection. Each observed spacer counts toward the service record
          limit. Unknown orientation and uncertain boundaries are accepted.
        </p>
        <p v-else>{{ molecule }} FASTA or compatible sequence JSON.</p>
      </div>
      <button
        v-if="showExample"
        class="text-button example-button"
        type="button"
        :disabled="loadingExample || exampleDisabled"
        :title="
          exampleDisabled
            ? 'Finish or leave the current job before opening the example.'
            : undefined
        "
        @click="$emit('load-example')"
      >
        <AppIcon
          name="file"
          :size="16"
        />{{ loadingExample ? "Loading example…" : "Load example" }}
      </button>
    </div>
    <div class="upload-strip">
      <button
        class="upload-button"
        type="button"
        :disabled="loadingExample"
        @click="fileInput?.click()"
      >
        <AppIcon
          name="upload"
          :size="18"
        />
        {{ arrayInput ? "Upload arrays.json" : "Upload FASTA or JSON" }}
      </button>
      <input
        ref="fileInput"
        type="file"
        :disabled="loadingExample"
        tabindex="-1"
        accept=".fa,.fasta,.fna,.ffn,.fas,.txt,.json,text/plain,application/json"
        :aria-label="arrayInput ? 'Upload array JSON file' : 'Upload FASTA file'"
        @change="onFile"
      />
      <span class="filename">{{ sequence ? filename : "No file selected" }}</span>
      <span class="input-stats"
        ><b>{{ inspection.recordCount }}</b> records <i />
        <b>{{
          repeatInput || familyInput
            ? `${inspection.baseCount.toLocaleString()} nt`
            : readableBases(inspection.baseCount)
        }}</b></span
      >
    </div>
    <p
      class="input-limits"
      v-if="!arrayInput"
    >
      <strong>{{ molecule }}</strong> · {{ minimumRecords
      }}<template v-if="limits.maxRecords">–{{ limits.maxRecords.toLocaleString() }}</template
      ><template v-else>+</template> records
      <template v-if="limits.maxRecordBases">
        · {{ familyInput ? "30–" : "" }}{{ limits.maxRecordBases.toLocaleString() }} nt
        {{ familyInput ? "per record" : "max per record" }}</template
      >
    </p>
    <textarea
      id="fasta-input"
      spellcheck="false"
      :value="sequence"
      :placeholder="
        arrayInput
          ? 'Paste detection arrays.json here'
          : repeatInput
            ? `>repeat_A\n${molecule === 'RNA' ? 'ACGU…' : 'ACGT…'}`
            : familyInput
              ? `>family_member_A\n${molecule === 'RNA' ? 'ACGU…' : 'ACGT…'}\n>family_member_B\n${molecule === 'RNA' ? 'GCAU…' : 'GCAT…'}`
              : '>isolate_A\nACGT…\n>isolate_B\nACGT…'
      "
      aria-describedby="fasta-help fasta-errors"
      :aria-invalid="sequence && !inspection.valid ? 'true' : undefined"
      @input="updateSequence($event.target.value)"
    />
    <div
      id="fasta-help"
      class="input-foot"
    >
      <span v-if="arrayInput"
        >Observed spacers require unambiguous A/C/G/T; explicit deletions retain their slots. Input
        stays local until submission.</span
      >
      <span v-else
        >{{ familyInput ? "Unambiguous" : "IUPAC" }} {{ molecule }} accepted. Input stays local
        until submission.<template v-if="repeatInput">
          Ambiguous bases remain visible; affected analyses may be unsupported.</template
        ><template v-if="familyInput">
          The placeholder illustrates FASTA syntax only; each complete family member needs 30–500
          nt.</template
        ></span
      >
    </div>
    <div
      id="fasta-errors"
      class="field-errors"
      role="alert"
    >
      <p v-if="fileError">{{ fileError }}</p>
      <p
        v-for="item in sequence ? inspection.errors.slice(0, 3) : []"
        :key="item"
      >
        {{ item }}
      </p>
    </div>
  </div>
</template>
