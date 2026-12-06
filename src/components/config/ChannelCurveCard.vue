<template>
  <!-- 通道级输出响应曲线: 开关 + 单曲线 SVG (可拖控制点) + 预设 + 原始/映射输出实时指示器 -->
  <v-sheet rounded="lg" class="pa-3 mb-3 curve-card" :class="{ 'curve-active': ch.curve_enabled }">
    <div class="param-group">
      <span class="text-caption font-weight-bold">
        <v-icon size="16" class="me-1">mdi-tune-variant</v-icon>
        输出响应曲线 (通道级)</span>
      <v-switch v-model="ch.curve_enabled" density="compact" hide-details />
    </div>

    <v-expand-transition>
      <div v-if="ch.curve_enabled">
        <v-divider class="my-2" />
        <div class="d-flex align-center ga-2 mb-2 flex-wrap">
          <span class="text-caption text-medium-emphasis flex-grow-1">
            cubic-bezier 作用于输出偏移 [-100,100]，奇函数对称；拖动控制点实时生效。
          </span>
          <v-menu>
            <template v-slot:activator="{ props }">
              <v-btn v-bind="props" size="x-small" variant="tonal" color="primary" prepend-icon="mdi-shimmer">预设</v-btn>
            </template>
            <v-list density="compact">
              <v-list-item v-for="p in PRESETS" :key="p.id" @click="applyPreset(p.curve)">
                <v-list-item-title>{{ p.label }}</v-list-item-title>
              </v-list-item>
            </v-list>
          </v-menu>
        </div>

        <div class="curve-body">
          <div class="curve-overlay-wrap">
            <svg ref="svgRef" class="curve-overlay" viewBox="-28 -118 158 146" preserveAspectRatio="xMidYMid meet"
              @pointermove="onControlMove" @pointerup="onControlUp" @pointercancel="onControlUp">
              <g class="curve-axis" stroke-width="1.5">
                <line x1="0" y1="-100" x2="0" y2="0" />
                <line x1="0" y1="0" x2="100" y2="0" />
              </g>
              <g class="curve-grid" stroke-width="1">
                <line x1="0" y1="-100" x2="100" y2="-100" />
                <line x1="0" y1="-75" x2="100" y2="-75" />
                <line x1="0" y1="-50" x2="100" y2="-50" />
                <line x1="0" y1="-25" x2="100" y2="-25" />
                <line x1="25" y1="-100" x2="25" y2="0" />
                <line x1="50" y1="-100" x2="50" y2="0" />
                <line x1="75" y1="-100" x2="75" y2="0" />
                <line x1="100" y1="-100" x2="100" y2="0" />
              </g>
              <line class="curve-baseline" x1="0" y1="0" x2="100" y2="-100" stroke-width="1.5" stroke-dasharray="4 4" />
              <path :d="pathStr(curvePoints())" fill="none" stroke="rgb(var(--v-theme-primary))" stroke-width="1.5" />
              <!-- 实时映射点: x=原始输出偏移, y=映射输出偏移 (实时指示; transform 平移可被 CSS 过渡) -->
              <g v-if="liveValid">
                <line class="live-guide" :x1="mappedX" :y1="0" :x2="mappedX" :y2="-mappedY" />
                <line class="live-guide" :x1="0" :y1="-mappedY" :x2="mappedX" :y2="-mappedY" />
                <circle class="live-dot" cx="0" cy="0" r="3.5" :style="liveDotStyle" />
              </g>
              <g>
                <line class="ctrl-guide" x1="0" y1="0" :x2="controlPoints[0].x" :y2="controlPoints[0].y"
                  stroke-width="0.75" stroke-dasharray="3 3" />
                <line class="ctrl-guide" x1="100" y1="-100" :x2="controlPoints[1].x" :y2="controlPoints[1].y"
                  stroke-width="0.75" stroke-dasharray="3 3" />
                <circle v-for="cp in controlPoints" :key="cp.id" :cx="cp.x" :cy="cp.y" r="6"
                  fill="rgba(var(--v-theme-on-surface),0.15)" stroke-width="1" class="ctrl-dot"
                  @pointerdown="onControlDown(cp.id, $event)" />
              </g>
              <g class="axis-labels" font-size="8">
                <text x="0" y="-106" text-anchor="middle">输出</text>
                <text x="115" y="8" text-anchor="middle">输入</text>
              </g>
              <!-- 刻度: Y 轴左侧数值标签 + 小刻度线 -->
              <g class="ticks" font-size="8">
                <g v-for="t in yTicks" :key="'y' + t.value">
                  <line :x1="-3" :x2="0" :y1="t.y" :y2="t.y" />
                  <text :x="-5" :y="t.y + 3" text-anchor="end" :class="tickClass(t.value)">{{ t.value }}</text>
                </g>
              </g>
              <!-- 刻度: X 轴底部数值标签 + 小刻度线 -->
              <g class="ticks" font-size="8">
                <g v-for="t in xTicks" :key="'x' + t.value">
                  <line :x1="t.x" :x2="t.x" :y1="0" :y2="3" />
                  <text :x="t.x" :y="13" text-anchor="middle" :class="tickClass(t.value)">{{ t.value }}</text>
                </g>
              </g>
            </svg>
          </div>

          <div class="live-panel">
            <span class="live-title">
              <v-icon size="15" class="me-1">mdi-speedometer</v-icon>
              实时输出指示
            </span>
            <div class="live-row">
              <span class="live-label">原始输出</span>
              <div class="live-track">
                <div class="live-center" />
                <div class="live-fill raw" :style="rawBarStyle" />
              </div>
              <b>{{ liveValid ? Math.round(rawOffset) : '--' }}</b>
            </div>
            <div class="live-row">
              <span class="live-label">映射输出</span>
              <div class="live-track">
                <div class="live-center" />
                <div class="live-fill mapped" :style="mappedBarStyle" />
              </div>
              <b>{{ liveValid ? Math.round(mappedOffset) : '--' }}</b>
            </div>
          </div>
        </div>
      </div>
    </v-expand-transition>
  </v-sheet>
