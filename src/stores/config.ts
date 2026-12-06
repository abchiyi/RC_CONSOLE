/**
 * 配置/模型管理 Store
 */
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { serialService } from '@/services/SerialService'
import { RequestResponseHandler, waitIdempotentAck } from '@/utils/requestResponse'
import type { AckResult } from '@/utils/requestResponse'
import { encodeChannelTlv, decodeModelTlv, encodeModelDiffTlv } from '@/utils/commands'
import { readModel, writeModel, MODEL_FLAG_PARTIAL } from '@/services/modelSession'

export interface InputSourceInfo {
  id: string
  is_button: boolean
}

export interface DeviceInfo {
  device: string
  fw_version?: string      // 软件版本（固件）
  hw_version?: string      // 硬件版本
  secure_mode?: number     // 安全模式：0=未加密 1=Development 2=Release
  /** 配置 schema 版本（"major.minor"，备份编解码引擎用）；旧固件不上报 → undefined，按 V1 兼容模式处理 */
  cfg_schema_version?: string
  model_count: number
  channel_count: number
  input_sources: InputSourceInfo[]
  button_triggers: string[]
}

export interface ChannelCondition {
  enabled: boolean
  source_channel: number        // 监视的源通道 (0-15)
  low: number                   // 范围下限 (μs)
  high: number                  // 范围上限 (μs)
  switch_source: boolean        // false=固定值, true=切换输入源
  value: number                 // CRSF raw, switch_source=false 时生效
  alt_source: string            // InputSource 字符串, switch_source=true 时生效
}

/** 按钮挡位条目: (触发方式, 挡位输出值 μs) */
export interface ButtonEntry {
  trigger: string
  value: number
}

/** 通道触发规则: 本通道输出值进入 [low, high] (μs) 时执行一次动作 */
export interface ChannelTrigger {
  low: number              // 区间下限 (μs)
  high: number             // 区间上限 (μs)
  action: string           // 'NONE' | 'BEEP' | 'LED'
  param: number            // 动作参数: BEEP=蜂鸣音, LED=LED 模式
  enabled: boolean
}

export interface ModelChannel {
  source: string
  gears: ButtonEntry[]              // 按钮挡位列表 (最多 GEAR_COUNT 个, trigger='NONE' 表示未启用)
  /**
   * ⚠️ V1 遗留字段：仅存在于 V1 备份文件与 V1 固件 TLV 布局（0x0F 首字节）。
   * V2 schema 已废弃（mix 数量由 mix_items 长度派生），运行态不使用；
   * 仅备份编解码引擎的 V1 引擎读写（见 Legacy_Config_Import_Plan.md）。
   */
  mix_enabled?: boolean
  input_min: number
  input_center: number
  input_max: number
  output_min: number
  output_center: number
  output_max: number
  deadzone: number
  ec11_step: number
  reverse: boolean
  condition: ChannelCondition
  lock_enabled: boolean         // 安全锁: 固件固定监视 0 起始 index 4 (= CH5 / AUX1) > 1500μs 时解锁
  lock_value: number            // 锁定时输出值 (μs)
  lock_reset_input: boolean     // 锁定上升沿时是否把按钮挡位 / EC11 计数重置到默认值
  default_value: number         // 未设置输入源时的默认输出值 (CRSF raw, 0=未设置)
  mix_items: Array<{            // 混合项列表 (最多 4 项)
    src: string                 // InputSource 字符串
    w: number                   // 权重 -100..100
    reverse: boolean            // 反向
  }>
  triggers: ChannelTrigger[]    // 通道触发规则列表 (最多 4 条)
  aux_source: string            // 辅助输入 (目前仅 'KNOB_EC11'), 与主输入源互斥, 全局唯一持有
  // 通道级输出响应曲线 (固件通道 TLV tag 0x17): cubic-bezier 端点固定,
  //   默认 {50,50,50,50}=线性; 缺省 = 关闭 (旧备份/旧固件兼容)
  curve_enabled?: boolean
  curve_x1?: number             // [0,100]
  curve_y1?: number             // [0,100] (固件允许 -100, 前端 UI 限正向)
  curve_x2?: number             // [0,100]
  curve_y2?: number             // [0,100]
}

