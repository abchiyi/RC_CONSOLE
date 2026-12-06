<template>
  <div class="config-page">
    <!-- 统一提示: 配色由 useNotice 决定 (成功=绿 / 失败=红 / 提醒=橙 / 其余=蓝) -->
    <v-snackbar v-model="snackbarVisible" :color="snackbarColor" :timeout="noticeTimeout" variant="tonal">
      {{ snackbarMsg }}
    </v-snackbar>

    <v-toolbar color="transparent" density="compact">
      <v-toolbar-title class="text-h6 page-title">
        <v-icon class="mr-2">mdi-cog</v-icon>
        通道配置
      </v-toolbar-title>
      <v-spacer />
      <!-- 模型选择: 分页选项卡, 放在「未保存」提示左侧 -->
      <v-tabs v-if="(configStore.modelCount ?? 0) > 1" v-model="selectedSlot" class="model-tabs me-2"
        density="compact" height="32" show-arrows color="primary" @update:model-value="onSlotSelect">
        <v-tab v-for="opt in modelOptions" :key="opt.value" :value="opt.value"
          class="text-subtitle-2 px-3" :disabled="license.restricted">{{ opt.title }}</v-tab>
      </v-tabs>
    </v-toolbar>

    <!-- 未连接 -->
    <v-alert v-if="!serial.connected" class="ma-3" color="primary" border="start" border-color="primary"
      icon="mdi-information" variant="tonal">
      请先连接设备以加载和编辑配置
    </v-alert>

    <!-- 未激活: 设备按基础功能运行 (1 槽位 / 6 通道), 高级操作会被 S_NOT_SUPPORTED 拒绝 -->
    <v-alert v-if="serial.connected && license.restricted" class="ma-3" color="warning" border="start"
      border-color="warning" icon="mdi-lock-outline" variant="tonal">
      当前为基础功能（1 个模型槽位 / 6 个输出通道），激活后启用完整功能。
      <RouterLink to="/system" class="ms-1 text-decoration-underline">前往激活</RouterLink>
    </v-alert>

    <v-row v-if="serial.connected" dense>
      <v-col cols="12">
        <!-- 模型分页渲染: 每个槽位一页, v-window 切换自带滑动过渡;
             lazy=true → 未访问过的槽位不渲染 (切换时由 onSlotSelect 先拉数据再挂载);
             touch=false → 禁用触摸滑动切页: 调整通道滑块/曲线拖点时易误触切页, 槽位切换统一走顶部 tabs -->
        <v-window v-if="configStore.config" v-model="selectedSlot" class="model-window" :touch="false">
          <v-window-item v-for="opt in modelOptions" :key="opt.value" :value="opt.value">
            <ModelConfigPanel :ref="(el) => setPanelRef(opt.value, el)" :slot-index="opt.value" />
          </v-window-item>
        </v-window>

        <!-- 未加载提示 -->
        <v-card v-if="!configStore.config" variant="outlined">
          <v-card-text class="text-center py-8">
            <v-icon class="mb-2" color="grey" size="48">mdi-download</v-icon>
            <div class="text-body-1 text-medium-emphasis">
              连接设备后将自动加载配置
            </div>
          </v-card-text>
        </v-card>
      </v-col>

    </v-row>

    <!-- 底栏操作按钮: Teleport 到全局底栏右侧槽 (App.vue), 显示由全局容器统一控制; 模型分页在页面头部 -->
    <Teleport to="#global-footer-right">
      <!-- 放弃未保存修改: 替换全局「从设备加载」位置, 语义相同 (设备丢弃 RAM 改动 + 按 NVS 重载)。
           可用态与「保存到设备」一致 = cfgDirty (有未落 NVS 的设备 RAM 改动):
           不能用面板 isDirty —— 看门狗重同步会刷新面板快照使其归零, 但 RAM 改动仍未落盘 -->
      <v-btn class="btn-secondary me-2" prepend-icon="mdi-backup-restore" size="small"
        :disabled="!configStore.cfgDirty || license.restricted" @click="onGlobalReload">
        <span class="btn-text">放弃修改</span>
      </v-btn>
      <v-btn v-if="configStore.config" class="btn-primary" prepend-icon="mdi-content-save" size="small"
        :loading="savingModel" :disabled="!configStore.cfgDirty" @click="saveModel">
        <span class="btn-text">保存到设备</span>
      </v-btn>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick, provide } from 'vue'
