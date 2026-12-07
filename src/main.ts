/**
 * main.ts
 *
 * Bootstraps Vuetify, Pinia, Router then mounts the App
 */

// Pinia
import { createPinia } from 'pinia'
// Composables
import { createApp } from 'vue'
// 协议常量: 事件/流类型统一从 protocol.ts 取, 不再在路由处写魔法数字
import {
  EVENT_STREAM_DATA, STREAM_CHANNELS, STREAM_RAW_IMU, STREAM_POWER,
  STREAM_LINK, STREAM_CRSF_TELEM, STREAM_XBOX_OUTPUT, STREAM_BASE,
} from '@/utils/protocol'

// Plugins
import { registerPlugins } from '@/plugins'
// Serial (自动检测 Web/Electron 环境)
import {
  bleService,
  electronSerialService,
  serialService,
  webSerialService,
} from '@/services/SerialService'
import { useCalibrationStore } from '@/stores/calibration'
// Stores (import definition at top, usage after pinia install)
import { useChannelStore } from '@/stores/channels'
import { useBaseInfoStore } from '@/stores/baseInfo'
import { useConfigStore } from '@/stores/config'
import { useLinkStatsStore } from '@/stores/linkStats'
import { useSysStatsStore } from '@/stores/sysStats'
import { usePowerStore } from '@/stores/power'
import { handleStreamResponse } from '@/stores/stream'
import { useTelemetryStore } from '@/stores/telemetry'
import { useXboxStore } from '@/stores/xbox'

// Components
import App from './App.vue'

const app = createApp(App)

const pinia = createPinia()
app.use(pinia)

/**
 * 串口/BLE 二进制帧响应路由
 * 各后端已把二进制帧解码为对象（响应带 cmd 字段、事件带 evt 字段），这里只做路由。
 * 回调在 pinia 安装后才收到数据，调用 useStore 安全
 */
function routeObject (obj: Record<string, unknown>): void {
  // 流式事件（STREAM_START 后固件定时推送）
  if (obj.evt === EVENT_STREAM_DATA) {
    routeStreamEvent(
      Number(obj.contentType),
      obj.data as Record<string, unknown>,
      obj.raw as Uint8Array | undefined,
    )
    return
  }

  const cmd = obj.cmd as string | undefined
  if (!cmd) {
    return
  }

  // get_link_stats / elrs_list_fields / elrs_set_param → 链路统计 Store
  if (cmd === 'get_link_stats') {
    useLinkStatsStore().update(obj)
    return
  }
  if (cmd === 'elrs_list_fields' || cmd === 'elrs_set_param'
    || cmd === 'elrs_rescan_fields') {
    useLinkStatsStore().handleElrsResponse(obj)
    return
  }

  // get_work_mode → 校准 Store (RF 安全门状态, 连接后第一个要问的东西)。
  //   ★ 必须单独列出: 它不以 cal_ 开头, 否则会被下方的 cal_ / 兜底路由吃掉,
  //     顶栏就永远显示不出"射频已禁用"。
  if (cmd === 'get_work_mode') {
    useCalibrationStore().handleResponse(obj)
    return
  }

  // cal_* → 校准 Store（通道/raw+IMU 已并入流式推送）
  if (cmd.startsWith('cal_')) {
    useCalibrationStore().handleResponse(obj)
    return
  }

  // xbox_get_cfg / xbox_set_cfg → Xbox 手柄映射 Store
  //   ★ 必须排在 config Store 兜底之前，且不能在 cmd.includes('power') 之后被误吞
  if (cmd.startsWith('xbox_')) {
    useXboxStore().handleResponse(obj)
    return
  }

  // get_power_cfg / set_power_cfg / get_power_state → 电源 Store
  if (cmd.includes('power')) {
    usePowerStore().handleResponse(obj)
    return
  }

  // get_sys_stats → 设备状态 Store (CPU/堆)
  if (cmd === 'get_sys_stats') {
    useSysStatsStore().handleResponse(obj)
    return
  }

  // stream_start / stream_stop 回显 → 流仲裁器 (stores/stream.ts)
  if (cmd === 'stream_start' || cmd === 'stream_stop') {
    handleStreamResponse(obj)
    return
  }

  // save / load 是「全局动作」(0x0106 一次落下 通道+校准+曲线; 0x0107 整体从 NVS 重建):
  // 配置 Store 与校准 Store 各有自己的 rr, 可能同时在等这同一帧 → 两个都要派发。
  // 历史上这里只派给配置 Store, 导致传感器页保存**每次**都报"未收到设备确认"、
  // 「从设备加载」每次都白等满 3 个确认窗口 (各 Store 的 rr 是独立实例, 不共享等待)。
  if (cmd === 'save' || cmd === 'load') {
    useConfigStore().handleResponse(obj)
    useCalibrationStore().handleResponse(obj)
    return
  }

  // 其余: get_info / get_config / get_model / set_model / set_active / set_runtime_model /
  //        reset / config_* → 配置 Store
  useConfigStore().handleResponse(obj)
}

