<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import AiMemoryProfileView from './AiMemoryProfileView.vue';
import DevicesView from './DevicesView.vue';
import { useDeviceLayout } from '../composables/useDeviceLayout';
import { useAuthStatus } from '../composables/useAuthStatus';

type SettingsTab = 'profile' | 'devices';

const route = useRoute();
const { isDesktop } = useDeviceLayout();
const { status: authStatus, refreshAuthStatus } = useAuthStatus();
const canAccessWorkbench = computed(() => authStatus.value?.isOwner === true);

onMounted(() => {
  if (!authStatus.value) void refreshAuthStatus();
});

const activeTab = computed<SettingsTab>(() => (route.query.tab === 'devices' ? 'devices' : 'profile'));
const activeView = computed(() => (activeTab.value === 'devices' ? DevicesView : AiMemoryProfileView));
</script>

<template>
  <div class="settings-page" data-page="settings">
    <div class="settings-tabs-wrap">
      <div class="settings-tabs-inner">
        <h1 class="settings-tabs-title">我的与设置</h1>
        <nav class="settings-tabs" role="tablist" aria-label="我的与设置分类">
          <RouterLink
            to="/settings?tab=profile"
            class="settings-tab"
            role="tab"
            :aria-selected="activeTab === 'profile'"
            :class="{ 'is-active': activeTab === 'profile' }"
          >
            学习档案与 AI
          </RouterLink>
          <RouterLink
            to="/settings?tab=devices"
            class="settings-tab"
            role="tab"
            :aria-selected="activeTab === 'devices'"
            :class="{ 'is-active': activeTab === 'devices' }"
          >
            设备、隐私与主题
          </RouterLink>
        </nav>
      </div>
    </div>

    <KeepAlive>
      <component :is="activeView" />
    </KeepAlive>

    <div v-if="activeTab === 'devices' && isDesktop && canAccessWorkbench" class="page-shell settings-admin" data-settings-admin>
      <RouterLink to="/workbench" class="btn-muted">管理工作台</RouterLink>
    </div>
  </div>
</template>
