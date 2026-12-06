<template>
  <v-app>
    <AppBar @toggle-drawer="drawer = !drawer" />


    <!-- 侧边导航 (未连接时无页面可去, 直接隐藏); Vuetify 文档式分组可展开列表 -->
    <v-navigation-drawer v-if="serial.connected && !isSetup" v-model="drawer" width="240">
      <!-- 连接控制器: 置顶醒目按钮 (断开连接) -->
      <div class="pa-3 pb-1">
        <v-btn
          block
          color="error"
          variant="tonal"
          size="small"
          :prepend-icon="serial.isBluetooth ? 'mdi-bluetooth' : 'mdi-usb'"
          @click="serial.disconnect()"
        >
          断开连接<template v-if="connectionName">（{{ connectionName }}）</template>
        </v-btn>
      </div>
      <v-list v-model:opened="openedGroups" density="compact" nav>
        <!-- 模型与链路 -->
        <v-list-group value="model">
          <template #activator="{ props }">
            <v-list-item v-bind="props" prepend-icon="mdi-cog" title="模型与链路" />
          </template>
          <v-list-item title="通道配置" to="/config" />
          <v-list-item title="ELRS" to="/elrs" />
          <v-divider class="my-1 ms-6" />
          <v-list-item title="遥测" to="/telemetry" />
        </v-list-group>

        <!-- 输入与输出 -->
        <v-list-group value="io">
          <template #activator="{ props }">
            <v-list-item v-bind="props" prepend-icon="mdi-gamepad-variant" title="输入与输出" />
          </template>
          <v-list-item title="传感器 (校准)" to="/calibration" />
          <v-divider class="my-1 ms-6" />
          <v-list-item title="手柄输出" to="/xbox" />
        </v-list-group>

        <!-- 系统 (单项也用分组样式, 保持节奏一致) -->
        <v-list-group value="system">
          <template #activator="{ props }">
            <v-list-item v-bind="props" prepend-icon="mdi-monitor-dashboard" title="系统" />
          </template>
          <v-list-item title="系统信息" to="/system" />
        </v-list-group>
      </v-list>

      <template #append>
        <div class="pa-4 pt-0">
          <v-divider class="mb-2" />
          <!-- 主题切换 (界面偏好); 仅图标, 不加文字标签 -->
          <div class="d-flex align-center justify-center pa-1">
            <ThemeModeToggle class="theme-toggle-inline" />
          </div>
          <!-- App 版本 (git describe 构建期注入, 非 git 回退 package.json) -->
          <div class="app-version text-caption text-medium-emphasis text-center mt-1">
            <span class="app-version-tag">{{ appVersion }}</span>
          </div>
        </div>
      </template>
    </v-navigation-drawer>

    <!-- 主内容区 -->
    <v-main>
      <div class="content-wrap" :class="{ 'content-full': isSetup }">
        <router-view />
      </div>
    </v-main>

    <!-- 全局返回顶部: 滚动超过一屏后淡入, 点按滚回顶部 (fixed 定位, 避开底栏); 外层 Transition 淡入淡出 -->
    <Transition name="back-top-fade">
      <v-fab
        v-if="serial.connected && !isSetup && showBackTop"
        key="back-top"
        icon="mdi-arrow-up"
        color="primary"
        size="small"
        class="back-top-fab"
        @click="scrollTop"
      />
    </Transition>

    <!-- 全局底栏: 左状态右操作双槽, 容器常驻 DOM (Teleport 目标), 未连接时隐藏 -->
    <v-app-bar
      v-show="serial.connected && !isSetup"
      color="surface"
      density="comfortable"
      class="px-3 global-footer"
      elevation="0"
      location="bottom"
    >
      <!-- 左槽: 系统状态指示器 (CPU0/1 + 内存, 左对齐常驻) + 各页 Teleport 进来的按钮 (如传感器页的「校准」) -->
      <div id="global-footer-left" class="global-footer-slot">
        <SysStatsIndicator />
      </div>

      <span class="footer-divider" />

      <v-spacer />

      <!-- 全局默认操作: 从设备加载 (始终最右侧, 点击广播事件, 当前页面监听执行自己的加载逻辑)。
           通道配置页隐藏: 该页语义相同的「放弃未保存修改」在其页头工具栏 -->
      <div id="global-footer-right" class="global-footer-slot">
        <v-btn
          v-if="route.path !== '/config'"
          class="footer-btn-secondary footer-reload-btn"
          :loading="reloading"
          prepend-icon="mdi-download"
          size="small"
          @click="triggerReload"
        >
          <span class="btn-text">从设备加载</span>
        </v-btn>
      </div>
    </v-app-bar>

    <!-- 模块固件烧录对话框: 挂在全局, 烧录过程中切换页面也不会中断 -->
    <ElrsFlashDialog v-model="moduleFwDialog" />
  </v-app>
