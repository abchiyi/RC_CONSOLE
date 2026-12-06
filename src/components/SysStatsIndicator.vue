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

      <!-- 内存: 图标 + 空闲堆 KB, tooltip 带完整三项 -->
      <v-tooltip location="top">
        <template #activator="{ props }">
          <div v-bind="props" class="sys-mem">
            <v-icon :size="16" :color="memColor">mdi-memory</v-icon>
            <span class="sys-label">{{ heapKB?.free }}K</span>
          </div>
        </template>
        空闲堆 {{ heapKB?.free }} KB · 最大块 {{ heapKB?.largest }} KB · 历史最低 {{ heapKB?.min }} KB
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

  /** 内存告警色: 空闲堆 <24KB (低堆告警阈值) 转 error */
  const memColor = computed(() => {
    const free = sysStats.stats?.free_heap ?? 0
    return free < 24 * 1024 ? 'error' : 'primary'
  })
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
