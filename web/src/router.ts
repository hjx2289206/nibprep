import { createRouter, createWebHistory } from 'vue-router';
import HomeView from './views/HomeView.vue';
import { isCompactViewport } from './composables/useDeviceLayout';

const ReadingPracticeView = () => import('./views/ReadingPracticeView.vue');

export const router = createRouter({
  history: createWebHistory(),
  // Scroll restoration is handled by useNavMemoryStore + App.vue so cached/KeepAlive
  // pages and mobile tabs restore their own scroll instead of browser quirks.
  scrollBehavior: () => false,
  routes: [
    {
      path: '/',
      component: HomeView,
      meta: { navTitle: '试卷', fullPractice: true },
      beforeEnter: (to) => {
        // Phones open directly into Today; /?full=1 keeps the full-paper home entry reachable.
        if ('full' in to.query) return true;
        if (isCompactViewport()) return { path: '/today', replace: true };
        return true;
      },
    },
    { path: '/today', component: () => import('./views/mobile/TodayView.vue'), meta: { mobilePrimary: true, navTitle: '今日' } },
    { path: '/words', component: () => import('./views/mobile/WordsView.vue'), meta: { mobilePrimary: true, navTitle: '背词' } },
    { path: '/words/study', component: () => import('./views/VocabStudySessionView.vue'), meta: { navTitle: '背词学习', hideNav: true } },
    { path: '/mistakes', component: () => import('./views/mobile/MistakesView.vue'), meta: { mobilePrimary: true, navTitle: '错题' } },
    { path: '/intensive', component: () => import('./views/mobile/IntensiveView.vue'), meta: { mobilePrimary: true, navTitle: '精听' } },
    { path: '/practice', component: ReadingPracticeView, meta: { navTitle: '仔细阅读', practiceRoute: true } },
    { path: '/matching', component: ReadingPracticeView, meta: { navTitle: '段落匹配', practiceRoute: true } },
    { path: '/listening', component: () => import('./views/ListeningPracticeView.vue'), meta: { navTitle: '分段听力', practiceRoute: true } },
    { path: '/writing', component: () => import('./views/WritingPracticeView.vue'), meta: { navTitle: '写作与翻译', practiceRoute: true } },
    { path: '/slots', component: () => import('./views/SlotPracticeView.vue'), meta: { navTitle: '选词填空', practiceRoute: true } },
    { path: '/exam', component: () => import('./views/ExamSimulatorView.vue'), meta: { navTitle: '仿真考场', practiceRoute: true, examRoute: true } },
    { path: '/workbench', component: () => import('./views/WorkbenchView.vue'), meta: { navTitle: '管理工作台' } },
    {
      path: '/workbench/:paperId/listening',
      component: () => import('./views/ListeningReviewView.vue'),
      props: true,
      meta: { navTitle: '听力校对' },
    },
    // Unified responsive review center: old /review deep link opens the 背词 tab by default.
    // /words, /mistakes and /intensive stay live deep links into the same three review tabs.
    { path: '/review', component: () => import('./views/ReviewView.vue'), meta: { navTitle: '复习' } },
    {
      path: '/ai',
      component: () => import('./views/AiChatView.vue'),
      meta: { mobilePrimary: true, navTitle: 'AI 老师' },
    },
    {
      path: '/ai/workspaces/:id?',
      component: () => import('./views/AiWorkspaceView.vue'),
      meta: { navTitle: '学习工作区' },
    },
    // Unified 我的与设置 tabs; legacy deep links redirect so old bookmarks keep working.
    {
      path: '/settings',
      component: () => import('./views/SettingsView.vue'),
      meta: { navTitle: '我的与设置', hideNav: false },
    },
    {
      path: '/ai/profile',
      redirect: (to) => ({ path: '/settings', query: { ...to.query, tab: 'profile' } }),
    },
    {
      path: '/login',
      component: () => import('./views/DevicePairView.vue'),
      meta: { navTitle: '登录', hideNav: true },
    },
    {
      path: '/register',
      component: () => import('./views/DevicePairView.vue'),
      meta: { navTitle: '注册', hideNav: true },
    },
    {
      path: '/pair',
      component: () => import('./views/DevicePairView.vue'),
      meta: { navTitle: '账号与设备', hideNav: true },
    },
    {
      path: '/devices',
      redirect: (to) => ({ path: '/settings', query: { ...to.query, tab: 'devices' } }),
    },
    {
      path: '/:pathMatch(.*)*',
      redirect: '/',
    },
  ],
});
