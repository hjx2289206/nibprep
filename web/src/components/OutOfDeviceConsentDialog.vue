<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { ShieldAlert } from 'lucide-vue-next';
import {
  resolvePendingOutOfDeviceConsent,
  useOutOfDeviceConsent,
} from '../composables/useOutOfDeviceConsent';

const { pendingRequest } = useOutOfDeviceConsent();
const acknowledged = ref(false);
const checkboxRef = ref<HTMLInputElement | null>(null);

watch(
  () => pendingRequest.value?.request.scope,
  () => {
    acknowledged.value = false;
  },
);

watch(pendingRequest, async (current) => {
  if (!current) return;
  await nextTick();
  checkboxRef.value?.focus();
});

function accept() {
  if (!acknowledged.value) return;
  resolvePendingOutOfDeviceConsent('accepted');
}

function decline() {
  resolvePendingOutOfDeviceConsent('declined');
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="pendingRequest"
      class="consent-layer"
      role="presentation"
      data-consent-dialog
      :data-consent-scope="pendingRequest.request.scope"
      @click.self="decline"
      @keydown.esc="decline"
    >
      <section
        class="consent-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="consent-title"
        aria-describedby="consent-mode-note"
      >
        <header class="consent-head">
          <ShieldAlert class="consent-icon" aria-hidden="true" />
          <h2 id="consent-title" class="consent-title">{{ pendingRequest.request.title }}</h2>
        </header>

        <dl class="consent-facts">
          <div class="consent-fact">
            <dt>内容范围</dt>
            <dd>
              <ul class="consent-list">
                <li v-for="item in pendingRequest.request.contentSummary" :key="item">{{ item }}</li>
              </ul>
            </dd>
          </div>
          <div class="consent-fact">
            <dt>用途</dt>
            <dd>{{ pendingRequest.request.purpose }}</dd>
          </div>
          <div class="consent-fact">
            <dt>目的地</dt>
            <dd data-consent-destination>{{ pendingRequest.request.destination }}</dd>
          </div>
        </dl>

        <p id="consent-mode-note" class="consent-mode-note">{{ pendingRequest.request.modeNote }}</p>

        <label class="consent-ack">
          <input
            ref="checkboxRef"
            v-model="acknowledged"
            type="checkbox"
            data-consent-ack
          />
          <span>我已阅读并明确同意上述内容离开当前设备</span>
        </label>

        <div class="consent-actions">
          <button
            type="button"
            class="consent-btn consent-btn--decline"
            data-consent-decline
            @click="decline"
          >
            {{ pendingRequest.request.declineLabel || '不同意' }}
          </button>
          <button
            type="button"
            class="consent-btn consent-btn--accept"
            data-consent-accept
            :disabled="!acknowledged"
            @click="accept"
          >
            {{ pendingRequest.request.acceptLabel || '同意' }}
          </button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.consent-layer {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(0, 0, 0, 0.46);
}

.consent-card {
  width: min(34rem, 100%);
  max-height: calc(100dvh - 2rem);
  overflow: auto;
  padding: 1.15rem 1.2rem;
  border: 1px solid var(--ui-border);
  border-radius: 10px;
  background: var(--ui-surface);
  color: var(--ui-ink);
  box-shadow: 0 24px 52px -28px rgba(0, 0, 0, 0.65);
}

.consent-head {
  display: flex;
  align-items: flex-start;
  gap: 0.55rem;
}

.consent-icon {
  width: 1.15rem;
  height: 1.15rem;
  margin-top: 0.15rem;
  flex: none;
  color: var(--ui-ai);
}

.consent-title {
  margin: 0;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 1.05rem;
  font-weight: 700;
  line-height: 1.4;
}

.consent-facts {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  margin: 0.85rem 0 0;
}

.consent-fact {
  display: grid;
  grid-template-columns: 4.2rem minmax(0, 1fr);
  gap: 0.5rem;
  font-size: 0.82rem;
  line-height: 1.55;
}

.consent-fact dt {
  color: var(--ui-muted);
  font-weight: 600;
}

.consent-fact dd {
  margin: 0;
  color: var(--ui-ink);
}

.consent-list {
  margin: 0;
  padding-left: 1.1rem;
}

.consent-mode-note {
  margin: 0.8rem 0 0;
  padding: 0.55rem 0.7rem;
  border-left: 2px solid var(--ui-ai);
  background: var(--ui-ai-soft);
  color: var(--ui-ink-soft);
  font-size: 0.78rem;
  line-height: 1.55;
}

.consent-ack {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  margin-top: 0.85rem;
  font-size: 0.82rem;
  line-height: 1.45;
  cursor: pointer;
}

.consent-ack input {
  width: 1rem;
  height: 1rem;
  margin-top: 0.15rem;
  flex: none;
  accent-color: var(--ui-select-bd);
}

.consent-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1rem;
}

.consent-btn {
  min-height: 42px;
  padding: 0 0.9rem;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  font-size: 0.84rem;
  font-weight: 600;
  line-height: 1.2;
}

.consent-btn--decline {
  background: transparent;
  color: var(--ui-ink);
}

.consent-btn--decline:hover {
  background: var(--ui-subtle);
}

.consent-btn--accept {
  border-color: var(--ui-brand);
  background: var(--ui-brand);
  color: var(--ui-brand-fg);
}

.consent-btn--accept:hover:not(:disabled) {
  border-color: var(--ui-brand-hover);
  background: var(--ui-brand-hover);
}

.consent-btn--accept:disabled {
  opacity: 0.5;
}

@media (max-width: 420px) {
  .consent-fact {
    grid-template-columns: 1fr;
    gap: 0.1rem;
  }

  .consent-actions {
    flex-direction: column-reverse;
  }

  .consent-btn {
    width: 100%;
  }
}
</style>