export interface ModelConfig {
  name: string
  channels: ModelChannel[]
  // 模型级输出响应曲线总开关: 开启后模型所有连续量通道输出应用对应源的响应曲线
  curve_enabled: boolean
  // ELRS Model Match 模型 ID (0~63): 切到本槽时经 CRSF 命令帧下发给外接 TX 模块
  model_id: number
  // 本槽位 AUX1 解锁上升沿时三轴姿态归零 (模型级, 固件 tag 0x14)
  lock_zero_imu?: boolean
}

export interface AppConfig {
  radio_mode: number
  active_model: number
  lpf_alpha: number
  /** 运行槽位 (固件 get_config tag 0x04; 惰性化后 SET_MODEL 只允许写此槽) */
  runtime_model?: number
  models: ModelConfig[]
}

export const useConfigStore = defineStore('config', () => {
  const deviceInfo = ref<DeviceInfo | null>(null)
  const config = ref<AppConfig | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)

  const rr = new RequestResponseHandler()
  let _pendingModelSlot: number | null = null

  // ---- 遥测转发端口开关 (SET_TELEM2, 掩码 bit0=USB / bit1=BLE; 文档 §5.13) ----
  const telem2Usb = ref(false)
  const telem2Bt = ref(false)
  /** null = 尚未从设备读到; false = 固件 get_config 无 0x05 项 (不支持) */
  const telem2Supported = ref<boolean | null>(null)
  const telem2Busy = ref(false)
  const telem2Error = ref<string | null>(null)

  // ---- 转发出口的 RSSI 口径 (SET_TELEM_RSSI_MODE 0x0803) ----
  //   true  = TBS/Crossfire: uint8 = -dBm（第三方手机地面站的口径，默认）
  //   false = ELRS 原生: int8 dBm（EdgeTX 口径，一个字节都不改）
  //   ★ 只影响转发口那份字节：推给本 App 的回环副本始终是原始帧，本页解析不受影响。
  const telemRssiCf = ref(true)
  /** null = 尚未从设备读到; false = 固件 get_config 无 0x07 项 (不支持) */
  const telemRssiSupported = ref<boolean | null>(null)
  const telemRssiBusy = ref(false)
  const telemRssiError = ref<string | null>(null)

  // ---- AUX1 解锁时三轴归零开关 (SET_LOCK_ZERO 0x010A) ----
  // 仅开关本身落 NVS; 其触发的归零只改内存姿态基准, 不固化
  const lockZeroImu = ref(false)
  /** null = 尚未从设备读到; false = 固件 get_config 无 0x06 项 (不支持) */
  const lockZeroSupported = ref<boolean | null>(null)
  const lockZeroBusy = ref(false)
  const lockZeroError = ref<string | null>(null)

  // ---- 静音模式 (SET_SILENT 0x010C) ----
  //   true  = 蜂鸣器全局禁鸣 (按键音/通道提示音/空闲·低电告警/开关机音全静)
  //   false = 正常出声
  //   ★ 只影响蜂鸣器: LED 指示不受影响。开关本身落 NVS, 设备收到即生效。
  const silentMode = ref(false)
  /** null = 尚未从设备读到; false = 固件 get_config 无 0x08 项 (不支持) */
  const silentModeSupported = ref<boolean | null>(null)
  const silentModeBusy = ref(false)
  const silentModeError = ref<string | null>(null)

  // 已同步到固件 RAM 的模型 baseline (差分同步对比基准)
  const syncedModels = ref<Record<number, ModelConfig>>({})

  /**
   * 有"仅改设备内存、尚未保存"的改动 —— 与传感器页 `calDirty` 同一套语义：
   * 通道/模型/运行槽位的编辑先只写设备 **RAM**（立即生效），必须显式「保存到设备」才落 NVS。
   *
   * 置位：`setModel()`（0x0102 仅改内存）、`setRuntimeModel()`（0x0105 仅改内存），
   *       以及页面直接改写 store 内配置时调用的 `markConfigDirty()`（如模型级曲线总开关）。
   * 清除：`saveConfig()`（0x0106）成功、`loadConfig()`（0x0107 丢弃内存改动）、`resetConfig()`。
   * 注：`SET_ACTIVE`（设为默认，0x0104）固件侧收到即 `Config.save()` 落 NVS → 不计入。
   */
  const cfgDirty = ref(false)
  /** 设备当前运行槽位 (get_config 回读 + setRuntimeModel 本地跟踪); null=尚未得知 */
  const runtimeModel = ref<number | null>(null)

  /** 供页面在「直接改写 store 内配置」后标记未保存（如模型级曲线总开关） */
  function markConfigDirty(): void {
    cfgDirty.value = true
  }

  // 保存是**全局**的（CMD_SAVE 一次落下 通道 + 校准 + 曲线），所以在任一页保存成功都要
  // 同步清掉另一页的"未保存"标志；用 window 事件广播，避免两个 store 互相 import。
  window.addEventListener('app:config-saved', () => { cfgDirty.value = false })

  // ---- 差分同步辅助 ----

  function cloneModel(m: ModelConfig): ModelConfig {
    return JSON.parse(JSON.stringify(m)) as ModelConfig
  }

  function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  /**
   * 对比前端数据与已同步 baseline, 返回差分描述:
   *  - name: null=未变(不发送); 否则为最新 name (即使空串, 用于清空)
   *  - channels: Map<通道索引, 最新通道>, 仅包含变化的通道
   * 无 baseline (槽位从未拉取/从未同步过) 时视为全量变化。
   * 返回 null 表示无任何变化。
   */
  function diffModel(
    data: ModelConfig,
    base: ModelConfig | undefined,
  ): {
    name: string | null
    channels: Map<number, ModelChannel>
    curveEnabled: boolean | null
    modelId: number | null
    lockZeroImu: boolean | null
  } | null {
    if (!base) {
      const channels = new Map<number, ModelChannel>()
      for (let i = 0; i < data.channels.length && i < 16; i++) {
        const ch = data.channels[i]
        if (ch) channels.set(i, ch)
      }
      return {
        name: data.name, channels, curveEnabled: data.curve_enabled,
        modelId: data.model_id ?? 0, lockZeroImu: data.lock_zero_imu ?? false,
      }
    }
    const nameChanged = String(data.name) !== String(base.name)
    const curveChanged = !!data.curve_enabled !== !!base.curve_enabled
    const modelIdChanged = (data.model_id ?? 0) !== (base.model_id ?? 0)
    const lockZeroChanged = (!!data.lock_zero_imu) !== (!!base.lock_zero_imu)
    const changed = new Map<number, ModelChannel>()
    for (let i = 0; i < 16; i++) {
      const a = data.channels[i]
      const b = base.channels[i]
      if (!a) continue
      if (!b || !bytesEqual(encodeChannelTlv(a), encodeChannelTlv(b))) changed.set(i, a)
    }
    if (!nameChanged && !curveChanged && !modelIdChanged && !lockZeroChanged && changed.size === 0) return null
    return {
      name: nameChanged ? data.name : null,
      channels: changed,
      curveEnabled: curveChanged ? !!data.curve_enabled : null,
      modelId: modelIdChanged ? (data.model_id ?? 0) : null,
      lockZeroImu: lockZeroChanged ? !!data.lock_zero_imu : null,
    }
  }

  const activeModelIndex = computed(() => config.value?.active_model ?? 0)
  const modelCount = computed(() => config.value?.models?.length ?? 0)

  const activeModel = computed(() =>
    config.value?.models?.[config.value.active_model] ?? null,
  )

  /**
   * 拉取类命令的容错封装：丢响应时重试一次。
   * USB 侧实测响应丢失 10~40%（前端 30ms 通道轮询会加剧），单次等待会让「从设备加载」
   * 这类多步操作偶发半途而废（表现为"只见命令、没有响应数据"）。
   */
  async function requestWithRetry(
    tag: string,
    send: () => Promise<unknown>,
    timeoutMs = 5000,
    attempts = 2,
  ): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      const p = rr.wait(tag, timeoutMs)
      await send()
      try {
        await p
        return true
      } catch {
        // 响应丢失：重试（读取类命令幂等）
      }
    }
    return false
  }

  async function fetchDeviceInfo(): Promise<void> {
    loading.value = true
    error.value = null
    if (!await requestWithRetry('get_info', () => serialService.sendCommand('get_info'), 3000)) {
      error.value = '读取设备信息超时'
    }
    loading.value = false
  }

  async function fetchConfig(): Promise<void> {
    loading.value = true
    error.value = null
    // get_config 响应含全部模型名; 8s 超时兜底旧固件 12KB 大响应在 BLE 分片下的慢传输
    if (!await requestWithRetry('get_config', () => serialService.sendCommand('get_config'), 8000)) {
      error.value = '读取配置超时'
    }
    loading.value = false
  }

  async function fetchActiveModel(): Promise<void> {
    loading.value = true
    error.value = null
    // 固件二进制协议无 get_active；active_model 由 get_config 响应提供
    // get_config 响应含全部模型名; 8s 超时兜底旧固件 12KB 大响应在 BLE 分片下的慢传输
    if (!await requestWithRetry('get_config', () => serialService.sendCommand('get_config'), 8000)) {
      error.value = '读取配置超时'
    }
    loading.value = false
  }

  /** 分片读取单槽模型并写回状态 + 差分 baseline（§5.16） */
  async function readModelIntoState(slot: number): Promise<void> {
    const tlv = await readModel(slot)
    const m = decodeModelTlv(tlv)
    if (config.value) config.value.models[slot] = m
    syncedModels.value[slot] = cloneModel(m)
  }

  // 逐个拉取所有模型（避免大数据截断）
  async function fetchAllModels(activeSlot?: number): Promise<void> {
    const count = deviceInfo.value?.model_count ?? 0
    if (count === 0) return

    loading.value = true
    error.value = null

    // 初始化 config，占位 models 数组
    config.value = {
      radio_mode: 0,
      active_model: activeSlot ?? config.value?.active_model ?? 0,
      lpf_alpha: 0,
      models: new Array(count).fill(null).map(() => ({ name: '', channels: [], curve_enabled: true, model_id: 0 })),
    }

    for (let slot = 0; slot < count; slot++) {
      _pendingModelSlot = slot
      try {
        await readModelIntoState(slot)
      } catch {
        console.warn(`[Config] model ${slot} 超时`)
      }
    }

    _pendingModelSlot = null
    loading.value = false
  }

  // 只拉当前激活 model 的数据（避免逐个拉取全部模型在 BLE 低带宽下超时）
  async function fetchActiveModelData(): Promise<void> {
    const count = deviceInfo.value?.model_count ?? 0
    if (count === 0 || !config.value) return

    // 重建占位 models 数组（长度 = model_count，仅当前激活槽位有真实数据）
    // 保留已从 get_config 拿到的模型名, 避免切换槽位前名字被清空
    config.value.models = new Array(count).fill(null).map((_, i) => ({
      name: config.value?.models?.[i]?.name ?? '',
      channels: [],
      curve_enabled: config.value?.models?.[i]?.curve_enabled ?? true,
      model_id: config.value?.models?.[i]?.model_id ?? 0,
    }))
    await fetchModel(config.value.active_model)
  }

  async function fetchModel(slot: number): Promise<void> {
    loading.value = true
    _pendingModelSlot = slot
    try {
      await readModelIntoState(slot)
    } catch (e) {
      console.warn(`[Config] model ${slot} 读取失败:`, e)
    }
    _pendingModelSlot = null
    loading.value = false
  }

  async function setActiveModel(slot: number): Promise<boolean> {
    const p = rr.wait('set_active', 2000)
    await serialService.sendCommand('set_active', { slot })
    try {
      const ok = await p
      // 固件 set_active 响应不含 slot, 无法从响应定位; 成功后本地乐观更新,
      // 否则「设为默认」按钮的禁用态不会刷新
      if (ok !== false && config.value) config.value.active_model = slot
      return ok !== false
    } catch { error.value = '激活模型超时'; return false }
  }

  async function setRuntimeModel(slot: number): Promise<boolean> {
    const p = rr.wait('set_runtime_model', 2000)
    await serialService.sendCommand('set_runtime_model', { slot })
    try {
      const ok = await p
      // 运行槽位同样只写 RAM（固件 CMD_SET_RUNTIME_MODEL 不落 NVS）→ 计入未保存
      if (ok !== false) {
        runtimeModel.value = slot
        cfgDirty.value = true
      }
      return ok !== false
    } catch { error.value = '切换运行模型超时'; return false }
  }

  async function setModel(slot: number, data: ModelConfig): Promise<boolean> {
    // 惰性化: 固件只允许写 runtime 槽。目标槽 != 当前 runtime → 先切过去
    // (否则固件回 S_NOT_SUPPORTED)。runtimeModel 尚未得知(null)时跳过, 交由固件兜底报错。
    if (runtimeModel.value !== null && runtimeModel.value !== slot) {
      if (!await setRuntimeModel(slot)) {
        error.value = '切换到目标模型失败'
        return false
      }
    }
    // 差分同步: 与已同步 baseline 对比, 无变化则跳过发送 (视为成功)
    const diff = diffModel(data, syncedModels.value[slot])
    if (!diff) return true
    // 分片写入 (FLAG_PARTIAL): 固件按现有 RAM 模型合并缺失字段
    const tlv = encodeModelDiffTlv(diff.name, diff.channels, diff.curveEnabled, diff.modelId, diff.lockZeroImu)
    try {
      await writeModel(slot, tlv, MODEL_FLAG_PARTIAL)
      // 成功后更新 baseline, 作为下一次差分的基准
      syncedModels.value[slot] = cloneModel(data)
      cfgDirty.value = true // 0x0102 只写设备 RAM → 需显式「保存到设备」才落 NVS
      return true
    } catch {
      error.value = '模型写入失败'
      return false
    }
  }

  /** 保存配置到设备 NVS。`save` 幂等 → 确认帧丢失时重试。
   *
   *  窗口 1000ms × 4: 实测设备回包 ~80ms, 旧参数 (3000ms × 2) 会让"只丢一个确认帧"白等 3s,
   *  并且把这种情形报成"保存失败"（设备其实已落盘）。
   *  返回三态: 'ok' / 'unacked'（指令已发出但确认帧丢失，设备大概率已保存）/ 'fail'。 */
  async function saveConfig(): Promise<AckResult> {
    const r = await waitIdempotentAck(rr, 'save', () => serialService.sendCommand('save'), 1000, 4)
    // 仅在设备确认后清除未保存标志（'unacked' 时不知道是否落盘 → 保持脏, 提示用户核对）
    if (r === 'ok') {
      cfgDirty.value = false
      window.dispatchEvent(new CustomEvent('app:config-saved')) // 同步清掉传感器页的标志
      return 'ok'
    }
    if (r === 'fail') {
      error.value = '保存失败（设备返回错误）'
      return 'fail'
    }
    error.value = '保存指令已发送，但未收到设备确认（链路丢包）；请用「从设备加载」核对'
    return 'unacked'
  }

  /**
   * 让设备**丢弃内存中的配置改动**: 固件侧 0x0107 = `Config.load()`
   * （内部先 reset_defaults 再逐槽从 NVS 重建），因此调用后 GET_CONFIG / GET_MODEL
   * 读到的才是 NVS 里的持久化内容。
   *
   * 设备在命令任务里**同步**完成重建，收到确认即代表已完成；但确认帧本身可能丢失
   * （USB 侧实测 10~40%），`load` 幂等 → 重试；仍无确认时返回 `'unacked'` 由调用方
   * 继续（随后的 GET_* 读取结果才是真值），避免"丢一个确认帧就整页卡住"。
   *
   * 副作用：设备侧模型全部换过一遍 → 本地差分同步 baseline 全部作废，一并清空。
   */
  async function loadConfig(): Promise<AckResult> {
    // 窗口 1000ms: 设备侧 Config.load() 实测回包 ~0.1s, 旧参数 2500ms 会让每次丢帧白等 2.5s
    const r = await waitIdempotentAck(rr, 'load', () => serialService.sendCommand('load'), 1000, 3)
    syncedModels.value = {}
    if (r !== 'fail') cfgDirty.value = false // 设备已按 NVS 重建 → 内存改动被丢弃
    return r
  }

  async function resetConfig(): Promise<void> {
    await serialService.sendCommand('reset')
    cfgDirty.value = false // 设备重启 → 内存改动不复存在
  }

  // ---- 遥测转发端口开关 ----

  function applyTelem2Mask(mask: number): void {
    telem2Usb.value = (mask & 0x01) !== 0
    telem2Bt.value = (mask & 0x02) !== 0
    telem2Supported.value = true
  }

  /** 读取当前掩码 (随 get_config 的 tag 0x05 返回; 旧固件无此项则保持未知) */
  async function fetchTelem2(): Promise<void> {
    const p = rr.wait('get_config', 3000)
    await serialService.sendCommand('get_config')
    try { await p } catch { /* 旧固件或当前口已被占用: 保持未知 */ }
  }

  /** 切换遥测转发端口 (一次写入; usb/bt 不可同时为 true — 固件拒绝 mask=0x03) */
  async function setTelem2(usb: boolean, bt: boolean): Promise<boolean> {
    const mask = (usb ? 0x01 : 0) | (bt ? 0x02 : 0)
    telem2Busy.value = true
    telem2Error.value = null
    const p = rr.wait('set_telem2', 3000)
    try {
      await serialService.sendCommand('set_telem2', { mask })
      const ok = await p
      if (ok === false && !telem2Error.value) telem2Error.value = '设置被设备拒绝'
      return ok !== false
    } catch {
      telem2Error.value = '设置超时：该口可能已被占为纯遥测口'
      return false
    } finally {
      telem2Busy.value = false
    }
  }

  /** 设置转发出口的 RSSI 口径 (设备收到即落 NVS, 掉电保持) */
  async function setTelemRssiMode(cf: boolean): Promise<boolean> {
    telemRssiBusy.value = true
    telemRssiError.value = null
    const p = rr.wait('set_telem_rssi_mode', 3000)
    try {
      await serialService.sendCommand('set_telem_rssi_mode', { mode: cf ? 1 : 0 })
      const ok = await p
      if (ok === false && !telemRssiError.value) telemRssiError.value = '设置被设备拒绝'
      return ok !== false
    } catch {
      telemRssiError.value = '设置超时'
      return false
    } finally {
      telemRssiBusy.value = false
    }
  }

  /** 设置「AUX1 解锁时三轴归零」开关 (设备收到即落 NVS, 掉电保持) */
  async function setLockZeroImu(v: boolean): Promise<boolean> {
    lockZeroBusy.value = true
    lockZeroError.value = null
    const p = rr.wait('set_lock_zero', 3000)
    try {
      await serialService.sendCommand('set_lock_zero', { enable: v ? 1 : 0 })
      const ok = await p
      if (ok === false && !lockZeroError.value) lockZeroError.value = '设置被设备拒绝'
      return ok !== false
    } catch {
      lockZeroError.value = '设置超时'
      return false
    } finally {
      lockZeroBusy.value = false
    }
  }

  /** 设置静音模式 (设备收到即落 NVS, 掉电保持, 并立即作用于蜂鸣器) */
  async function setSilentMode(v: boolean): Promise<boolean> {
    silentModeBusy.value = true
    silentModeError.value = null
    const p = rr.wait('set_silent', 3000)
    try {
      await serialService.sendCommand('set_silent', { enable: v ? 1 : 0 })
      const ok = await p
      if (ok === false && !silentModeError.value) silentModeError.value = '设置被设备拒绝'
      return ok !== false
    } catch {
      silentModeError.value = '设置超时'
      return false
    } finally {
      silentModeBusy.value = false
    }
  }

  function handleResponse(json: Record<string, unknown>): void {
    const cmd = json.cmd as string | undefined

    // set_telem2 响应: 回显生效后的掩码
    if (cmd === 'set_telem2') {
      const ok = json.ok !== false
      if (ok && typeof json.telem2_mask === 'number') applyTelem2Mask(json.telem2_mask)
      if (!ok) {
        telem2Error.value = (json.error as string) || '遥测端口设置失败'
        error.value = telem2Error.value
      }
      rr.tryResolve('set_telem2', ok)
      return
    }

    // set_telem_rssi_mode 响应: 回显生效后的口径
    if (cmd === 'set_telem_rssi_mode') {
      const ok = json.ok !== false
      if (ok && typeof json.rssi_mode === 'number') {
        telemRssiCf.value = json.rssi_mode !== 0
        telemRssiSupported.value = true
      }
      if (!ok) {
        telemRssiError.value = (json.error as string) || 'RSSI 口径设置失败'
        error.value = telemRssiError.value
      }
      rr.tryResolve('set_telem_rssi_mode', ok)
      return
    }

    // set_lock_zero 响应: 回显生效后的开关值
    if (cmd === 'set_lock_zero') {
      const ok = json.ok !== false
      if (ok && typeof json.lock_zero_imu === 'boolean') lockZeroImu.value = json.lock_zero_imu
      if (!ok) {
        lockZeroError.value = (json.error as string) || '三轴归零开关设置失败'
        error.value = lockZeroError.value
      }
      rr.tryResolve('set_lock_zero', ok)
      return
    }

    // set_silent 响应: 回显生效后的开关值
    if (cmd === 'set_silent') {
      const ok = json.ok !== false
      if (ok && typeof json.silent_mode === 'boolean') silentMode.value = json.silent_mode
      if (!ok) {
        silentModeError.value = (json.error as string) || '静音模式设置失败'
        error.value = silentModeError.value
      }
      rr.tryResolve('set_silent', ok)
      return
    }

    // get_config 中的遥测端口掩码 (tag 0x05): 无此项 = 固件不支持
    if (cmd === 'get_config') {
      if (typeof json.telem2_mask === 'number') applyTelem2Mask(json.telem2_mask)
      else telem2Supported.value = false
      // 转发口 RSSI 口径 (tag 0x07): 无此项 = 固件不支持
      if (typeof json.telem_rssi_cf === 'boolean') {
        telemRssiCf.value = json.telem_rssi_cf
        telemRssiSupported.value = true
      } else {
        telemRssiSupported.value = false
      }
      // AUX1 解锁时三轴归零 (tag 0x06): 无此项 = 固件不支持
      if (typeof json.lock_zero_imu === 'boolean') {
        lockZeroImu.value = json.lock_zero_imu
        lockZeroSupported.value = true
      } else {
        lockZeroSupported.value = false
      }
      // 静音模式 (tag 0x08): 无此项 = 固件不支持
      if (typeof json.silent_mode === 'boolean') {
        silentMode.value = json.silent_mode
        silentModeSupported.value = true
      } else {
        silentModeSupported.value = false
      }
    }

    // 通用错误响应 (无 cmd 字段): 匹配当前等待中的请求并记录错误
    if (json.error && !cmd) {
      error.value = json.error as string
      const pending = rr.pendingCmd
      if (pending) rr.tryResolve(pending, false)
      return
    }

    // set_model 响应: 优先使用 slot 匹配；兼容旧固件无 slot 时回退到 pendingCmd
    if (cmd === 'set_model') {
      const ok = json.ok ? true : false
      if (json.slot !== undefined) {
        const tag = `set_model_${json.slot}`
        rr.tryResolve(tag, ok)
      } else {
        const pending = rr.pendingCmd
        if (pending && pending.startsWith('set_model_')) {
          rr.tryResolve(pending, ok)
        }
      }
      if (!ok) error.value = (json.error as string) || '模型写入失败'
      return
    }

    // get_model 解析失败响应 (ok:false, 解码异常被 decodeResponse 捕获):
    // 用 pending slot 立即 resolve 对应 promise, 避免静默等 2s 超时
    if (cmd === 'get_model' && json.ok === false && _pendingModelSlot !== null) {
      console.warn(`[Config] model ${_pendingModelSlot} 响应解析失败: ${json.error}`)
      rr.tryResolve(`get_model_${_pendingModelSlot}`, null)
      return
    }

    if (cmd === 'set_active' && json.slot !== undefined) {
      if (json.ok && config.value) {
        config.value.active_model = Number(json.slot)
      }
      rr.tryResolve('set_active', json.ok ? true : false)
      if (!json.ok) error.value = (json.error as string) || '激活模型失败'
      return
    }

    if (cmd === 'get_active' && json.active_model !== undefined) {
      const activeModel = Number(json.active_model)
      if (!config.value) {
        config.value = {
          radio_mode: 0,
          active_model: activeModel,
          lpf_alpha: 0,
          models: [],
        }
      } else {
        config.value.active_model = activeModel
      }
      rr.tryResolve('get_active', activeModel)
      return
    }

    // 单个模型响应 (get_model) — channels 在顶层且无 models/device
    if (
      Array.isArray(json.channels)
      && !json.models
      && !json.device
      && _pendingModelSlot !== null
      && config.value
    ) {
      config.value.models[_pendingModelSlot] = json as unknown as ModelConfig
      // 记录已同步 baseline, 作为后续差分同步的对比基准
      syncedModels.value[_pendingModelSlot] = cloneModel(json as unknown as ModelConfig)
      rr.tryResolve(`get_model_${_pendingModelSlot}`)
      return
    }

    if (json.cmd === 'get_info' || json.device) {
      deviceInfo.value = json as unknown as DeviceInfo
      console.log('[Config] input_sources:', (json as any).input_sources?.map((s: any) => s.id))
    }
    if (json.models && Array.isArray(json.models)) {
      const incoming = json as unknown as AppConfig
      const prev = config.value
      // 合并响应: 标量直接覆盖; 模型槽位只更新 name, 保留已由 get_model 拉取的完整 channels
      // (固件 get_config 现仅返回模型名, 不整体覆盖以免清空已加载的通道数据)
      config.value = {
        radio_mode: incoming.radio_mode ?? prev?.radio_mode ?? 0,
        active_model: incoming.active_model ?? prev?.active_model ?? 0,
        lpf_alpha: incoming.lpf_alpha ?? prev?.lpf_alpha ?? 0,
        runtime_model: incoming.runtime_model ?? prev?.runtime_model ?? 0,
        models: incoming.models.map((m, i) => {
          const name = m.name || prev?.models?.[i]?.name || ''
          // 固件返回的权威 name 同步到 baseline, 避免后续差分误报 name 变化
          const synced = syncedModels.value[i]
          if (synced) synced.name = name
          return {
            name,
            channels: prev?.models?.[i]?.channels?.length
              ? prev.models[i]!.channels
              : (m.channels ?? []),
            curve_enabled: m.curve_enabled ?? prev?.models?.[i]?.curve_enabled ?? true,
            model_id: m.model_id ?? prev?.models?.[i]?.model_id ?? 0,
          }
        }),
      }
      if (typeof incoming.runtime_model === 'number') runtimeModel.value = incoming.runtime_model
    }
    if (json.channel_count !== undefined && json.input_sources) {
      deviceInfo.value = json as unknown as DeviceInfo
    }

    // 匹配等待中的请求，resolve 对应 Promise (复用顶部的 cmd 变量)
    if (cmd) rr.tryResolve(cmd, json.ok)
  }

  /**
   * 断开场景：丢掉设备信息与全部模型数据（含差分同步 baseline）。
   * 只清本地镜像，不下发任何命令 —— 连接已断，命令无处可去；下次连接由页面
   * onMounted 重新拉取，保证新会话里没有上一台设备的残影。
   */
  function reset (): void {
    deviceInfo.value = null
    config.value = null
    loading.value = false
    error.value = null
    cfgDirty.value = false
    syncedModels.value = {}
    _pendingModelSlot = null
    telem2Usb.value = false
    telem2Bt.value = false
    telem2Supported.value = null
    telem2Busy.value = false
    telem2Error.value = null
    telemRssiCf.value = true
    telemRssiSupported.value = null
    telemRssiBusy.value = false
    telemRssiError.value = null
    lockZeroImu.value = false
    lockZeroSupported.value = null
    lockZeroBusy.value = false
    lockZeroError.value = null
    silentMode.value = false
    silentModeSupported.value = null
    silentModeBusy.value = false
    silentModeError.value = null
  }

  return {
    deviceInfo,
    config,
    loading,
    error,
    /** 有仅改设备内存、尚未落 NVS 的改动（通道页据此显示「未保存」并控制保存按钮可用性） */
    cfgDirty,
    activeModelIndex,
    modelCount,
    activeModel,
    fetchDeviceInfo,
    fetchConfig,
    fetchActiveModel,
    fetchAllModels,
    fetchActiveModelData,
    fetchModel,
    setActiveModel,
    setRuntimeModel,
    setModel,
    markConfigDirty,
    saveConfig,
    loadConfig,
    resetConfig,
    telem2Usb,
    telem2Bt,
    telem2Supported,
    telem2Busy,
    telem2Error,
    setTelem2,
    fetchTelem2,
    telemRssiCf,
    telemRssiSupported,
    telemRssiBusy,
    telemRssiError,
    setTelemRssiMode,
    lockZeroImu,
    lockZeroSupported,
    lockZeroBusy,
    lockZeroError,
    setLockZeroImu,
    silentMode,
    silentModeSupported,
    silentModeBusy,
    silentModeError,
    setSilentMode,
    handleResponse,
    reset,
  }
})
