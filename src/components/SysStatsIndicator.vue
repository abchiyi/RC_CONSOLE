<template>
  <!--
    底栏左槽常驻的系统状态指示器: CPU0/CPU1 环形进度 + 内存空闲量。
    数据源: useSysStatsStore (2s 轮询, 与「系统」页共用同一份 store,
    startPolling 内部有防重复, 两处共存安全)。轮询启停由 App.vue 按
    连接状态托管 (比挂在组件 onMounted/onUnmounted 更稳 —— 底栏组件
    切页不卸载, 断连时统一收口)。
  -->
  <div class="sys-indicator">
    <!-- 未就绪 / 未连接: 灰点占位, 避免布局跳动 -->
    <template v-if="!sysStats.ready || !sysStats.stats">
      <v-progress-circular indeterminate :size="14" :width="2" class="sys-cpu-ring sys-idle" />
      <span class="sys-label text-medium-emphasis">--</span>
    </template>

    <template v-else>
      <!-- CPU0 / CPU1: 小环形进度, 中心小字号标核号, 数值放 tooltip -->
      <v-tooltip v-for="(cpu, i) in sysStats.stats.cpu" :key="i" location="top">
        <template #activator="{ props }">
          <div v-bind="props" class="sys-cpu">
            <v-progress-circular
              :model-value="cpu"
              :size="18"
              :width="2"
              :color="cpuColor(cpu)"
              class="sys-cpu-ring"
            >
              <span class="sys-cpu-core">{{ i }}</span>
            </v-progress-circular>
            <span class="sys-label">{{ cpu }}%</span>
          </div>
        </template>
        CPU{{ i }}: {{ cpu }}%
      </v-tooltip>

      <!-- 内存: 绿色小进度条表示已用堆 (used/total) + 辅助文本 "空闲/总量 KB"; tooltip 带完整四项 -->
      <v-tooltip location="top">
        <template #activator="{ props }">
          <div v-bind="props" class="sys-mem">
            <v-progress-linear
              v-if="memTotalKB"
              :model-value="memRatio"
              color="success"
              height="6"
              rounded
              class="sys-mem-bar"
            />
            <span class="sys-label">{{ memText }}</span>
          </div>
        </template>
        <template v-if="memTotalKB">
          已用 {{ memRatio.toFixed(0) }}% · 空闲堆 {{ heapKB?.free }} / {{ memTotalKB }} KB
        </template>
        <template v-else>空闲堆 {{ heapKB?.free }} KB</template>
        · 最大块 {{ heapKB?.largest }} KB · 历史最低 {{ heapKB?.min }} KB
      </v-tooltip>
    </template>
  </div>
</template>

<script setup lang="ts">
  import { computed } from 'vue'
  import { useSysStatsStore } from '@/stores/sysStats'

  const sysStats = useSysStatsStore()
  const heapKB = computed(() => sysStats.heapKB)

  /** CPU 颜色阈值: >80 红 / >50 橙 / 其余主色 (与 elrs 页信号强度约定一致) */
  function cpuColor (v: number): string {
    if (v > 80) return 'error'
    if (v > 50) return 'warning'
    return 'primary'
  }

  /** heap 总量 (KB); 旧固件未上报时为 null → 不渲染进度条 */
  const memTotalKB = computed(() => {
    const total = sysStats.stats?.total_heap ?? 0
    return total > 0 ? Math.round(total / 1024) : null
  })

  /** 已使用堆比例 0~100 (进度条 model-value: 绿条表示已用部分) */
  const memRatio = computed(() => {
    const s = sysStats.stats
    if (!s || !s.total_heap) return 0
    const used = s.total_heap - s.free_heap
    return Math.min(100, Math.max(0, (used / s.total_heap) * 100))
  })

  /** 辅助文本: "60.7/265K" (总量未知时退化为 "60.7K") */
  const memText = computed(() =>
    memTotalKB.value ? `${heapKB.value?.free}/${memTotalKB.value}K` : `${heapKB.value?.free}K`,
  )
</script>

<style scoped>
.sys-indicator {
  display: flex;
  align-items: center;
  gap: 10px;
}

.sys-cpu,
.sys-mem {
  display: flex;
  align-items: center;
  gap: 4px;
}

/* 内存剩余进度条: 小而扁, 与文本等高排列 */
.sys-mem-bar {
  width: 44px;
}

.sys-cpu-core {
  font-size: 8px;
  line-height: 1;
  font-weight: 600;
  color: rgba(var(--v-theme-on-surface), 0.7);
}

.sys-cpu-ring.sys-idle {
  color: rgba(var(--v-theme-on-surface), 0.3);
}

.sys-label {
  font-size: 11px;
  line-height: 1;
  color: rgba(var(--v-theme-on-surface), 0.7);
  font-variant-numeric: tabular-nums;
}

/* 窄屏只留环形/图标, 隐藏数值 */
@media (max-width: 600px) {
  .sys-label {
    display: none;
  }
}
</style>
