/**
 * 校准 Store
 * 管理 ADC/IMU 校准数据、校准流程状态、LPF 设置
 * 替代 CalWizard.vue 中的 addLineListener / sendCommand 直连逻辑
 */
import { defineStore } from 'pinia'
import { computed, ref, reactive } from 'vue'
import { serialService } from '@/services/SerialService'
import { RequestResponseHandler, waitIdempotentAck } from '@/utils/requestResponse'
import { OWNER, requestStream, releaseStream } from './stream'
import { STATUS_BUSY, STREAM_RAW_IMU } from '@/utils/protocol'

export interface AdcCal {
  raw?: number
  raw_min?: number
  raw_center?: number
  raw_max?: number
  deadzone: number
}

export interface ImuCal {
  roll?: number
  pitch?: number
  yaw?: number
  acc?: { x?: number; y?: number; z?: number }
  rate?: { x?: number; y?: number; z?: number }
  gyro_bias_x?: number
  gyro_bias_y?: number
  gyro_bias_z?: number
}

export type CalType = 'trigger' | 'joy_x' | 'joy_y' | 'joy_xy' | 'imu'

/** cubic-bezier 输出响应曲线: 端点固定 (0,0)/(100,100), 控制点 (x1,y1)/(x2,y2) 可调 (x:0~100, y:-100~100); 双向源奇函数对称 */
export interface OutputCurve {
  x1: number
  y1: number
  x2: number
  y2: number
}

export type CurveType = 'trigger' | 'joy_x' | 'joy_y' | 'imu_roll' | 'imu_pitch' | 'imu_yaw'

/** 校准数据归位：清掉行程实测值，死区回到默认 30（reactive 对象就地复位，保持引用不变） */
function resetAdcCal (c: AdcCal): void {
  delete c.raw
  delete c.raw_min
  delete c.raw_center
  delete c.raw_max
  c.deadzone = 30
}

/** 输出响应曲线归位：控制点回到 (50,50) 线性 */
function resetCurve (c: OutputCurve): void {
  c.x1 = 50
  c.y1 = 50
  c.x2 = 50
  c.y2 = 50
}

