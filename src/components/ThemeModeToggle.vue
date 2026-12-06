<template>
  <div class="theme-toggle">
    <v-tooltip v-for="o in OPTIONS" :key="o.value" location="top" :text="o.label">
      <template #activator="{ props }">
        <v-btn
          v-bind="props"
          :icon="o.icon"
          variant="text"
          size="small"
          :color="themeStore.mode === o.value ? 'primary' : undefined"
          @click="onSelect(o.value)"
        />
      </template>
    </v-tooltip>
  </div>
</template>

<script setup lang="ts">
/**
 * ThemeModeToggle.vue — 亮 / 跟随系统 / 暗 三段开关 (单行图标按钮)
 *
 * 只负责「把用户选择写进 store」，不直接改 Vuetify：
 * 下发统一由 App.vue 的 watchEffect 完成，避免多处写 theme.global.name 打架。
 * 侧栏风格: 无外框容器, 三枚 text 图标按钮等距单行, 选中项 primary 高亮。
 */
  import { useThemeStore } from '@/stores/theme'
  import { isThemeMode, type ThemeMode } from '@/utils/themePreference'

  const OPTIONS: { value: ThemeMode, icon: string, label: string }[] = [
    { value: 'light', icon: 'mdi-white-balance-sunny', label: '始终亮色' },
    { value: 'system', icon: 'mdi-laptop', label: '跟随系统' },
    { value: 'dark', icon: 'mdi-weather-night', label: '始终暗色' },
  ]

  const themeStore = useThemeStore()

  /** 收窄后再入 store，避免非法值污染持久化偏好 */
  function onSelect (v: ThemeMode): void {
    if (isThemeMode(v)) themeStore.setMode(v)
  }
</script>

<style scoped>
/* 单行等距铺满父容器 (侧栏内容宽度), 选中段 primary 色由 v-btn 提供 */
.theme-toggle {
  display: flex;
  align-items: center;
  justify-content: space-around;
  width: 100%;
}
</style>