</template>

<script setup lang="ts">
import { ref, computed, onBeforeUnmount } from 'vue'
import { useChannelStore } from '@/stores/channels'
import { rawToUs, RAW_CENTER } from '@/utils/crsf'
import type { ModelChannel } from '@/stores/config'

const props = defineProps<{ ch: ModelChannel; channelIndex: number }>()

const chStore = useChannelStore()

const PRESETS: { id: string; label: string; curve: { x1: number; y1: number; x2: number; y2: number } }[] = [
  { id: 'linear', label: '线性', curve: { x1: 50, y1: 50, x2: 50, y2: 50 } },
  { id: 'exp', label: '指数（缓起步）', curve: { x1: 40, y1: 10, x2: 90, y2: 70 } },
  { id: 'log', label: '对数（快起步）', curve: { x1: 10, y1: 60, x2: 50, y2: 95 } },
  { id: 's', label: 'S 曲线', curve: { x1: 25, y1: 15, x2: 75, y2: 85 } },
]

function applyPreset(c: { x1: number; y1: number; x2: number; y2: number }): void {
  props.ch.curve_x1 = c.x1
  props.ch.curve_y1 = c.y1
  props.ch.curve_x2 = c.x2
  props.ch.curve_y2 = c.y2
}

// ---- cubic-bezier (与固件 eval_curve 同算法) ----
function bezierX(t: number, x1: number, x2: number): number {
  const mt = 1 - t
  return 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t
}
function bezierY(t: number, y1: number, y2: number): number {
  const mt = 1 - t
  return 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t
}
function solveT(x: number, x1: number, x2: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  let lo = 0
  let hi = 1
  for (let i = 0; i < 12; i++) {
    const t = (lo + hi) / 2
    if (bezierX(t, x1, x2) < x) lo = t
    else hi = t
  }
  return (lo + hi) / 2
}
/** 由输出 y 反解 t (y1,y2≥0 ⇒ y(t) 单调) → 再求原始输入 x; 奇对称 */
function solveTFromY(y: number, y1: number, y2: number): number {
  if (y <= 0) return 0
  if (y >= 1) return 1
  let lo = 0
  let hi = 1
  for (let i = 0; i < 12; i++) {
    const t = (lo + hi) / 2
    if (bezierY(t, y1, y2) < y) lo = t
    else hi = t
  }
  return (lo + hi) / 2
}
function clampY(v: number): number {
  return Math.max(0, Math.min(100, v))
}
/** 仅正向 [0,100] 采样 → SVG 点 (y 翻转); 负半周由固件奇对称 */
function curvePoints(): [number, number][] {
  const c = curCurve()
  const pts: [number, number][] = []
  for (let x = 0; x <= 100; x += 2) {
    const t = solveT(x / 100, c.x1 / 100, c.x2 / 100)
    const y = clampY(bezierY(t, c.y1 / 100, c.y2 / 100) * 100)
    pts.push([x, -y])
  }
  return pts
}
function pathStr(p: [number, number][]): string {
  return p.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(' ')
}