</template>

<script setup lang="ts">
  import { computed, nextTick, onMounted, onUnmounted, ref, watch, watchEffect } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useTheme } from 'vuetify'
  import AppBar from '@/components/AppBar.vue'
  import ThemeModeToggle from '@/components/ThemeModeToggle.vue'
  import ElrsFlashDialog from '@/components/elrs/ElrsFlashDialog.vue'
  import SysStatsIndicator from '@/components/SysStatsIndicator.vue'
  import { useCalibrationStore } from '@/stores/calibration'
  import { resetAllStores } from '@/stores/resetAll'
  import { useSerialStore } from '@/stores/serial'
  import { bleService } from '@/services/SerialService'
  import { useSysStatsStore } from '@/stores/sysStats'
  import { useThemeStore } from '@/stores/theme'
  import { version as pkgVersion } from '../package.json'

  /** 构建期由 vite.config define 注入 (git describe); 非 git 构建时回退 package.json.version */
  declare const __APP_VERSION__: string
  const appVersion = typeof __APP_VERSION__ === 'string' && __APP_VERSION__ !== 'dev'
    ? __APP_VERSION__ : pkgVersion

  const router = useRouter()
  const route = useRoute()
  const drawer = ref(true)

  /** 侧栏分组展开态: 默认展开当前路由所在分组 (Vuetify 文档式导航) */
  const openedGroups = ref<string[]>([])
  watch(() => route.path, p => {
    // 切页时确保目标分组展开 (不主动折叠用户手动展开的其它分组)
    const g = p.startsWith('/elrs') || p.startsWith('/telemetry') || p.startsWith('/config') ? 'model'
      : p.startsWith('/calibration') || p.startsWith('/xbox') ? 'io' : 'system'
    if (!openedGroups.value.includes(g)) openedGroups.value.push(g)
  }, { immediate: true })
  const serial = useSerialStore()
  const calStore = useCalibrationStore()
  /** 断开连接项副标题: 蓝牙 → 设备名; 串口 → COM 口号 */
  const connectionName = computed(() =>
    serial.isBluetooth ? bleService.deviceName || '' : serial.lastPortPath || '')

  // ---- 全局返回顶部: 滚动容器可能是 window 或 .v-main (取决于布局/页面), 两者都挂监听,
  //      读取/滚动时用当前真正有滚动的那个, 超过 0.8 屏高显示 ----
  const showBackTop = ref(false)
  const curScrollY = () => {
    const main = document.querySelector('.v-main') as HTMLElement | null
    return main && main.scrollHeight > main.clientHeight ? main.scrollTop : window.scrollY
  }
  function onScroll(): void {
    showBackTop.value = curScrollY() > window.innerHeight * 0.8
  }
  function scrollTop(): void {
    const main = document.querySelector('.v-main') as HTMLElement | null
    const target = main && main.scrollHeight > main.clientHeight ? main : window
    target.scrollTo({ top: 0, behavior: 'smooth' })
  }
  onMounted(() => {
    window.addEventListener('scroll', onScroll, { passive: true })
    ;(document.querySelector('.v-main') as HTMLElement | null)
      ?.addEventListener('scroll', onScroll, { passive: true })
  })
  /** 底栏左槽系统状态指示器: 轮询启停由这里按连接状态托管 (store 内部防重复) */
  const sysStats = useSysStatsStore()
  /** 未校准强制向导页 (/setup): 全屏独占, 侧栏与底栏一并隐藏 */
  const isSetup = computed(() => route.path === '/setup')
  /** 模块固件烧录对话框开关 (入口: ELRS 页「模块固件升级」卡片; 对话框挂全局 → 烧录中切页不中断) */
  const moduleFwDialog = ref(false)
  /** 断开前停留的页面: 重连后原样回去 (/disconnected 本身不算) */
  let lastPath: string | null = null

  // ---- 亮/暗主题：全局唯一写点 ----
  // 两个来源（用户在 AppBar 三段开关的选择、系统 prefers-color-scheme 变化）
  // 都在 stores/theme.ts 里收敛成 effective，这里只负责把它推给 Vuetify。
  // 分散到多处写 theme.global.name 会出现「切了又被改回去」的竞态。
  const themeStore = useThemeStore()
  const vuetifyTheme = useTheme()

  watchEffect(() => {
    vuetifyTheme.global.name.value = themeStore.effective
  })

  // 浏览器/系统 UI 着色（地址栏、任务栏）跟随主题；index.html 里的静态 #eea600 由此接管
  watchEffect(() => {
    document.querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', themeStore.effective === 'dark' ? '#121212' : '#fafafa')
  })

  /** ELRS 页「模块固件升级」卡片 → 打开全局烧录对话框 (广播事件, 与「从设备加载」同一套约定) */
  function onFlashElrs () {
    moduleFwDialog.value = true
  }

  // ---- 全局「从设备加载」: 点击广播事件, 当前页面监听并执行自己的加载逻辑, 完成后回报 ----
  const reloading = ref(false)
  let reloadTimer: ReturnType<typeof setTimeout> | null = null

  function triggerReload () {
    reloading.value = true
    if (reloadTimer) clearTimeout(reloadTimer)
    // 30s 保险超时: 任何页面 handler 异常也不会让按钮永久转圈
    reloadTimer = setTimeout(() => {
      reloading.value = false
    }, 30_000)
    window.dispatchEvent(new CustomEvent('app:reload-from-device'))
  }

  function onReloadDone () {
    reloading.value = false
  }

  /**
   * 连接状态 → 页面生命周期 / 数据生命周期
   *
   * 断开: 先跳 /disconnected —— 路由切换会卸载旧页面组件, 各页 onUnmounted 停轮询、
   *       撤流请求、清定时器; 再 nextTick 后清空全部 store, 于是下次连接是干净的。
   *       (顺序不能反: 先清数据会让仍挂载的页面 watch 到空值, 可能触发无意义重算。)
   * 连接: 不在未连接页就无事发生; 在未连接页则回到断开前的页面 (首次连接回 /config)。
   */
  watch(() => serial.connected, async (connected, prev) => {
    if (connected) {
      sysStats.startPolling() // 底栏指示器轮询 (store 内部防重复, 与系统页共存安全)
      if (route.path === '/disconnected') await router.replace(lastPath ?? '/config')
      return
    }
    if (!prev) return // 启动即未连接: 没有需要收尾的页面
    if (route.path !== '/disconnected') lastPath = route.path
    moduleFwDialog.value = false // 全局烧录对话框一并收掉, 避免重连后仍挂在半途
    onReloadDone()
    await router.replace('/disconnected')
    await nextTick()
    resetAllStores() // 内含 sysStats.reset(): 停轮询 + 清差分基准
  })

  /**
   * RF 安全门 → 页面。
   * 连上后路由会先落到业务页 (此刻 rfLocked 仍是 null), 而 get_work_mode 的结论常在
   * 0.3~0.7s 之后才回来 (BLE 丢帧还要重试一次)。这里补上跳转, 与 router 的 beforeEach
   * 门禁互为兜底: 守卫管"手改地址栏", 本 watch 管"结论迟到"。
   */
  watch(() => calStore.rfLocked, locked => {
    if (!serial.connected) return
    if (calStore.setupBypass) return // 本次连接已手动跳过: 不再把人按回 /setup
    if (locked === true && route.path !== '/setup') {
      void router.replace('/setup')
    } else if (locked !== true && route.path === '/setup') {
      void router.replace('/config')
    }
  })

  onMounted(() => {
    window.addEventListener('app:reload-done', onReloadDone)
    window.addEventListener('app:flash-elrs', onFlashElrs)
  })

  onUnmounted(() => {
    window.removeEventListener('app:reload-done', onReloadDone)
    window.removeEventListener('app:flash-elrs', onFlashElrs)
    window.removeEventListener('scroll', onScroll)
  })
