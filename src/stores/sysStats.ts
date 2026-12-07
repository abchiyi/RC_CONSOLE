/**
 * 设备状态 Store
 * 轮询 CMD_GET_SYS_STATS: 双核 CPU 占用 + 堆内存 (空闲/最大块/最小值)
 *
 * CPU% 计算在**前端差分**: 固件只回累计空闲运行计数 (FreeRTOS run-time counter,
 * esp_timer µs 时源) 与墙钟, 两次轮询间 usage = 1 - Δidle/Δwall。
 * 首帧无基准 → 显示 0% 且标记未就绪; 断连重连后计数器不清零, 差分仍然有效
 * (只有 Δwall ≤ 0 或 Δidle > Δwall 的异常样本被丢弃)。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { serialService } from '@/services/SerialService'
import { useSerialStore } from '@/stores/serial'
import { RequestResponseHandler } from '@/utils/requestResponse'

export interface SysStats {
  /** CPU 占用率 0~100 (%), 下标 = 核号 */
  cpu: number[]
  /** 空闲堆 (B) */
  free_heap: number
  /** 最大连续空闲块 (B, 抗碎片的真实可分配量) */
  largest_block: number
  /** 历史最低空闲堆 (B) */
  min_free_heap: number
  /** 内部 SRAM heap 总量 (B; 旧固件无此字段为 0 → 进度条不可用, 仅文本) */
  total_heap: number
}

export const useSysStatsStore = defineStore('sysStats', () => {
  const rr = new RequestResponseHandler()

  const stats = ref<SysStats | null>(null)
  /** 首帧采样尚未完成 (无差分基准), CPU% 显示为 -- */
  const ready = ref(false)

  /** 上一帧样本 (差分基准) */
  let last: { wall_us: number, cores: number[] } | null = null

  const POLL_MS = 2000

  function handleResponse (json: Record<string, unknown>): void {
    if (json.cmd !== 'get_sys_stats') return
    applySample(json)
    rr.tryResolve('get_sys_stats')
  }

  /**
   * 录入一次系统状态采样。命令响应 (get_sys_stats) 与基础信息帧 (content_type=7 的系统块) 共用:
   * CPU% 不是单帧可得的量, 由相邻两次采样的空闲计数差分得到, 所以只认采样、不关心来源。
   */
  function applySample (sample: Record<string, unknown>): void {
    const wall_us = sample.wall_us as number | undefined
    const cores = sample.cores as number[] | undefined
    if (typeof wall_us !== 'number' || !Array.isArray(cores)) return

    if (last !== null && wall_us > last.wall_us) {
      const dWall = wall_us - last.wall_us
      const cpu = cores.map((idle, i) => {
        const dIdle = idle - (last!.cores[i] ?? idle)
        // 异常样本 (计数器回绕/乱序) 丢弃, 显示上一值 —— 简单起见按 0 占用处理
        if (dIdle < 0 || dIdle > dWall) return 0
        return Math.round((1 - dIdle / dWall) * 100)
      })
      stats.value = {
        cpu,
        free_heap: sample.free_heap as number,
        largest_block: sample.largest_block as number,
        min_free_heap: sample.min_free_heap as number,
        total_heap: (sample.total_heap as number) ?? 0,
      }
      ready.value = true
    }
    last = { wall_us, cores: [...cores] }
  }

  let pollTimer: ReturnType<typeof setInterval> | null = null

  /** 单次拉取系统状态 (旧固件无基础信息帧时的兜底; 超时静默) */
  async function pollOnce (): Promise<void> {
    const p = rr.wait('get_sys_stats', 1500)
    await serialService.sendCommand('get_sys_stats')
    try { await p } catch { /* 轮询超时不报错 */ }
  }

  /** 页面挂载时启动轮询 (仅已连接时有效); 卸载停止 */
  function startPolling (): void {
    if (pollTimer !== null) return
    const serial = useSerialStore()
    if (!serial.connected) return
    void pollOnce()
    pollTimer = setInterval(() => {
      if (!useSerialStore().connected) return
      void pollOnce()
    }, POLL_MS)
  }

  function stopPolling (): void {
    if (pollTimer === null) return
    clearInterval(pollTimer)
    pollTimer = null
  }

  /** 断连清理: 清差分基准与显示 */
  function reset (): void {
    stopPolling()
    stats.value = null
    ready.value = false
    last = null
  }

  const heapKB = computed(() => {
    if (stats.value === null) return null
    return {
      free: (stats.value.free_heap / 1024).toFixed(1),
      largest: (stats.value.largest_block / 1024).toFixed(1),
      min: (stats.value.min_free_heap / 1024).toFixed(1),
    }
  })

  return { stats, ready, heapKB, handleResponse, applySample, pollOnce, startPolling, stopPolling, reset }
})