function curCurve(): { x1: number; y1: number; x2: number; y2: number } {
  return {
    x1: props.ch.curve_x1 ?? 50,
    y1: props.ch.curve_y1 ?? 50,
    x2: props.ch.curve_x2 ?? 50,
    y2: props.ch.curve_y2 ?? 50,
  }
}

// ---- 实时指示: 直接订阅单通道原始值 (绕开 activeChannels 全量重建), μs → 输出偏移百分比 ----
const liveValid = computed(() => (chStore.sources[props.channelIndex] ?? 'NONE') !== 'NONE')
const liveValueUs = computed(() => rawToUs(chStore.channels[props.channelIndex] ?? RAW_CENTER))
/** 实时输出偏移百分比 (映射输出, 曲线后), -100..100 */
const mappedOffset = computed(() => {
  if (!liveValid.value) return 0
  const center = props.ch.output_center ?? 991
  const up = (props.ch.output_max ?? 1796) - center
  const down = center - (props.ch.output_min ?? 186)
  const range = (liveValueUs.value >= center) ? up : down
  if (range <= 0) return 0
  return Math.max(-100, Math.min(100, (liveValueUs.value - center) * 100 / range))
})
/** 原始输出偏移百分比 (曲线前): 由映射值反解 bezier (奇对称) */
const rawOffset = computed(() => {
  const m = mappedOffset.value
  const sign = m < 0 ? -1 : 1
  const c = curCurve()
  const y = Math.abs(m) / 100
  const t = solveTFromY(y, clampY(c.y1) / 100, clampY(c.y2) / 100)
  const x = bezierX(t, c.x1 / 100, c.x2 / 100) * 100
  return sign * Math.max(-100, Math.min(100, x))
})
const mappedX = computed(() => Math.abs(rawOffset.value))
const mappedY = computed(() => Math.abs(mappedOffset.value))

/** 居中零点条形样式: 偏移 s∈[-100,100] → 从中点向左/右填充 */
function signedBar(s: number): { left: string; width: string } {
  const pct = Math.max(-100, Math.min(100, s)) / 2 // 半宽 50%
  return pct >= 0
    ? { left: '50%', width: `${pct}%` }
    : { left: `${50 + pct}%`, width: `${-pct}%` }
}
const rawBarStyle = computed(() => signedBar(rawOffset.value))
const mappedBarStyle = computed(() => signedBar(mappedOffset.value))
/** 实时点: transform 平移 (SVG 坐标即 px), 配合 CSS transition 平滑 */
const liveDotStyle = computed(() => ({
  transform: `translate(${mappedX.value}px, ${-mappedY.value}px)`,
  transition: 'transform 60ms linear',
}))

// ---- 控制点拖动: 松手后由页面 editChannels 深度监听防抖写设备 ----
const svgRef = ref<SVGSVGElement | null>(null)
const dragging = ref<'p1' | 'p2' | null>(null)
type CtrlPt = { id: 'p1' | 'p2'; x: number; y: number }
const controlPoints = computed<[CtrlPt, CtrlPt]>(() => {
  const c = curCurve()
  return [
    { id: 'p1', x: c.x1, y: -clampY(c.y1) },
    { id: 'p2', x: c.x2, y: -clampY(c.y2) },
  ]
})
const VB = { x: -28, y: -118, w: 158, h: 146 }
// 刻度定义 (仅正向 [0,100] 象限; viewBox 四周已留白给刻度标签与控制点)
const TICKS = [0, 25, 50, 75, 100]
const yTicks = TICKS.map(v => ({ value: v, y: -v }))
const xTicks = TICKS.map(v => ({ value: v, x: v }))
const tickClass = (v: number): string =>
  v === 0 ? 'tick-zero' : v === 100 ? 'tick-hl' : ''
function svgToValue(e: PointerEvent): [number, number] {
  const svg = svgRef.value
  if (!svg) return [0, 0]
  const rect = svg.getBoundingClientRect()
  const scale = Math.min(rect.width / VB.w, rect.height / VB.h)
  const offX = (rect.width - VB.w * scale) / 2
  const offY = (rect.height - VB.h * scale) / 2
  const vx = (e.clientX - rect.left - offX) / scale + VB.x
  const vy = -((e.clientY - rect.top - offY) / scale + VB.y)
  return [vx, vy]
}
function onControlDown(which: 'p1' | 'p2', e: PointerEvent): void {
  dragging.value = which
  ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
  e.preventDefault()
}
function onControlMove(e: PointerEvent): void {
  if (!dragging.value) return
  const [vx, vy] = svgToValue(e)
  const x = Math.round(Math.min(100, Math.max(0, vx)))
  const y = Math.round(Math.min(100, Math.max(0, vy)))
  if (dragging.value === 'p1') {
    props.ch.curve_x1 = x
    props.ch.curve_y1 = y
  } else {
    props.ch.curve_x2 = x
    props.ch.curve_y2 = y
  }
}
function onControlUp(): void {
  dragging.value = null
}

