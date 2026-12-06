<template>
  <!--
    底栏左槽常驻的系统状态指示器: CPU (双核) 与内存统一为「icon + 绿色进度条」。
    icon 采用白色 glyph + 琥珀色圆底 (品牌色, 深浅主题下均清晰 —— 纯白 glyph
    在浅色底上会隐形, 必须配深色底); 告警态圆底转红/橙, 白色 glyph 不变。
    数据源: useSysStatsStore (2s 轮询, 轮询启停由 App.vue 按连接状态托管)。
  -->
  <div class="sys-indicator">
    <!-- 未就绪 / 未连接: 灰占位, 避免布局跳动 -->
    <template v-if="!sysStats.ready || !sysStats.stats">
      <v-avatar :size="22" class="sys-avatar sys-idle-avatar">
        <v-icon size="15">mdi-cpu-32-bit</v-icon>
      </v-avatar>
      <span class="sys-label text-medium-emphasis">--</span>
    </template>

    <template v-else>
      <!-- CPU: 白色 cpu icon (琥珀底) + 每核心一行 (C0/C1 标签 + 各自绿条) -->
      <v-tooltip location="top">
        <template #activator="{ props }">
          <div v-bind="props" class="sys-item">
            <v-avatar :size="22" :color="cpuAvatarColor" class="sys-avatar">
              <v-icon size="15" color="white">mdi-cpu-32-bit</v-icon>
            </v-avatar>
            <div class="sys-bars">
              <div v-for="(cpu, i) in sysStats.stats.cpu" :key="i" class="sys-bar-row">
                <span class="sys-core-tag">C{{ i }}</span>
                <v-progress-linear
                  :model-value="cpu"
                  color="success"
                  height="6"
                  rounded
                  class="sys-bar"
                />
              </div>
            </div>
          </div>
        </template>
        <div v-for="(cpu, i) in sysStats.stats.cpu" :key="i">CPU{{ i }}: {{ cpu }}%</div>
      </v-tooltip>

      <!-- 内存: 白色 memory icon (琥珀底) + 已用堆绿条 + 辅助文本 -->
      <v-tooltip location="top">
        <template #activator="{ props }">
          <div v-bind="props" class="sys-item">
            <v-avatar :size="22" :color="memAvatarColor" class="sys-avatar">
              <v-icon size="15" color="white">mdi-memory</v-icon>
            </v-avatar>
            <v-progress-linear
              v-if="memTotalKB"
              :model-value="memRatio"
              color="success"
              height="6"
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

  /** 双核平均占用 */
  const cpuAvg = computed(() => {
    const cpus = sysStats.stats?.cpu ?? []
    if (cpus.length === 0) return 0
    return Math.round(cpus.reduce((a, b) => a + b, 0) / cpus.length)
  })

  /** CPU 圆底告警色: 任一核 >80 红 / 平均 >50 橙 / 平时琥珀品牌色 */
  const cpuAvatarColor = computed(() => {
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

  /** 内存圆底告警色: 空闲堆 <24KB (低堆告警阈值) 红 / 平时琥珀品牌色 */
  const memAvatarColor = computed(() => {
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
  gap: 6px;
}

/* icon 圆底: 白色 glyph 的承载面, 深浅主题下均清晰 */
.sys-avatar {
  flex: none;
}

.sys-idle-avatar {
  background: rgba(var(--v-theme-on-surface), 0.15);
}

/* CPU 双核条: 上下堆叠, 每行 = C 标签 + 各自绿条 (统一 6px 高) */
.sys-bars {
  display: flex;
  flex-direction: column;
  gap: 3px;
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

/* 统一进度条宽度 (高度统一 6px, 模板内指定) */
.sys-bar {
  width: 52px;
}

.sys-indicator :deep(.v-progress-linear) {
  opacity: 0.9;
}

.sys-label {
  font-size: 11px;
  line-height: 1;
  color: rgba(var(--v-theme-on-surface), 0.7);
  font-variant-numeric: tabular-nums;
}

/* 窄屏只留 icon + 进度条, 隐藏数值 */
@media (max-width: 600px) {
  .sys-label,
  .sys-core-tag {
    display: none;
  }
}
</style>
