<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import AiMemoryProfileView from './AiMemoryProfileView.vue';
import DevicesView from './DevicesView.vue';
import { useDeviceLayout } from '../composables/useDeviceLayout';

type SettingsTab = 'profile' | 'devices';

const route = useRoute();
const { isDesktop } = useDeviceLayout();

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

    <div v-if="activeTab === 'devices' && isDesktop" class="page-shell settings-admin" data-settings-admin>
      <span>桌面端素材管理</span>
      <RouterLink to="/workbench" class="btn-muted">管理工作台 · 真题导入与听力校对</RouterLink>
    </div>
  </div>
</template>