import ModelConfigPanel from '@/components/config/ModelConfigPanel.vue'
import { useSerialStore } from '@/stores/serial'
import { useConfigStore } from '@/stores/config'
import { useChannelStore } from '@/stores/channels'
import { useLicenseStore } from '@/stores/license'
import { useNotice } from '@/composables/useNotice'
import { CHANNEL_LINK_ONLY } from '@/utils/debugFlags'

const serial = useSerialStore()
const configStore = useConfigStore()
const chStore = useChannelStore()
const license = useLicenseStore()
const selectedSlot = ref(0)

/** 统一提示: 配色由 type 决定 (成功=绿 / 失败=红 / 提醒=橙 / 其余=蓝)。
 *  经 provide 下发给各模型分页 (panel) 使用, 避免多页各自渲染 snackbar */
const {
  text: snackbarMsg, color: snackbarColor, visible: snackbarVisible, show: notify, timeoutMs: noticeTimeout,
} = useNotice(2000)
provide('configNotify', notify)

const savingModel = ref(false)

// 模型分页选项: 只显示模型名称 (无名称时回退槽号, 截 8 字符避免选项卡溢出工具栏)
const modelOptions = computed(() =>
  (configStore.config?.models ?? []).map((m, i) => ({
    title: m?.name ? m.name.slice(0, 8) : `M${i + 1}`,
    value: i,
  })),
)

// ── 模型分页组件实例登记 (保存时取当前页的编辑副本) ──
const panelRefMap = new Map<number, InstanceType<typeof ModelConfigPanel>>()
function setPanelRef(slot: number, el: unknown): void {
  if (el) panelRefMap.set(slot, el as InstanceType<typeof ModelConfigPanel>)
  else panelRefMap.delete(slot)
}

/** 当前激活分页重同步 store 数据 (设备取数完成后调用) */
async function resyncActivePanel(): Promise<void> {
  await nextTick()
  panelRefMap.get(selectedSlot.value)?.resyncFromStore()
}

/** 当前页是否有未保存编辑 (由 panel 暴露; 控制「放弃未保存修改」按钮可用态) */
const activePanelDirty = computed(() => !!panelRefMap.get(selectedSlot.value)?.isDirty)

// AUX1 解锁时三轴归零已改为模型级配置, 由 ModelConfigPanel 管理 (设备级开关已弃用)

async function loadFromDevice(): Promise<void> {
  // 拉取大 JSON (get_model) 前暂停 20ms 通道轮询, 避免抢占 BLE 响应带宽
  chStore.stopPolling()
  try {
    await configStore.fetchDeviceInfo()
    await configStore.fetchActiveModel()
    // 只拉当前激活 model, 不再串行拉取全部 8 个
    await configStore.fetchActiveModelData()
    if (configStore.config) {
      selectedSlot.value = configStore.config.active_model
    }
    await resyncActivePanel()
    // 加载完成后校验: 配置或激活模型缺失 → 提示用户, 不再静默空白
    if (!configStore.config || !configStore.activeModel) {
      notify('配置加载不完整，请点击「从设备加载」重试', 'warning')
    }
  } catch (e) {
    notify(`配置加载失败: ${(e as Error).message || '未知错误'}`, 'error')
  } finally {
    // 自动开启通道轮询
    if (!chStore.polling) chStore.startPolling()
  }
}

/**
 * 「从设备加载」= 放弃设备内存中的改动, 按 NVS 重新加载。
 *
 * 为什么必须先发 0x0107: 本页的编辑是**实时同步到设备 RAM** 的, 而 GET_CONFIG /
 * GET_MODEL 读的就是那份 RAM —— 只做 fetch 会把"改坏了"的内存状态原样读回来,
 * 用户只能靠重启丢弃 (这就是本次要修的点)。
 */
