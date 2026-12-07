/**
 * 基础信息帧 (STREAM content_type=7) 的到达跟踪
 *
 * 固件在任一页面流运行期间每秒推一帧基础信息 (链路 / 电量 / CPU·内存), 顶栏与工具栏都由它驱动,
 * 各页面不必再各自轮询。本 store 只回答一个问题: 「基础帧还在来吗?」
 * 中断超过 STALE_MS 即 stale → 各显示位退化为 '--' (仅支持新协议固件, 不做命令轮询兜底)。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

/** 超过这么久没有新基础帧即视为「基础流中断」(固件周期 1s, 留 3 个周期的抖动余量) */
const STALE_MS = 3000

export const useBaseInfoStore = defineStore('baseInfo', () => {
  /** 最近一帧基础信息的本地到达时刻 (ms); 0 = 本次连接尚未收到过 */
  const lastAt = ref(0)
  /** 1s 心跳: 让 stale 这类依赖「当前时间」的计算能周期性重算 */
  const tick = ref(0)

  const seen = computed(() => lastAt.value > 0)
  const stale = computed(() => {
    void tick.value
    return seen.value && Date.now() - lastAt.value > STALE_MS
  })

  function mark(): void {
    lastAt.value = Date.now()
  }

  /** 启动心跳 (幂等); 页面/store 卸载或断开时调用 stopTick */
  let timer: ReturnType<typeof setInterval> | null = null
  function startTick(): void {
    if (timer !== null) return
    timer = setInterval(() => { tick.value++ }, 1000)
  }
  function stopTick(): void {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  /** 断连清理 */
  function reset(): void {
    stopTick()
    lastAt.value = 0
  }

  return { lastAt, seen, stale, mark, startTick, stopTick, reset }
})