export const useCalibrationStore = defineStore('calibration', () => {
  const trigger = reactive<AdcCal>({ deadzone: 30 })
  const joyX = reactive<AdcCal>({ deadzone: 30 })
  const joyY = reactive<AdcCal>({ deadzone: 30 })
  const imu = reactive<ImuCal>({})

  const triggerCurve = reactive<OutputCurve>({ x1: 50, y1: 50, x2: 50, y2: 50 })
  const joyXCurve = reactive<OutputCurve>({ x1: 50, y1: 50, x2: 50, y2: 50 })
  const joyYCurve = reactive<OutputCurve>({ x1: 50, y1: 50, x2: 50, y2: 50 })
  const imuRollCurve = reactive<OutputCurve>({ x1: 50, y1: 50, x2: 50, y2: 50 })
  const imuPitchCurve = reactive<OutputCurve>({ x1: 50, y1: 50, x2: 50, y2: 50 })
  const imuYawCurve = reactive<OutputCurve>({ x1: 50, y1: 50, x2: 50, y2: 50 })

  const lpfAlpha = ref(500)
  const runningType = ref<CalType | null>(null)
  const calProgress = ref(0)
  const lastMessage = ref('')
  const lastType = ref<CalType | null>(null)

  /** 有"仅改设备内存、尚未保存"的改动 —— 与通道页同一套模式: 改 → 保存 → 落 NVS */
  const calDirty = ref(false)

  // ── RF 安全门状态 (CMD_GET_WORK_MODE / CMD_CAL_GET 的 cal_mask) ──
  //   rfLocked = 校准不齐 → 固件把外部 ELRS 模块的 EN 拉低, 射频完全停发。
  //   此时模型不会有反应, UI 必须给出解释, 否则用户只会以为设备故障。
  //   null = 尚未从设备读到 (刚连上/旧固件), UI 不据此做任何判断。
  const rfLocked = ref<boolean | null>(null)
  /**
   * RF 安全门旁路 (CMD_SET_RF_BYPASS 的生效值): true = 未校准也放行射频。
   *   设备侧只存内存、不落 NVS —— 重启即回到安全门, 不会留下常开后门。
   */
  const rfBypass = ref(false)
  /**
   * 校准门禁放行标志 (由首次开机页的隐藏入口置位, 仅本次连接有效)。
   *   产线 / 排查硬件拿到的是未校准新机 —— 此刻射频上锁、门禁把人按在 /setup,
   *   有时必须先绕开它。连接级: 断开后 reset() 清零, 重连重新走门禁, 不留常开后门。
   *   (正常路径下设备已旁路射频 → rfLocked 转 false → 本标志只是命令往返期间与
   *    旧固件不认命令时的兜底。)
   */
  const setupBypass = ref(false)
  /** 校准完成位图: bit0 扳机 bit1 摇杆X bit2 摇杆Y bit3 IMU */
  const calMask = ref(0)
  /** 全部四项的掩码 —— 与固件 WorkMode::kCalAll 对齐 */
  const CAL_MASK_ALL = 0x0f
  /** 缺失项的可读列表 (UI 直接展示) */
  const missingItems = computed(() => {
    const m = calMask.value
    const miss: string[] = []
    if (!(m & 0x01)) miss.push('扳机')
    if (!(m & 0x02)) miss.push('摇杆X')
    if (!(m & 0x04)) miss.push('摇杆Y')
    if (!(m & 0x08)) miss.push('IMU')
    return miss
  })

  // 保存是全局的（CMD_SAVE 一次落下 通道 + 校准 + 曲线）→ 任一页保存成功都清掉本页标志
  window.addEventListener('app:config-saved', () => { calDirty.value = false })

  const rr = new RequestResponseHandler()

  // ---- 命令发送 ----

  async function startCal(type: CalType): Promise<void> {
    runningType.value = type
    calProgress.value = 0
    lastMessage.value = '校准进行中…'
    lastType.value = type
    await serialService.sendCommand('cal_start', { type })
  }

  /** 分步校准: step=1 居中采样, step=2 行程扫描+落盘 (摇杆校准向导) */
  async function startCalStep(type: CalType, step: 1 | 2): Promise<void> {
    runningType.value = type
    calProgress.value = 0
    lastMessage.value = step === 1 ? '请保持居中，等待采样…' : '请推动到行程两端…'
    lastType.value = type
    await serialService.sendCommand('cal_step', { type, step })
  }

  function cancelCal(): void {
    lastMessage.value = '已取消'
    stopTimers()
  }

  async function pollStatus(): Promise<void> {
    await serialService.sendCommand('cal_status')
  }

  /**
   * 旁路 RF 安全门 (CMD_SET_RF_BYPASS): enable=true → 未校准也放掉外部 ELRS 模块的 EN,
   * 射频照常发射。EN 的实际释放由固件 rf_gate 任务的下降沿完成 (200ms 内), 故调用方
   * 之后应再查一次 get_work_mode 复核。只改设备内存, 不落 NVS。
   */
  async function setRfBypass(enable: boolean): Promise<void> {
    await serialService.sendCommand('set_rf_bypass', { enable: enable ? 1 : 0 })
  }

  async function fetchCalData(): Promise<void> {
    await serialService.sendCommand('cal_get')
  }

  /**
   * 查询 RF 安全门状态。上位机连上后应当**先问一次** —— rf_locked 时后续所有操作
   * 都不会让模型动起来, UI 必须先把这件事说清楚。
   * BLE 链路丢帧率可达 10~40%, 故带一次重试。
   */
  async function fetchWorkMode(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await serialService.sendCommand('get_work_mode')
      await new Promise(resolve => { setTimeout(resolve, 250) })
      if (rfLocked.value !== null) return // 已收到 → 不再重试
    }
  }

  /** 清除全部校准 (三轴量程 + IMU 零偏) → 设备会在运行中重新把射频锁上 */
  async function resetCal(): Promise<void> {
    await serialService.sendCommand('cal_reset')
    calMask.value = 0
    rfLocked.value = true
  }

  /** 设置死区: 只改设备内存(立即生效), 落盘由 saveCal() 统一负责 */
  async function setDeadzone(type: string, deadzone: number): Promise<void> {
    await serialService.sendCommand('cal_set_deadzone', { type, deadzone })
    calDirty.value = true
  }

  /** LPF α: 只改设备内存, 落盘由 saveCal() 负责 (原实现每次直接整份 Config.save()) */
  async function setLpf(alpha: number): Promise<void> {
    await serialService.sendCommand('cal_set_lpf_alpha', { alpha })
    calDirty.value = true
  }

  /** 写入输出响应曲线 (cubic-bezier 4 参数): 只改设备内存并重建 LUT;
   *  落盘由 saveCal() 统一负责; 启用与否由模型级开关控制 */
  async function setCurve(type: CurveType, c: OutputCurve): Promise<void> {
    await serialService.sendCommand('cal_set_curve', {
      type, x1: c.x1, y1: c.y1, x2: c.x2, y2: c.y2,
    })
    calDirty.value = true
  }

  // 0位校准响应确认（cal_zero_imu → {cmd, ok}）
  let zeroIMUResolvers: Array<(ok: boolean) => void> = []
  let zeroIMUTimer: ReturnType<typeof setTimeout> | null = null

  function resolveZeroIMU(ok: boolean): void {
    if (zeroIMUTimer) { clearTimeout(zeroIMUTimer); zeroIMUTimer = null }
    const resolvers = zeroIMUResolvers
    zeroIMUResolvers = []
    resolvers.forEach(r => r(ok))
  }

  async function zeroIMU(): Promise<boolean> {
    const ok = await new Promise<boolean>(resolve => {
      zeroIMUResolvers.push(resolve)
      zeroIMUTimer = setTimeout(() => {
        const idx = zeroIMUResolvers.indexOf(resolve)
        if (idx >= 0) zeroIMUResolvers.splice(idx, 1)
        resolve(false) // 超时视为失败
      }, 3000)
      serialService.sendCommand('cal_zero_imu')
    })
    if (ok) {
      lastMessage.value = 'IMU 已归零'
      lastType.value = 'imu'
      setTimeout(() => { lastMessage.value = '' }, 2000)
    }
    return ok
  }

  // ---- 定时器管理 ----

  let statusPollTimer: ReturnType<typeof setInterval> | null = null
  let calTimeout: ReturnType<typeof setTimeout> | null = null

  /** 校准进度轮询: 250ms (固件 ADC 校准每 200ms 更新一次 progress, 轮询需更快才不丢帧);
   *  先清理旧 timer, 避免向导重入时重复注册多个 interval 叠加发送 */
  function startStatusPolling(): void {
    if (statusPollTimer) { clearInterval(statusPollTimer); statusPollTimer = null }
    statusPollTimer = setInterval(() => { pollStatus() }, 250)
  }

  function startCalTimeout(): void {
    calTimeout = setTimeout(() => {
      if (runningType.value) {
        lastMessage.value = '校准超时，请重试'
        stopTimers()
      }
    }, 30000)  // IMU 校准需要采集 1200 个稳定样本 (约 6s)，但设备抖动会使 stableCount 降级，需要更多时间
  }

  /** 实时 raw+IMU 数据：由 STREAM content_type=1 推送（原 cal_get_raw 30ms 轮询已并入流式）
   *  实际下发由 stream.ts 仲裁器去抖合并，不再自行 stream_start，避免与其他页面的流互相覆盖 */
  function startCalDataPolling(intervalMs = 10): void {
    if (!serialService.isConnected) return
    requestStream({ owner: OWNER.CALIBRATION, content_type: STREAM_RAW_IMU, interval_ms: intervalMs, flags: 0 })
  }

  function stopTimers(): void {
    runningType.value = null
    if (statusPollTimer) { clearInterval(statusPollTimer); statusPollTimer = null }
    if (calTimeout) { clearTimeout(calTimeout); calTimeout = null }
  }

  function stopCalDataPolling(): void {
    releaseStream(OWNER.CALIBRATION)
  }

  // ---- 响应处理 ----

  /** 标记死区是否已从设备加载，避免 30ms 轮询覆盖用户拖拽的滑块值 */
  let _deadzonesLoaded = false

  // ---- 保存 / 从设备重新加载 (与通道页同一套模式) ----

  /** 保存到设备 NVS (CMD_SAVE): 固件一次落下 通道/全局配置 + 校准(死区等) + 6 条响应曲线。
   *
   *  `save` 幂等 → 确认帧丢失时重试。窗口取 1000ms × 4: 实测设备回包 ~70ms (最慢 0.2s), 而本页有 100Hz
   *  raw 流在跑, 确认帧丢失率可达 10~40% —— 旧参数 (4000ms × 2) 会让"只丢一个确认帧"白等 4s,
   *  且把这种情形报成"保存失败"(现场反馈: 提示失败但实际已写入), 故改为短窗口多次重试。
   *
   *  返回三态: 'ok' = 设备已确认; 'unacked' = 指令已发出但确认帧始终没来 (设备大概率已落盘,
   *  不能报成失败); 'fail' = 设备明确报错。 */
  async function saveCal(): Promise<'ok' | 'unacked' | 'fail'> {
    const r = await waitIdempotentAck(rr, 'save', () => serialService.sendCommand('save'), 1000, 4)
    if (r === 'ok') {
      calDirty.value = false
      window.dispatchEvent(new CustomEvent('app:config-saved')) // 同步清掉通道页的标志
      return 'ok'
    }
    if (r === 'fail') {
      lastMessage.value = '保存失败（设备返回错误）'
      return 'fail'
    }
    // 保持 calDirty (无法确认是否落盘), 但措辞不能是"失败"
    lastMessage.value = '保存指令已发送，但未收到设备确认（链路丢包）'
    return 'unacked'
  }

  /** 「从设备加载」: 让设备丢弃内存改动 (0x0107 = reset_defaults + 从 NVS 重建) 再重新拉取校准数据。
   *
   *  `load` 幂等 → 确认帧丢失时重试; 仍未确认也继续 (随后的 cal_get 才是真值)。
   *  窗口 1000ms: 设备侧 `Config.load()` 实测回包 ~0.09s (最慢 0.62s), 旧参数 2500ms 会让
   *  每一次丢帧都白等 2.5s (现场反馈"点从设备加载要 3~4s 才同步")。 */
  async function reloadFromNvs(): Promise<boolean> {
    const r = await waitIdempotentAck(rr, 'load', () => serialService.sendCommand('load'), 1000, 3)
    if (r === 'fail') {
      lastMessage.value = '设备未能从 NVS 重建配置'
      return false
    }
    calDirty.value = false
    _deadzonesLoaded = false // 放行随后的 cal_get 重新填死区滑块 (设备侧已回到 NVS 值)
    await fetchCalData()
    if (r === 'unacked') lastMessage.value = '已按设备 NVS 重新加载（未收到确认，链路丢包）'
    return true
  }

  function handleResponse(json: Record<string, unknown>): void {
    // 注：实时 raw+IMU 已并入流式推送（STREAM content_type=1 → applyCalRaw）

    // cal_status 响应
    if (json.cmd === 'cal_status' || json.state !== undefined) {
      const st = (json.state ?? json.type ?? '') as string | number
      calProgress.value = (json.progress as number) ?? 0
      if (st === 'done' || st === 2) {
        lastMessage.value = (json.message as string) || '校准完成'
        lastType.value = runningType.value
        stopTimers()
        _deadzonesLoaded = false  // 校准完成后重新拉取死区
        fetchCalData()            // 拉取最终 min/center/max + deadzone
      } else if (st === 'error' || st === 3) {
        lastMessage.value = (json.message as string) || '校准失败'
        lastType.value = runningType.value
        stopTimers()
      } else if (st === 'running' || st === 1) {
        lastMessage.value = (json.message as string) || '校准进行中…'
        lastType.value = runningType.value
        // 校准中固件正在修改 min/center/max 与 gyroBias, 轮询会把
        // "校准中间参数"覆盖进 UI 导致量程/百分比/图形/输出全部跳动;
        // 实时 raw+IMU 已由 STREAM content_type=1 (100ms) 独立推送
      }
      return
    }

    // RF 安全门状态 (get_work_mode: 连接后的第一次查询)
    if (json.cmd === 'get_work_mode') {
      rfLocked.value = json.rf_locked === true
      calMask.value = Number(json.cal_mask) || 0
      if (json.message) lastMessage.value = String(json.message)
      return
    }

    // set_rf_bypass: 安全门已被旁路 → 立刻复核一次, 让 rfLocked 与顶部提示同步翻转
    //   (EN 由固件 rf_gate 任务的下降沿释放, 与本次回包同拍或早一拍, 复核即可覆盖)
    if (json.cmd === 'set_rf_bypass') {
      rfBypass.value = json.rf_bypass === true
      void fetchWorkMode()
      return
    }

    // cal_reset: 设备已清空调准 → 运行中会立刻把 EN 重新拉低, 这里同步状态,
    //   不等下一次 get_work_mode (用户点完就看得到"已锁")
    if (json.cmd === 'cal_reset') {
      calMask.value = Number(json.cal_mask) || 0
      rfLocked.value = true
      lastMessage.value = '已清除校准数据，射频已禁用'
      return
    }

    // cal_zero_imu 响应 (0位校准: 成功 {cmd, ok:true} / 失败 {cmd, ok:false, error, status})
    if (json.cmd === 'cal_zero_imu') {
      const ok = json.ok === true
      resolveZeroIMU(ok)
      if (!ok) {
        // status=4 (S_BUSY) = 设备未静止; 其余透传固件 error
        lastMessage.value = json.status === STATUS_BUSY ? '归零失败：设备未静止，请保持水平稳定后重试' : ('归零失败：' + (json.error ?? '未知错误'))
        lastType.value = 'imu'
      }
      return
    }

    // cal_get / cal_set_deadzone 响应 (含 ADC/IMU 数据)
    if (json.cmd === 'cal_get' || json.adc || json.imu || json.lpf_alpha !== undefined) {
      applyCalData(json as Record<string, any>)
    }

    // save / load 响应: 匹配等待中的请求 (与配置页同一套 rr 约定)
    if (typeof json.cmd === 'string') rr.tryResolve(json.cmd, json.ok)
  }

  function applyCalData(data: Record<string, any>): void {
    const adc = data.adc
    if (adc) {
      // 注意: CAL_GET 响应不含 adc.raw, 实时值只由 STREAM(content_type=1) 推送。
      // 此处若无条件写入会把已有 raw 清成 undefined, 导致读数闪烁 / 滑块跳 0
      const raw = adc.raw || {}
      if (adc.trigger) {
        if (raw.trigger !== undefined) trigger.raw = raw.trigger
        trigger.raw_min = adc.trigger.min
        trigger.raw_center = adc.trigger.center
        trigger.raw_max = adc.trigger.max
        if (!_deadzonesLoaded && adc.trigger.deadzone !== undefined)
          trigger.deadzone = adc.trigger.deadzone
      }
      if (adc.joy_x) {
        if (raw.joy_x !== undefined) joyX.raw = raw.joy_x
        joyX.raw_min = adc.joy_x.min
        joyX.raw_center = adc.joy_x.center
        joyX.raw_max = adc.joy_x.max
        if (!_deadzonesLoaded && adc.joy_x.deadzone !== undefined)
          joyX.deadzone = adc.joy_x.deadzone
      }
      if (adc.joy_y) {
        if (raw.joy_y !== undefined) joyY.raw = raw.joy_y
        joyY.raw_min = adc.joy_y.min
        joyY.raw_center = adc.joy_y.center
        joyY.raw_max = adc.joy_y.max
        if (!_deadzonesLoaded && adc.joy_y.deadzone !== undefined)
          joyY.deadzone = adc.joy_y.deadzone
      }
      // 输出响应曲线 (cubic-bezier)
      if (adc.trigger_curve) {
        triggerCurve.x1 = adc.trigger_curve.x1 ?? 50
        triggerCurve.y1 = adc.trigger_curve.y1 ?? 50
        triggerCurve.x2 = adc.trigger_curve.x2 ?? 50
        triggerCurve.y2 = adc.trigger_curve.y2 ?? 50
      }
      if (adc.joy_x_curve) {
        joyXCurve.x1 = adc.joy_x_curve.x1 ?? 50
        joyXCurve.y1 = adc.joy_x_curve.y1 ?? 50
        joyXCurve.x2 = adc.joy_x_curve.x2 ?? 50
        joyXCurve.y2 = adc.joy_x_curve.y2 ?? 50
      }
      if (adc.joy_y_curve) {
        joyYCurve.x1 = adc.joy_y_curve.x1 ?? 50
        joyYCurve.y1 = adc.joy_y_curve.y1 ?? 50
        joyYCurve.x2 = adc.joy_y_curve.x2 ?? 50
        joyYCurve.y2 = adc.joy_y_curve.y2 ?? 50
      }
      if (adc.imu_roll_curve) {
        imuRollCurve.x1 = adc.imu_roll_curve.x1 ?? 50
        imuRollCurve.y1 = adc.imu_roll_curve.y1 ?? 50
        imuRollCurve.x2 = adc.imu_roll_curve.x2 ?? 50
        imuRollCurve.y2 = adc.imu_roll_curve.y2 ?? 50
      }
      if (adc.imu_pitch_curve) {
        imuPitchCurve.x1 = adc.imu_pitch_curve.x1 ?? 50
        imuPitchCurve.y1 = adc.imu_pitch_curve.y1 ?? 50
        imuPitchCurve.x2 = adc.imu_pitch_curve.x2 ?? 50
        imuPitchCurve.y2 = adc.imu_pitch_curve.y2 ?? 50
      }
      if (adc.imu_yaw_curve) {
        imuYawCurve.x1 = adc.imu_yaw_curve.x1 ?? 50
        imuYawCurve.y1 = adc.imu_yaw_curve.y1 ?? 50
        imuYawCurve.x2 = adc.imu_yaw_curve.x2 ?? 50
        imuYawCurve.y2 = adc.imu_yaw_curve.y2 ?? 50
      }
      _deadzonesLoaded = true
    }
    if (data.imu) {
      imu.roll = data.imu.roll
      imu.pitch = data.imu.pitch
      imu.yaw = data.imu.yaw
      imu.gyro_bias_x = data.imu.cal?.gyro_bias_x
      imu.gyro_bias_y = data.imu.cal?.gyro_bias_y
      imu.gyro_bias_z = data.imu.cal?.gyro_bias_z
    }
    if (data.lpf_alpha !== undefined) {
      lpfAlpha.value = data.lpf_alpha
    }
    // 校准位图 (cal_get 载荷末尾追加)。校准完成后会再次拉到, 据此把门口的上锁状态刷新。
    //   只在已经拿到过 get_work_mode 结论时才同步 rfLocked —— 否则连询问都没问过,
    //   却凭一个可能为 0 的默认值断言"射频禁用"是不安全的。
    if (data.cal_mask !== undefined) {
      calMask.value = Number(data.cal_mask) || 0
      if (rfLocked.value !== null) {
        rfLocked.value = (calMask.value & CAL_MASK_ALL) !== CAL_MASK_ALL
      }
    }
  }

  /**
   * 校准扫描期间按观测值单向扩展「显示量程」。
   * 固件只在扫描结束时才把极值写回量程, 扫描过程中前端拿到的仍是旧 min/max,
   * 于是量程条 thumb 一直撞在两端; 这里扩展的只是显示刻度, 不下发设备,
   * 校准完成后 fetchCalData() 会用固件真实值覆盖。
   */
  function extendRangeDuringCal(ch: AdcCal, v: unknown): void {
    if (typeof v !== 'number') return
    if (ch.raw_min !== undefined && v < ch.raw_min) ch.raw_min = v
    if (ch.raw_max !== undefined && v > ch.raw_max) ch.raw_max = v
  }

  /** 轻量实时数据解析：仅 raw + IMU 角度 */
  function applyCalRaw(data: Record<string, any>): void {
    const raw = data.raw
    if (raw) {
      if (raw.trigger !== undefined) trigger.raw = raw.trigger
      if (raw.joy_x !== undefined) joyX.raw = raw.joy_x
      if (raw.joy_y !== undefined) joyY.raw = raw.joy_y
      // 仅模拟量校准期间扩展 (IMU 校准不涉及量程)
      if (runningType.value && runningType.value !== 'imu') {
        extendRangeDuringCal(trigger, raw.trigger)
        extendRangeDuringCal(joyX, raw.joy_x)
        extendRangeDuringCal(joyY, raw.joy_y)
      }
    }
    if (data.imu) {
      if (data.imu.roll !== undefined) imu.roll = data.imu.roll
      if (data.imu.pitch !== undefined) imu.pitch = data.imu.pitch
      if (data.imu.yaw !== undefined) imu.yaw = data.imu.yaw
      if (data.imu.acc) imu.acc = { ...data.imu.acc }
      if (data.imu.rate) imu.rate = { ...data.imu.rate }
    }
  }

  /**
   * 断开场景：校准数据全部归位。
   * 只清本地镜像，不下发任何命令；下次连接由页面重新 cal_get 拉取真值。
   * resolveZeroIMU(false) 让断开瞬间悬着的等待立即失败返回，不留永不 settle 的 Promise。
   */
  function reset (): void {
    stopTimers()
    resolveZeroIMU(false)
    resetAdcCal(trigger)
    resetAdcCal(joyX)
    resetAdcCal(joyY)
    for (const k of Object.keys(imu) as Array<keyof ImuCal>) {
      delete imu[k]
    }
    resetCurve(triggerCurve)
    resetCurve(joyXCurve)
    resetCurve(joyYCurve)
    resetCurve(imuRollCurve)
    resetCurve(imuPitchCurve)
    resetCurve(imuYawCurve)
    lpfAlpha.value = 500
    calProgress.value = 0
    lastMessage.value = ''
    lastType.value = null
    calDirty.value = false
    _deadzonesLoaded = false
    rfLocked.value = null // 下次连接重新查询, 不留上一次的结论
    calMask.value = 0
    rfBypass.value = false
    setupBypass.value = false // 放行额度随连接作废, 重连要重新点一次
  }

  return {
    trigger,
    joyX,
    joyY,
    imu,
    triggerCurve,
    joyXCurve,
    joyYCurve,
    imuRollCurve,
    imuPitchCurve,
    imuYawCurve,
    lpfAlpha,
    runningType,
    calProgress,
    lastMessage,
    lastType,
    startCal,
    startCalStep,
    cancelCal,
    pollStatus,
    fetchCalData,
    // ---- RF 安全门 ----
    rfLocked,
    rfBypass,
    setupBypass,
    calMask,
    missingItems,
    fetchWorkMode,
    setRfBypass,
    resetCal,
    applyCalRaw,
    setDeadzone,
    setLpf,
    setCurve,
    calDirty,
    saveCal,
    reloadFromNvs,
    zeroIMU,
    startStatusPolling,
    startCalTimeout,
    startCalDataPolling,
    stopTimers,
    stopCalDataPolling,
    handleResponse,
    reset,
  }
})