async function reloadFromNvs(): Promise<void> {
  // 先停掉 30ms 通道轮询: 轮询流量会明显抬高确认帧丢失率 (USB 侧实测丢帧 10~40%)
  chStore.stopPolling()
  const r = await configStore.loadConfig()
  if (r === 'fail') {
    if (!chStore.polling) chStore.startPolling()
    notify('设备未能从 NVS 重建配置，请重试', 'error')
    return
  }
  await loadFromDevice() // 内部重新拉起轮询并 fetch
  notify(r === 'ok'
    ? '已放弃未保存的改动，并按设备 NVS 重新加载'
    : '已按设备 NVS 重新加载（未收到设备确认，链路丢包）',
  r === 'ok' ? 'success' : 'warning')
}

/** 全局底栏「从设备加载」: 丢弃设备内存改动 + 重新加载, 完成后回报 App 关闭按钮 loading */
async function onGlobalReload() {
  try {
    await reloadFromNvs()
  } finally {
    window.dispatchEvent(new CustomEvent('app:reload-done'))
  }
}

/** 未访问过的槽位: panel 未挂载、store 中已是 raw 数据, 直接用 store 值写回设备内存 */
async function saveUnvisitedModel(): Promise<boolean> {
  const slot = selectedSlot.value
  const m = configStore.config?.models?.[slot]
  if (!m) return false
  return await configStore.setModel(slot, {
    name: m.name || '',
    channels: m.channels,
    curve_enabled: !!m.curve_enabled,
    model_id: m.model_id ?? 0,
  })
}

// 保存：当前页编辑副本写入内存 + 持久化到 NVS
async function saveModel(): Promise<void> {
  savingModel.value = true
  try {
    const panel = panelRefMap.get(selectedSlot.value)
    const setOk = panel ? await panel.saveCurrentModel() : await saveUnvisitedModel()
    // 等待 150ms 确保 ESP32 完成前面 JSON 数据的存储和处理
    await new Promise(r => setTimeout(r, 150))
    const saveR = await configStore.saveConfig()
    if (setOk !== false && saveR === 'ok') {
      notify('配置已固化保存到设备', 'success')
    } else if (saveR === 'unacked') {
      // 确认帧丢失 ≠ 保存失败: 指令已发出且 save 幂等 → 设备大概率已落盘
      notify('保存指令已发送，但未收到设备确认（链路丢包）；请用「从设备加载」核对', 'warning')
    } else {
      notify('保存失败，请重试', 'error')
    }
  } catch {
    notify('保存过程中发生错误', 'error')
  } finally {
    savingModel.value = false
  }
}

// 切换分页时只切换运行槽位，不修改持久激活槽位
async function onSlotSelect(slot: number): Promise<void> {
  if (CHANNEL_LINK_ONLY) return  // 调试: 暂停切换槽位同步
  // 付费版未激活: 设备只开放 1 个槽位，切换会被 S_NOT_SUPPORTED 拒绝。
  //   前置拦截 —— 否则由于失败响应不带 slot 字段，store 的 resolver 不命中，
  //   用户要等 2s 超时才看到一句笼统的「切换运行模型超时」。
  if (license.restricted) {
    selectedSlot.value = configStore.config?.active_model ?? 0
    notify('切换槽位需先激活', 'warning')
    return
  }
  try {
    await configStore.fetchModel(slot)
    await configStore.setRuntimeModel(slot)
    // 新页 panel 可能已在 selectedSlot 变化瞬间挂载并读到空数据 → 取数完成后重同步
    await resyncActivePanel()
  } catch {
    // 取数失败: 保留当前页内容, 由用户重试
  }
}

/** 进入页面/连接建立后：恢复配置显示或从设备加载（含通道流启停） */
async function enterPage(): Promise<void> {
  if (!serial.connected) return
  // 授权状态：受限时槽位切换要前置拦截（免费版设备回「不支持」属预期，Store 内部已处理）
  void license.refresh()
  if (configStore.config) {
    // store 中已有配置（组件重建导致分页副本丢失）→ 直接恢复显示
    selectedSlot.value = configStore.config.active_model
    await resyncActivePanel()
  } else {
    await loadFromDevice()
  }
}

// 进入页面自动轮询 + 自动加载配置，离开页面停止
onMounted(() => {
  window.addEventListener('app:reload-from-device', onGlobalReload)
  if (serial.connected && !chStore.polling) chStore.startPolling()
  if (CHANNEL_LINK_ONLY) return  // 调试: 仅保留通道监视, 暂停自动加载
  enterPage()
  startSyncWatchdog()
})

