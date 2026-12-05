<template>
  <div class="pa-3">
    <h2 class="text-h6 mb-3">
      <v-icon class="me-1" size="22">mdi-swap-horizontal</v-icon>
      教练输入 (模型级)
    </h2>

    <!-- 未连接提示 -->
    <v-alert
      v-if="!serial.connected"
      class="mb-3"
      color="info"
      icon="mdi-information"
      variant="tonal"
    >
      请先连接设备以加载和编辑配置
    </v-alert>

    <!-- 可用性提示：免费版可见不可用；旧固件无能力位视为不支持 -->
    <v-alert
      v-if="serial.connected && !trainerUsable"
      border="start"
      border-color="warning"
      class="mb-3"
      color="warning"
      icon="mdi-lock-outline"
      variant="tonal"
    >
      <template v-if="trainerSupported">
        教练输入为高级功能，激活后可用。当前配置可查看但不可修改。
        <RouterLink class="ms-1 text-decoration-underline" to="/system">前往激活</RouterLink>
      </template>

      <template v-else>
        当前固件版本不支持教练输入，请升级固件后使用。
      </template>
    </v-alert>

    <!-- 链路下线提示 -->
    <v-alert
      class="mb-3"
      color="info"
      icon="mdi-link-off"
      variant="tonal"
    >
      蓝牙教练链路已下线（与 Web 蓝牙配置并发存在射频冲突）。教练输入将改由
      有线 CRSF / ELRS Backpack 链路提供，配置页保留以便后续直接启用。
    </v-alert>

    <template v-if="serial.connected">
      <!-- 模型槽位选择 -->
      <v-sheet class="pa-3 mb-3" rounded="lg">
        <div class="param-group">
          <span class="text-caption font-weight-bold">
            <v-icon class="me-1" size="16">mdi-tag</v-icon>
            模型槽位</span>

          <v-select
            v-model="selectedSlot"
            class="mb-0"
            density="compact"
            :disabled="license.restricted"
            hide-details
            item-title="title"
            item-value="value"
            :items="slotOptions"
            style="max-width: 200px"
            variant="outlined"
          />
        </div>

        <div class="text-caption text-medium-emphasis mt-1">
          教练叠加层配置按模型槽位独立保存。
        </div>
      </v-sheet>

      <!-- 链路卡片已移除：蓝牙教练链路下线 (docs/plans/Trainer_Backpack_Plan.md) -->

      <!-- 链路与行为设置 -->
      <v-sheet v-if="trainerStoreCfg" class="pa-3 mb-3" rounded="lg">
        <div class="param-group">
          <span class="text-caption font-weight-bold">
            <v-icon class="me-1" size="16">mdi-cog-outline</v-icon>
            链路与失联行为</span>
        </div>

        <v-row class="mt-1" dense>
          <v-col cols="12" md="4">
            <v-select
              v-model="trainerStoreCfg.backend"
              density="compact"
              :disabled="!trainerUsable"
              hide-details
              :items="backendOptions"
              label="输入后端"
              variant="outlined"
            />
          </v-col>

          <v-col cols="12" md="4">
            <v-select
              v-model="trainerStoreCfg.failsafe"
              class="mb-0"
              density="compact"
              :disabled="!trainerUsable"
              hide-details
              item-title="title"
              item-value="value"
              :items="[
                { title: '保持最后值 (Hold)', value: 0 },
                { title: '回中 (Center, 1500μs)', value: 1 },
              ]"
              label="链路失联时"
              variant="outlined"
            />
          </v-col>
        </v-row>

        <v-divider class="my-3" />

        <div class="param-group">
          <span class="text-caption font-weight-bold">
            <v-icon class="me-1" size="16">mdi-door-open</v-icon>
            门控条件 (Trainer Switch)</span>

          <v-switch
            v-model="trainerStoreCfg.gate.enabled"
            density="compact"
            :disabled="!trainerUsable"
            hide-details
          />
        </div>

        <div class="text-caption text-medium-emphasis mt-1">
          关闭 = 常开（教练层始终生效）；开启 = 仅当监视通道输出值落在区间内时生效。
        </div>

        <template v-if="trainerStoreCfg.gate.enabled">
          <v-row class="mt-1" dense>
            <v-col cols="12" md="4">
              <v-select
                v-model="trainerStoreCfg.gate.source_channel"
                density="compact"
                :disabled="!trainerUsable"
                hide-details
                item-title="title"
                item-value="value"
                :items="outputChannelOptions"
                label="监视通道"
                variant="outlined"
              />
            </v-col>

            <v-col cols="12" md="4">
              <v-slider
                v-model="trainerStoreCfg.gate.low"
                density="compact"
                :disabled="!trainerUsable"
                hide-details
                label="区间下限"
                :max="TRAINER_RAW_MAX"
                :min="TRAINER_RAW_MIN"
                step="1"
                thumb-label
              />
            </v-col>

            <v-col cols="12" md="4">
              <v-slider
                v-model="trainerStoreCfg.gate.high"
                density="compact"
                :disabled="!trainerUsable"
                hide-details
                label="区间上限"
                :max="TRAINER_RAW_MAX"
                :min="TRAINER_RAW_MIN"
                step="1"
                thumb-label
              />
            </v-col>
          </v-row>

          <div class="text-caption text-medium-emphasis">
            区间以输出原始值 (CRSF raw 172~1811, 中值 992 ≈ 1500μs) 计：
            {{ trainerStoreCfg.gate.low }} ~ {{ trainerStoreCfg.gate.high }}
          </div>
        </template>
      </v-sheet>

      <!-- 通道映射表 (EdgeTX Trainer 页样式) -->
      <v-sheet v-if="trainerStoreCfg" class="pa-3 mb-3" rounded="lg">
        <div class="param-group mb-2">
          <span class="text-caption font-weight-bold">
            <v-icon class="me-1" size="16">mdi-table-large</v-icon>
            通道映射</span>
        </div>

        <v-table class="trainer-table" density="compact">
          <thead>
            <tr>
              <th class="text-left">输出通道</th>
              <th class="text-left">教练通道</th>
              <th class="text-left">模式</th>
              <th class="text-left">权重</th>
            </tr>
          </thead>

          <tbody>
            <tr v-for="(row, idx) in trainerStoreCfg.channels" :key="idx">
              <td class="text-caption font-weight-bold">
                {{ channelPrimaryName(idx) }}
                <span class="text-medium-emphasis ms-1">{{ channelNumberLabel(idx) }}</span>
              </td>

              <td>
                <v-select
                  v-model="row.trainer_ch"
                  class="table-select"
                  density="compact"
                  :disabled="!trainerUsable"
                  hide-details
                  item-title="title"
                  item-value="value"
                  :items="trainerChOptions"
                  variant="outlined"
                />
              </td>

              <td>
                <v-select
                  v-model="row.mode"
                  class="table-select"
                  density="compact"
                  :disabled="!trainerUsable || row.trainer_ch === TRAINER_CH_OFF"
                  hide-details
                  item-title="title"
                  item-value="value"
                  :items="modeOptions"
                  variant="outlined"
                />
              </td>

              <td>
                <v-slider
                  v-model="row.weight"
                  class="table-slider"
                  density="compact"
                  :disabled="!trainerUsable || row.trainer_ch === TRAINER_CH_OFF || row.mode === 0"
                  hide-details
                  :max="100"
                  :min="0"
                  step="1"
                  thumb-label
                />
              </td>
            </tr>
          </tbody>
        </v-table>

        <div class="text-caption text-medium-emphasis mt-2">
          替换 = 教练值整体取代本机输出；叠加 = 本机输出 + 教练偏移量×权重。
          权重 0~100%，教练值为 CRSF raw，实时值按 μs 显示。
        </div>
      </v-sheet>

      <!-- 保存 -->
      <div v-if="trainerUsable && trainerStoreCfg" class="d-flex ga-2 mb-6">
        <v-btn color="primary" :loading="trainer.busy" variant="tonal" @click="onSave">
          保存教练配置
        </v-btn>

        <v-btn :disabled="trainer.busy" variant="tonal" @click="onReload">重新读取</v-btn>
      </div>
    </template>

    <!-- 页面提示 snackbar -->
    <v-snackbar
      v-model="noticeVisible"
      :color="noticeColor"
      :timeout="noticeTimeoutMs"
      variant="tonal"
    >
      {{ noticeText }}
    </v-snackbar>
  </div>
