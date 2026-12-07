<template>
  <v-app-bar color="surface" density="compact" elevation="1">
    <v-app-bar-nav-icon v-if="serial.connected" icon="mdi-menu" @click="$emit('toggle-drawer')" />

    <!-- 标题: 当前激活的模型名称 (配置未加载/未命名时回退 RC Controller) -->
    <v-app-bar-title class="text-h6 font-weight-bold app-title">
      {{ modelTitle }}
    </v-app-bar-title>

    <v-spacer />

    <!-- 链路/主机状态 (右起: 电量 / 信号 / 功率); 仅已连接且非向导页显示 -->
    <template v-if="serial.connected && !isSetup">
      <span class="status-text">{{ txPowerLabel }}</span>
      <v-tooltip location="bottom" :text="link.telemetryLost ? '遥测已断开: 超过 1s 未收到接收机的链路统计' : `上行 RSSI: ${link.valid ? link.ulRssi + ' dBm' : '--'}`">
        <template #activator="{ props: tp }">
          <v-icon v-bind="tp" size="18" class="status-icon status-icon-solo">{{ rssiIcon }}</v-icon>
        </template>
      </v-tooltip>
      <v-tooltip location="bottom" :text="`主机电量: ${battText}`">
        <template #activator="{ props: tp }">
          <v-icon v-bind="tp" size="18" class="status-icon status-icon-solo">{{ battIcon }}</v-icon>
        </template>
      </v-tooltip>
    </template>

    <!-- 连接入口统一收在「未连接」页, 这里只在已连接时给设备操作 -->
    <template v-if="serial.connected">
      <!-- RF 安全门: 校准不齐 → 固件把外部 ELRS 模块的 EN 拉低, 射频完全停发。
           此时模型不会有任何反应, 必须显式告知原因并给出去处, 否则用户只会以为设备故障。 -->
      <v-tooltip v-if="calStore.rfLocked === true" location="bottom">
        <template #activator="{ props }">
          <v-chip
            v-bind="props"
            class="ml-2"
            color="error"
            size="small"
            variant="flat"
            prepend-icon="mdi-wifi-off"
            @click="goCalibrate"
          >
            射频已禁用 · 待校准
          </v-chip>
        </template>
        <span>未完成校准，已硬件关断外部 ELRS 模块的输出以避免误控。待校准：{{ calStore.missingItems.join('、') }}</span>
      </v-tooltip>

      <v-btn
        v-if="!serial.isBluetooth"
        class="ml-2"
        color="warning"
        icon="mdi-restart"
        size="small"
        variant="text"
        :loading="resetLoading"
        @click="handleReset"
      />
    </template>
  </v-app-bar>
</template>

<script setup lang="ts">
import { watch, ref, computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useSerialStore } from '@/stores/serial'
import { useChannelStore } from '@/stores/channels'
import { useCalibrationStore } from '@/stores/calibration'
import { useLinkStatsStore } from '@/stores/linkStats'
import { usePowerStore } from '@/stores/power'
import { useBaseInfoStore } from '@/stores/baseInfo'
import { useConfigStore } from '@/stores/config'
import { serialService } from '@/services/SerialService'
import { CHANNEL_LINK_ONLY } from '@/utils/debugFlags'

defineEmits<{ 'toggle-drawer': [] }>()

const serial = useSerialStore()
const chStore = useChannelStore()
const calStore = useCalibrationStore()
const router = useRouter()
const route = useRoute()
const resetLoading = ref(false)

/** 强制向导页 (/setup) 全屏独占: 不显示链路状态 */
const isSetup = computed(() => route.path === '/setup')

// ---- 标题 = 当前激活模型名称 ----
const configStore = useConfigStore()
const modelTitle = computed(() => configStore.activeModel?.name?.trim() || 'RC Controller')

// 模型配置只在通道配置页拉取; 其它页面为了显示模型名, 连接后补拉一次 (静默失败, 标题回退)
watch(() => serial.connected, connected => {
  if (connected && !configStore.config && route.path !== '/config') {
    void configStore.fetchConfig()
  }
}, { immediate: true })

/** 顶部状态条 → 进校准向导页。已跳过本次门禁时去传感器页 (强制向导页会立刻把人弹回来) */
function goCalibrate() {
  router.push(calStore.setupBypass ? '/calibration' : '/setup')
}

async function handleReset() {
  resetLoading.value = true
  try {
    await serialService.resetDevice()
  } finally {
    resetLoading.value = false
  }
}

// 连接时自动启停通道流（链路统计由下方常驻低频流提供, ELRS 页进入时按需升频）
watch(() => serial.connected, (connected) => {
  if (CHANNEL_LINK_ONLY) return  // 调试: 仅保留通道流
  if (connected) {
    chStore.startPolling()
    // RF 安全门状态查询: 连上后第一件事 —— 决定顶部是否显示"射频已禁用"
    // (store.reset() 已把结论清成 null, 每次重连都会重新问一次)
    calStore.fetchWorkMode()
  } else {
    chStore.resetPolling()  // 断开清除 started 残留，重连后可再次自动开流
  }
}, { immediate: true })