</script>

<style scoped>
/* 正文内容限宽居中 */
.content-wrap {
  max-width: 1000px;
  margin: 0 auto;
  width: 100%;
}

/* ── 侧栏底部: 外观行 / 版本行 ── */
.theme-toggle-inline {
  width: auto;
  gap: 2px;
}
/* 返回顶部悬浮: 不参与 Vuetify layout (app 模式在 v-main 外会被折叠隐藏), 直接 fixed 定位 */
.back-top-fab {
  position: fixed;
  right: 28px;
  bottom: 88px;
  z-index: 1000;
}
/* 淡入淡出: Vue Transition (opacity + 轻微上浮) */
.back-top-fade-enter-active,
.back-top-fade-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}
.back-top-fade-enter-from,
.back-top-fade-leave-to {
  opacity: 0;
  transform: translateY(8px);
}
/* 版本行: 等宽小字, 长版本号可断行不撑破侧栏 */
.app-version {
  font-size: 10px;
  line-height: 1.4;
  user-select: text;
}
.app-version-tag {
  font-family: 'Cascadia Mono', 'Consolas', monospace;
  word-break: break-all;
}

/* 强制向导页 (/setup): 全屏独占, 不再限宽 */
.content-full {
  max-width: none;
}

/* 全局底栏: 跟随主题底色, 顶部细线分隔 (原写死 #121212 —— 切亮色会顶着一条黑底) */
.global-footer {
  border-top: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  background: rgb(var(--v-theme-surface)) !important;
}

.global-footer :deep(.v-toolbar__content) {
  width: 100%;
}

/* 左/右投递槽: flex 布局 */
.global-footer-slot {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* 左槽: 系统状态指示器与 Teleport 内容之间的竖分隔线 */
.footer-divider {
  width: 1px;
  height: 20px;
  margin: 0 4px;
  background: rgba(var(--v-theme-on-surface), 0.12);
  flex: none;
}

/* 投递进来的按钮统一胶囊圆角 */
.global-footer :deep(.v-btn) {
  border-radius: 999px;
  text-transform: none;
  letter-spacing: 0;
}

/* 全局默认「从设备加载」按钮: 底色与文字均由主题派生, 亮暗自动反相 */
.global-footer .footer-btn-secondary {
  background: rgba(var(--v-theme-on-surface), 0.08) !important;
  color: rgb(var(--v-theme-on-surface)) !important;
}

/* 「从设备加载」始终排在右侧槽最末尾 (Teleport 注入内容在前) */
.footer-reload-btn {
  order: 9999;
}

/* 窄屏隐藏按钮文字只留图标 */
@media (max-width: 600px) {
  .global-footer .btn-text {
    display: none;
  }
}
</style>