/** 流式事件路由（STREAM content_type：0=通道 1=raw+IMU 2=电源 3=链路 4=遥测 5=出厂 6=Xbox 输出） */
function routeStreamEvent (
  contentType: number,
  data: Record<string, unknown>,
  raw?: Uint8Array,
): void {
  switch (contentType) {
    case STREAM_CHANNELS: {
      const channels = data.channels as number[] | undefined
      if (Array.isArray(channels)) {
        useChannelStore().update({
          channels,
          sources: (data.sources as string[] | undefined) ?? [],
        })
      }
      break
    }
    case STREAM_RAW_IMU: {
      // 实时 raw+IMU（校准页流式数据）
      useCalibrationStore().applyCalRaw(data)
      break
    }
    case STREAM_POWER: {
      usePowerStore().handleResponse(data)
      break
    }
    case STREAM_LINK: {
      useLinkStatsStore().update(data)
      break
    }
    case STREAM_CRSF_TELEM: {
      // 飞控遥测（CRSF 原始帧）：只有遥测 Store 需要，且必须在 streaming 时才消费
      if (raw) {
        useTelemetryStore().handleStreamPayload(raw)
      }
      break
    }
    case STREAM_XBOX_OUTPUT: {
      // Xbox 手柄输出实时状态（20B XInput report）
      useXboxStore().handleStreamData(data)
      break
    }
    case STREAM_BASE: {
      // 基础信息帧（链路 / 电量 / CPU·内存）: 任何页面都在推, 顶栏与工具栏统一由它驱动。
      // 拆给各自的 store, 现有页面与指示器无需改动即可继续读到同样的数据结构。
      useBaseInfoStore().mark()
      useLinkStatsStore().applyBase(data)
      // 遥测断开 (link_state=2): 链路读数已由 applyBase 归零; 飞控遥测的解码值同样归零, 不保留断开前的读数
      if (Number(data.link_state) === 2) useTelemetryStore().markLinkLost()
      const power = data.power as Record<string, unknown> | undefined
      if (power) usePowerStore().handleResponse(power)
      const sys = data.sys as Record<string, unknown> | undefined
      if (sys) useSysStatsStore().applySample(sys)
      break
    }
    default: {
      break
    }
  }
}

// 注册对象路由到全部后端实例。
// 注意：setSerialBackend() 只替换 serialService 引用、不迁移 onObject 监听器，
// 因此必须对每个后端单独注册，否则切换到 BLE 后收到的 notify 数据无人消费。
;for (const svc of [webSerialService, electronSerialService, bleService]) {
  svc.onObject(routeObject)
}
// 活动后端引用兜底（若未来新增后端实例未在上面枚举）
serialService.onObject(routeObject)

registerPlugins(app)

app.mount('#app')