</template>

<script setup lang="ts">
  import { computed, onMounted, ref, watch } from 'vue'
  import { useNotice } from '@/composables/useNotice'
  import { useConfigStore } from '@/stores/config'
  import { useLicenseStore } from '@/stores/license'
  import { useSerialStore } from '@/stores/serial'
  import { useTrainerStore } from '@/stores/trainer'
  import { channelNumberLabel, channelPrimaryName } from '@/utils/channelName'
  import {
    defaultTrainerConfig, TRAINER_CH_OFF,
    type TrainerCfg,
  } from '@/utils/commands'

  // 教练链路值域（标准 CRSF 172~1811, 中值 992；与 crsf.ts 的 GP2RC 旧域 186~1796 不同）
  const TRAINER_RAW_MIN = 172
  const TRAINER_RAW_MAX = 1811

  const serial = useSerialStore()
  const configStore = useConfigStore()
  const license = useLicenseStore()
  const trainer = useTrainerStore()
  // notice 解构使用（模板内嵌套 ref 不自动解包）
  const { text: noticeText, color: noticeColor, visible: noticeVisible, show: noticeShow, timeoutMs: noticeTimeoutMs } = useNotice()

  // ── 能力位 ──
  const trainerSupported = computed(() => configStore.deviceInfo?.trainer_supported === true)
  const trainerUsable = computed(() =>
    trainerSupported.value && configStore.deviceInfo?.trainer_usable === true)

  // ── 槽位 ──
  const selectedSlot = ref(0)
  const slotOptions = computed(() => {
    const count = license.restricted ? 1 : (configStore.deviceInfo?.model_count ?? 1)
    return Array.from({ length: count }, (_, i) => ({
      title: `模型 ${i + 1}${configStore.config?.models?.[i]?.name ? ` · ${configStore.config.models[i].name}` : ''}`,
      value: i,
    }))
  })

  // ── 本地编辑副本 ──
  const trainerStoreCfg = ref<TrainerCfg | null>(null)

  async function loadFromDevice (): Promise<void> {
    await trainer.loadConfig(selectedSlot.value)
    trainerStoreCfg.value = trainer.cfg
      ? (structuredClone(trainer.cfg) as TrainerCfg)
      : defaultTrainerConfig()
  }

  // ── 下拉选项 ──
  const backendOptions = [
    // ★ 蓝牙教练后端已移除 (docs/plans/Trainer_Backpack_Plan.md, 固件值 0 解码时钳到 1)
    { title: '串口 SBUS/CRSF（待实现）', value: 1, disabled: true },
    { title: '单线 PPM（待实现）', value: 2, disabled: true },
  ]
  const modeOptions = [
    { title: '关闭 (Off)', value: 0 },
    { title: '替换 (Replace)', value: 1 },
    { title: '叠加 (Add)', value: 2 },
  ]
  const trainerChOptions = [
    { title: '关闭 (Off)', value: TRAINER_CH_OFF },
    ...Array.from({ length: 8 }, (_, i) => ({ title: `教练 CH${i + 1}`, value: i })),
  ]
  const outputChannelOptions = Array.from({ length: 16 }, (_, i) => ({
    title: `${channelPrimaryName(i)} · ${channelNumberLabel(i)}`,
    value: i,
  }))

  // ── 操作 ──
  async function onSave (): Promise<void> {
    if (!trainerStoreCfg.value) return
    const ok = await trainer.saveConfig(trainerStoreCfg.value)
    noticeShow(ok ? '教练配置已保存' : (trainer.error ?? '保存失败'),
               ok ? 'success' : 'error')
  }
  async function onReload (): Promise<void> {
    await loadFromDevice()
    noticeShow('已重新读取设备配置', 'info')
  }

  // ── 生命周期 ──
  onMounted(() => {
    void license.refresh()
    void loadFromDevice()
  })

  watch(selectedSlot, () => {
    void loadFromDevice()
  })
  watch(() => serial.connected, c => {
    if (c) {
      void loadFromDevice()
    } else {
      trainerStoreCfg.value = null
    }
  })
</script>

<style scoped>
.trainer-table :deep(.table-select) {
  max-width: 160px;
}
.trainer-table :deep(.table-slider) {
  max-width: 160px;
}
</style>