// ---- 基础信息 (链路 / 电量 / CPU·内存): 由固件的基础信息帧统一驱动 (任何页面每秒一帧, 见 stores/baseInfo.ts)。
//      顶栏不做任何命令轮询 (新协议 only), 更不能占用链路流 (固件单流会话, 会挤掉通道实时值与飞控遥测)。
const link = useLinkStatsStore()
const baseInfo = useBaseInfoStore()
const power = usePowerStore()

// 发射功率: 只显示 ELRS 模块上报的「TX Power」参数 (不取遥测链路统计里的实际功率, 也不拿它回退)。
// 模块上报值可能是 "10" / "10mW" / "10 mW": 一律统一成 "10 mW"; 开启动态功率时加 "Dyn" 后缀。
// 直接用计算属性 (不缓存上次值): 基础流中断 → txPowerText 被清空自然显示 '--',
// 恢复后立即重建; 缓存式写法在恢复后值未变化时不会重新触发, 会卡死在 '--'。
const txPowerLabel = computed(() => {
  const rawField = link.txPowerText.trim()
  const mwMatch = rawField.match(/^(\d+(?:\.\d+)?)\s*(?:m?w)?$/i)
  const base = mwMatch ? `${mwMatch[1]} mW` : rawField === '--' ? '' : rawField
  if (!base) return '--'
  return link.dynamicPower ? `${base} Dyn` : base
})

// ---- 上行 RSSI → 信号格数图标 (≥-60 三格 / ≥-75 两格 / ≥-90 一格 / 更弱或未建立 空格); 数值见悬停提示 ----
const rssiIcon = computed(() => {
  if (!link.valid) return 'mdi-signal-cellular-outline'
  const r = link.ulRssi
  return r >= -60 ? 'mdi-signal-cellular-3' : r >= -75 ? 'mdi-signal-cellular-2' : r >= -90 ? 'mdi-signal-cellular-1' : 'mdi-signal-cellular-outline'
})

// ---- 主机电量 + 充电状态 (power.state 由基础信息帧维持) ----
const battLevel = computed(() => {
  const raw = power.state?.battery_level ?? 0
  return Math.min(4, Math.max(0, raw > 4 ? Math.round(raw / 25) : raw))
})
const charging = computed(() => power.state?.charge === 'charging')
const chargeFull = computed(() => power.state?.charge === 'full')
// 电池图标按电量/充电态切换图形 (颜色统一灰白, 不带语义色)
const battIcon = computed(() => {
  if (!power.state) return 'mdi-battery-off'
  if (charging.value) return 'mdi-battery-charging'
  if (chargeFull.value) return 'mdi-battery'
  return ['mdi-battery-alert', 'mdi-battery-20',
    'mdi-battery-50', 'mdi-battery-80', 'mdi-battery'][battLevel.value]
})
const battText = computed(() => {
  if (!power.state) return '--'
  const lv = ['警告', '低', '中', '高', '满'][battLevel.value]
  const st = chargeFull.value ? '已充满' : charging.value ? '充电中' : '未充电'
  return `${lv} (${st})`
})

// 顶栏功率取 ELRS 模块上报的 TX Power 字段, 所以连接后必须把字段列表拉到手。
// 用与 ELRS 页相同的完整发现流程 (fetchFields, 最长 15s): 2s 的 refreshFieldsOnce 在字段
// 缓存增长/模块整轮超时时经常拿不全, 表现为"只有进过 ELRS 页才有功率"。
function ensureElrsFields(): void {
  if (link.fields.length > 0 || link.fieldsLoading) return
  void link.fetchFields()
}

// 全局信息 (链路/电量/CPU·内存) 只由基础信息帧驱动, 不做任何命令轮询兜底 (仅支持新协议固件)。
// 基础帧中断超过 3s (baseInfo.stale) 时各显示位自然退化为 '--', 无需前端补拉。
watch(() => serial.connected, connected => {
  if (connected) {
    baseInfo.startTick()
    ensureElrsFields()
  } else {
    baseInfo.reset()
  }
}, { immediate: true })
</script>

<style scoped>
/* 状态项: 灰白图标 (不带语义色) + 12px 文本, 单行不换行 */
.status-text {
  margin: 0 12px;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
}
.status-icon {
  color: rgba(var(--v-theme-on-surface), 0.55);
}
.status-icon-solo {
  margin: 0 12px;
}
/* 标题: 解除 v-app-bar-title 默认宽度限制, 长模型名省略号截断 */
.app-title {
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status-text {
  margin: 0 12px;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
}
</style>
