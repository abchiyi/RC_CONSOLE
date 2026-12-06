<template>
  <!--
    底栏左槽常驻的系统状态指示器: CPU (双核) 与内存统一为「icon + 绿色进度条」。
    数据源: useSysStatsStore (2s 轮询, 与其他页共用同一份 store, startPolling
    内部有防重复)。轮询启停由 App.vue 按连接状态托管。
  -->
  <div class="sys-indicator">
    <!-- 未就绪 / 未连接: 灰占位, 避免布局跳动 -->
    <template v-if="!sysStats.ready || !sysStats.stats">
      <v-icon :size="15" class="sys-idle-icon">mdi-cpu-64-bit</v-icon>
      <span class="sys-label text-medium-emphasis">--</span>
    </template>

    <template v-else>
      <!-- CPU: 一个 cpu icon 分每核心一行 (C0/C1 标签 + 各自绿条) -->
      <v-tooltip location="top">
        <template #activator="{ props }">
          <div v-bind="props" class="sys-item">
            <v-icon :size="15" :color="cpuIconColor">mdi-cpu-64-bit</v-icon>
            <div class="sys-bars">
              <div v-for="(cpu, i) in sysStats.stats.cpu" :key="i" class="sys-bar-row">
                <span class="sys-core-tag">C{{ i }}</span>
                <v-progress-linear
                  :model-value="cpu"
                  color="success"
                  height="5"
                  rounded
                  class="sys-bar"
                />
              </div>
            </div>
          </div>
        </template>
        <div v-for="(cpu, i) in sysStats.stats.cpu" :key="i">CPU{{ i }}: {{ cpu }}%</div>
      </v-tooltip>

      <!-- 内存: memory icon + 已用堆绿条 + 辅助文本 -->
      <v-tooltip location="top">
        <template #activator="{ props }">
          <div v-bind="props" class="sys-item">
            <v-icon :size="15" :color="memIconColor">mdi-memory</v-icon>
            <v-progress-linear
              v-if="memTotalKB"
              :model-value="memRatio"
              color="success"
              height="12"
              rounded
              class="sys-bar sys-bar-single"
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

  /** 双核平均占用 (进度条旁的数值) */
  const cpuAvg = computed(() => {
    const cpus = sysStats.stats?.cpu ?? []
    if (cpus.length === 0) return 0
    return Math.round(cpus.reduce((a, b) => a + b, 0) / cpus.length)
  })

  /** icon 告警色: 任一核 >80 红 / 平均 >50 橙 */
  const cpuIconColor = computed(() => {
    const cpus = sysStats.stats?.cpu ?? []
    if (cpus.some(v => v > 80)) return 'error'
    return cpuAvg.value > 50 ? 'warning' : 'primary'
  })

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

  /** icon 告警色: 空闲堆 <24KB (低堆告警阈值) 转 error */
  const memIconColor = computed(() => {
    const free = sysStats.stats?.free_heap ?? 0
    return free < 24 * 1024 ? 'error' : 'primary'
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
  gap: 14px;
}

.sys-item {
  display: flex;
  align-items: center;
  gap: 5px;
}

/* CPU 双核条: 上下堆叠, 每行 = C 标签 + 各自绿条 */
.sys-bars {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sys-bar-row {
  display: flex;
  align-items: center;
  gap: 3px;
}

.sys-core-tag {
  font-size: 8px;
  line-height: 1;
  font-weight: 600;
  color: rgba(var(--v-theme-on-surface), 0.55);
  width: 12px;
  text-align: right;
}

/* 统一进度条宽度 */
.sys-bar {
  width: 52px;
}

.sys-bar-single {
  height: 14px; /* 单条(内存)稍高, 视觉与双条组等高 */
}

.sys-idle-icon {
  color: rgba(var(--v-theme-on-surface), 0.3);
}

.sys-label {
  font-size: 11px;
  line-height: 1;
  color: rgba(var(--v-theme-on-surface), 0.7);
  font-variant-numeric: tabular-nums;
}

/* 窄屏只留 icon + 进度条, 隐藏数值 */
@media (max-width: 600px) {
  .sys-label {
    display: none;
  }
}
</style>