onBeforeUnmount(() => {
  dragging.value = null
})
</script>

<style scoped>
.curve-card {
  transition: border-color 0.3s;
}
.curve-active {
  border-color: rgb(var(--v-theme-primary)) !important;
}
.param-group {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.curve-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.curve-overlay-wrap {
  background: rgba(var(--v-theme-on-surface), 0.04);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  justify-content: center;
}
.curve-overlay {
  width: 100%;
  max-width: 280px;
  height: auto;
  display: block;
  touch-action: none;
  cursor: crosshair;
}
.curve-overlay .curve-axis {
  stroke: rgba(var(--v-theme-on-surface), 0.45);
}
.curve-overlay .curve-grid line {
  stroke: rgba(var(--v-theme-on-surface), 0.1);
}
.curve-overlay .curve-baseline {
  stroke: rgba(var(--v-theme-on-surface), 0.45);
}
.curve-overlay .ctrl-guide {
  stroke: rgb(var(--v-theme-on-surface));
  stroke-opacity: 0.35;
}
.curve-overlay .ctrl-dot {
  fill: rgba(var(--v-theme-on-surface), 0.15);
  stroke: rgba(var(--v-theme-on-surface), 0.55);
}
.curve-overlay .live-guide {
  stroke: rgba(var(--v-theme-primary), 0.4);
  stroke-width: 0.75;
  stroke-dasharray: 2 2;
}
.curve-overlay .live-dot {
  fill: rgb(var(--v-theme-primary));
}
.curve-overlay .axis-labels text {
  fill: rgba(var(--v-theme-on-surface), 0.6);
}
.curve-overlay .ticks line {
  stroke: rgba(var(--v-theme-on-surface), 0.35);
  stroke-width: 1;
}
.curve-overlay .ticks text {
  fill: rgba(var(--v-theme-on-surface), 0.55);
  font-family: 'Cascadia Mono', 'Consolas', monospace;
}
.curve-overlay text.tick-zero {
  fill: rgb(var(--v-theme-primary));
  font-weight: 700;
}
.curve-overlay text.tick-hl {
  fill: rgb(var(--v-theme-on-surface));
  font-weight: 700;
}
.ctrl-dot {
  cursor: grab;
  pointer-events: all;
}
.ctrl-dot:active {
  cursor: grabbing;
}

/* 实时输出指示: 居中零点条形 (±100 量程) */
.live-panel {
  background: rgba(var(--v-theme-on-surface), 0.04);
  border-radius: 8px;
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.live-title {
  display: inline-flex;
  align-items: center;
  font-size: 12px;
  color: rgba(var(--v-theme-on-surface), 0.7);
}
.live-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: rgba(var(--v-theme-on-surface), 0.75);
}
.live-row b {
  width: 30px;
  text-align: right;
  font-family: 'Cascadia Mono', 'Consolas', monospace;
  flex-shrink: 0;
}
.live-label {
  width: 56px;
  color: rgba(var(--v-theme-on-surface), 0.6);
  flex-shrink: 0;
}
.live-track {
  flex: 1;
  position: relative;
  height: 10px;
  border-radius: 5px;
  background: rgba(var(--v-theme-on-surface), 0.1);
  overflow: hidden;
}
.live-center {
  position: absolute;
  left: 50%;
  top: 0;
  bottom: 0;
  width: 1px;
  background: rgba(var(--v-theme-on-surface), 0.4);
}
.live-fill {
  position: absolute;
  top: 0;
  bottom: 0;
  transition: left 60ms linear, width 60ms linear;
}
.live-fill.raw {
  background: rgba(var(--v-theme-on-surface), 0.45);
}
.live-fill.mapped {
  background: rgb(var(--v-theme-primary));
}

@media (min-width: 720px) {
  .curve-body {
    flex-direction: row;
    align-items: stretch;
  }
  .curve-overlay-wrap {
    flex: 1 1 auto;
    min-width: 0;
  }
  .live-panel {
    flex: 0 0 280px;
    justify-content: center;
  }
}
</style>