// ---- 槽位一致性看门狗: 周期拉取当前显示槽位的设备内存数据, 防止丢帧/写失败导致显示与设备脱节 ----
//   面板层自行判断是否有未保存编辑 (isDirty): 有则只更新 store 基线不动 UI, 无则自动刷新显示
let syncWatchdog: ReturnType<typeof setInterval> | null = null
const SYNC_WATCHDOG_MS = 3000
function startSyncWatchdog(): void {
  if (syncWatchdog) return
  syncWatchdog = setInterval(() => {
    // 编辑中 (面板 isDirty, 含防抖写回窗口) 跳过回读: 避免store 基线被设备值搅动,
    // 也避免大 JSON 与滑块拖动的实时写回抢占带宽; 编辑结束的下一轮自动恢复比对
    if (!serial.connected || savingModel.value || activePanelDirty.value || document.hidden) return
    void configStore.fetchModel(selectedSlot.value).catch(() => { /* 静默: 失败等下一轮 */ })
  }, SYNC_WATCHDOG_MS)
}
function stopSyncWatchdog(): void {
  if (syncWatchdog) {
    clearInterval(syncWatchdog)
    syncWatchdog = null
  }
}

// 页面打开后再连接设备时，自动加载配置
watch(() => serial.connected, (connected) => {
  if (CHANNEL_LINK_ONLY) return  // 调试: 暂停连接时自动加载
  if (!connected) {
    // 清空授权状态，避免下次连上另一台设备看到上一台的残留
    license.reset()
    return
  }
  enterPage()
})

onUnmounted(() => {
  window.removeEventListener('app:reload-from-device', onGlobalReload)
  stopSyncWatchdog()
  chStore.stopPolling()
})
</script>

<style scoped>
.param-group {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

/* ── Betaflight 风格 ── */

/* ② 页面标题左侧橙色高亮; VToolbarTitle 默认 max-width≈232px 会被省略 → 解除限制让标题完整展示 */
.page-title {
  border-left: 4px solid rgb(var(--v-theme-primary));
  padding-left: 12px;
  max-width: none !important;
  flex: none;
  white-space: nowrap;
}

/* 操作结果提示 (写入失败/被拒绝): 主色高亮 */
.action-msg {
  margin-left: 8px;
  color: rgb(var(--v-theme-primary));
  font-weight: 600;
}

/* ── 模型分页 ── */
/* 仅裁剪横向溢出: 切页动画期间新旧两页并排瞬时超宽, 不裁会把整个文档
   撑出横向滚动条, 带动固定页头/底栏左右晃动; clip 不产生滚动容器, 纵向弹层不受影响 */
.model-window {
  overflow-x: clip;
}

.model-tabs {
  max-width: 60vw;
  min-width: 0;
}

/* ── 悬浮底栏 (加载/保存) ── */

/* 页面底部留白, 防止内容被悬浮底栏遮挡; 水平内边距隔离屏幕边缘 */
.config-page {
  padding: 0 16px 96px;
  overflow-x: hidden; /* 兜底: 内容瞬时超宽时不让文档出现横向滚动条 */
}

/* 顶部工具栏保持原边缘对齐, 内容区仍缩进 16px */
.config-page > .v-toolbar {
  margin: 0 -16px;
}

/* ── 统一按钮风格 (阴影/禁用态统一在 src/styles/buttons.css, 全局) ── */

/* 主要按钮: 实色填充 (激活/开始) */
.btn-primary {
  background-color: rgb(var(--v-theme-primary)) !important;
  color: #1a1a1a !important;
}

/* 次要按钮: surface-variant 底 + 该底的配套文字色 (亮暗各自配对, 不再写死白字) */
.btn-secondary {
  background-color: rgb(var(--v-theme-surface-variant)) !important;
  color: rgb(var(--v-theme-on-surface-variant)) !important;
}

/* ── 移动端优化 ── */
@media (max-width: 600px) {
  /* ① 工具栏/底栏只留图标, 防挤压溢出 */
  .btn-text {
    display: none;
  }

  /* ⑥ 底部安全区留白 (iOS 刘海屏) */
  :deep(.v-main) {
    padding-bottom: env(safe-area-inset-bottom);
  }
}
</style>
