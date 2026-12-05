import type { TrainerCfg } from '@/utils/commands'
/**
 * 教练输入 / Trainer Store
 *
 * 模型级教练配置（门控/通道映射/失联行为）的读写。
 * ★ 蓝牙链路（扫描/连接/实时状态）已随固件蓝牙后端移除
 *   （2026-12-04, ESP-GAMEPAD-2-RC docs/plans/Trainer_Backpack_Plan.md）。
 *   配置属于叠加引擎 (channelproc apply_trainer_overlay)，与后端无关 ——
 *   保留给后续 CRSF (UART) 后端复用。
 * 配置走专用单块命令（trainer_get/set_config，裸字段），持久化统一由 config Store
 * 的 saveConfig（CMD_SAVE）负责 —— 与固件「SET 仅内存生效」语义对齐。
 * 免费版（未激活）：页面可见但所有控件置灰，固件侧叠加层整层透明兜底。
 *
 * ★ 所有 trainer_* 响应都必须经 handleResponse() 交给 rr.tryResolve()：
 *   否则 await 只能等超时，UI 会显示「设备响应超时」的假象（设备其实已执行）。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { serialService } from '@/services/SerialService'
import { useConfigStore } from '@/stores/config'
import { RequestResponseHandler } from '@/utils/requestResponse'

/** 链路状态（与固件 Trainer::State 对齐；蓝牙后端移除后现恒 NOT_SUPPORTED） */
export const TRAINER_STATE = {
  IDLE: 0,
  SCANNING: 1,
  CONNECTING: 2,
  CONNECTED: 3,
  SIGNAL_LOST: 4,
  NOT_SUPPORTED: 5,
} as const

interface TrainerAck {
  ok?: boolean
  error?: string
}

export const useTrainerStore = defineStore('trainer', () => {
  const rr = new RequestResponseHandler()

  // ── 链路状态（只读展示；蓝牙后端移除后无实时更新来源，恒 NOT_SUPPORTED）──
  const linkState = ref<number>(TRAINER_STATE.NOT_SUPPORTED)
  const busy = ref(false)
  const error = ref<string | null>(null)

  // ── 配置（当前编辑槽位）──
  const cfg = ref<TrainerCfg | null>(null)
  const cfgSlot = ref(0)

  /** 失败状态（S_BUSY/S_INTERNAL/...）→ 错误文案；成功返回 null */
  function ackFailed (resp: unknown): string | null {
    if (!resp || typeof resp !== 'object') {
      return null
    }
    const ack = resp as TrainerAck
    return ack.ok === false ? (ack.error ?? '设备返回失败') : null
  }

  async function loadConfig (slot: number): Promise<void> {
    busy.value = true
    error.value = null
    try {
      const p = rr.wait('trainer_get_config')
      await serialService.sendCommand('trainer_get_config', { slot })
      const resp = (await p) as TrainerAck & { trainer?: TrainerCfg }
      const failure = ackFailed(resp)
      if (failure) {
        error.value = failure
      } else if (resp.trainer) {
        cfg.value = resp.trainer
        cfgSlot.value = slot
      }
    } catch (error_) {
      error.value = (error_ as Error).message
    } finally {
      busy.value = false
    }
  }

  /** 写入设备（仅内存生效）+ 走全局 SAVE 落盘；返回是否全部成功 */
  async function saveConfig (cfgData: TrainerCfg): Promise<boolean> {
    busy.value = true
    error.value = null
    const configStore = useConfigStore()
    try {
      const p = rr.wait('trainer_set_config')
      await serialService.sendCommand('trainer_set_config', {
        slot: cfgSlot.value,
        trainer: cfgData,
      })
      const failure = ackFailed(await p)
      if (failure) {
        error.value = failure
        return false
      }
      const ack = await configStore.saveConfig()
      if (ack === 'fail') {
        error.value = '设备拒绝保存'
        return false
      }
      cfg.value = structuredClone(cfgData)
      return true
    } catch (error_) {
      error.value = (error_ as Error).message
      return false
    } finally {
      busy.value = false
    }
  }

  /** 状态变化事件（EVT_TRAINER_STATE）—— main.ts 路由进来（CRSF 后端接入后启用） */
  function handleEvent (state: number): void {
    linkState.value = state
  }

  /**
   * trainer_* 响应统一入口（main.ts 路由）。
   * ★ 成功与失败都必须 rr.tryResolve()：失败帧里带 ok:false + error，
   *   若不 resolve，等待者只会超时，UI 显示假超时而非真实的 S_BUSY/S_INTERNAL。
   */
  function handleResponse (json: Record<string, unknown>): void {
    const cmd = typeof json.cmd === 'string' ? json.cmd : ''
    if (!cmd.startsWith('trainer_')) {
      return
    }
    if (json.ok === false) {
      error.value = typeof json.error === 'string' ? json.error : '设备返回失败'
    }
    rr.tryResolve(cmd, json)
  }

  return {
    linkState, busy, error,
    cfg, cfgSlot,
    loadConfig, saveConfig,
    handleEvent, handleResponse,
  }
})
