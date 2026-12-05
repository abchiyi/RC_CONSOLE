/**
 * commands.ts — 固件二进制协议命令层
 *
 * 请求：payload = u16 cmd_id + 参数（与固件 dispatch_binary 对齐）
 * 响应：payload = u8 status + u16 cmd_id + data（data 由本层解码为旧 JSON 同字段名对象，Store 接口不变）
 * 事件：payload = u16 event_id + u8 content_type + data
 *
 * 实时 raw+IMU 已并入 STREAM content_type=1（§5.7/§5.11），字段顺序：trigger, joy_x, joy_y, roll, pitch, yaw。
 */

import {
  CMD,
  FRAME_REQUEST,
  FRAME_FRAGMENT,
  FLAG_FRAGMENTED,
  STATUS_OK,
  STATUS_INTERNAL,
  STREAM_CHANNELS,
  STREAM_RAW_IMU,
  STREAM_POWER,
  STREAM_LINK,
  STREAM_CRSF_TELEM,
  STREAM_FACTORY,
  STREAM_XBOX_OUTPUT,
  EVENT_STREAM_DATA,
  EVENT_TRAINER_STATE,
  Writer,
  Reader,
  buildFrame,
  parseTlvList,
  cmdNameToId,
  cmdIdToName,
  bytesToB64Url,
  b64UrlToBytes,
} from './protocol'
import type { ModelChannel, ModelConfig } from '@/stores/config'
import { RAW_MIN, RAW_CENTER, RAW_MAX } from './crsf'

// ── 教练输入 / Trainer（与固件 config.h TrainerConfig / codec write_trainer_fields 一致）──

export const TRAINER_CH_OFF = 0xFF
export const TRAINER_CH_COUNT = 8

/** 教练通道叠加项（输出通道 → 教练帧通道映射，EdgeTX Trainer 页一行） */
export interface TrainerChannelCfg {
  /** 教练帧通道 (0-7)，0xFF = 未映射 (Off) */
  trainer_ch: number
  /** 0=Off 1=Replace(替换) 2=Add(叠加) */
  mode: 0 | 1 | 2
  /** 0~100，教练偏移量占比百分比 */
  weight: number
}

export interface TrainerGateCfg {
  enabled: boolean
  /** 监视的输出通道 (0-15) */
  source_channel: number
  /** 区间下限 (CRSF raw) */
  low: number
  /** 区间上限 (CRSF raw) */
  high: number
}

export interface TrainerCfg {
  /** 1=UART/CRSF（待实现）；0=旧蓝牙后端值，固件解码时钳到 UART */
  backend: number
  /** 失联行为：0=保持最后值(hold) 1=回中(992) */
  failsafe: number
  gate: TrainerGateCfg
  /** 16 项，与输出通道一一对应 */
  channels: TrainerChannelCfg[]
}

export function defaultTrainerConfig (): TrainerCfg {
  return {
    backend: 1,
    failsafe: 0,
    gate: { enabled: false, source_channel: 0, low: 1000, high: 2000 },
    channels: Array.from({ length: 16 }, () => ({
      trainer_ch: TRAINER_CH_OFF, mode: 0 as 0, weight: 100,
    })),
  }
}

/**
 * 教练配置裸字段编解码（协议单块命令专用，无模型级 0x14 TLV 包裹）。
 * 布局: [backend u8][failsafe u8][gate: en u8, src u8, low u16, high u16][count u8]
 *       [entry × count: chIdx u8, trainer_ch u8, mode u8, weight u8]
 * 仅编码已映射项，与固件对称。
 */
export function encodeTrainerFields (cfg: TrainerCfg): Uint8Array {
  const w = new Writer()
  w.u8(cfg.backend)
  w.u8(cfg.failsafe)
  w.u8(cfg.gate.enabled ? 1 : 0)
  w.u8(cfg.gate.source_channel)
  w.u16(cfg.gate.low)
  w.u16(cfg.gate.high)
  const mapped = cfg.channels.filter(c => c.trainer_ch !== TRAINER_CH_OFF)
  w.u8(mapped.length)
  cfg.channels.forEach((c, idx) => {
    if (c.trainer_ch === TRAINER_CH_OFF) return
    w.u8(idx)
    w.u8(c.trainer_ch)
    w.u8(c.mode)
    w.u8(c.weight)
  })
  return w.toBytes()
}

export function decodeTrainerFields (r: Reader): TrainerCfg {
  const cfg = defaultTrainerConfig()
  cfg.backend = r.u8()
  cfg.failsafe = r.u8()
  cfg.gate.enabled = r.u8() !== 0
  cfg.gate.source_channel = r.u8()
  cfg.gate.low = r.u16()
  cfg.gate.high = r.u16()
  const count = r.u8()
  for (let k = 0; k < count; k++) {
    const idx = r.u8()
    const tch = r.u8()
    const mode = r.u8()
    const weight = r.u8()
    if (idx >= cfg.channels.length) throw new Error(`教练配置坏数据: 通道下标 ${idx}`)
    cfg.channels[idx] = {
      trainer_ch: tch < TRAINER_CH_COUNT ? tch : TRAINER_CH_OFF,
      mode: (mode <= 2 ? mode : 0) as 0 | 1 | 2,
      weight,
    }
  }
  return cfg
}

// ── Xbox 手柄输出映射 / 灵敏度（与固件 components/xbox_cfg/xbox_cfg.h 逐字节一致）──

/** 模拟轴顺序（同时是 blob 中的顺序） */
export const XBOX_AXIS_KEYS = ['lx', 'ly', 'rx', 'ry', 'lt', 'rt'] as const
export type XboxAxisKey = typeof XBOX_AXIS_KEYS[number]

/** 按钮顺序（同时是 blob 中的顺序，与 espp::xinput::Button 位序一致） */
export const XBOX_BUTTON_KEYS = [
  'dpad_up', 'dpad_down', 'dpad_left', 'dpad_right',
  'start', 'back', 'l3', 'r3',
  'lb', 'rb', 'guide',
  'a', 'b', 'x', 'y',
] as const
export type XboxButtonKey = typeof XBOX_BUTTON_KEYS[number]

/** 物理输入源枚举（数值必须与固件 XboxCfg::Source 一致） */
export const XBOX_SOURCE = {
  NONE: 0,
  IMU_ROLL: 1, IMU_PITCH: 2, IMU_YAW: 3,
  JOY_X: 4, JOY_Y: 5, TRIGGER_PULL: 6, KNOB: 7,
  BTN_LOCK: 8, BTN_MH: 9, BTN_EC11: 10, BTN_SHOT: 11,
  BTN_POWER: 12, BTN_TRIGGER_PUSH: 13,
  KNOB_UP: 14, KNOB_DOWN: 15,
} as const

/** 半周选择（按钮的模拟源） */
export const XBOX_HALF = { BOTH: 0, POSITIVE: 1, NEGATIVE: 2 } as const

export interface XboxSourceOption {
  value: number
  title: string
  /** 十字图/紧凑处用的短名 */
  short: string
  /** IMU 源：只允许映射到模拟轴，需角度量程 */
  imu: boolean
  /** 数字源：物理按钮 / 旋钮事件，只能映射到按钮 */
  digital: boolean
}

/** 全部源（下拉基础数据）。EC11 与波轮是同一器件，界面统一称"旋钮"。 */
export const XBOX_SOURCE_OPTIONS: readonly XboxSourceOption[] = [
  { value: XBOX_SOURCE.NONE, title: '关闭', short: '关闭', imu: false, digital: false },
  { value: XBOX_SOURCE.IMU_ROLL, title: '姿态 Roll', short: 'Roll', imu: true, digital: false },
  { value: XBOX_SOURCE.IMU_PITCH, title: '姿态 Pitch', short: 'Pitch', imu: true, digital: false },
  { value: XBOX_SOURCE.IMU_YAW, title: '姿态 Yaw', short: 'Yaw', imu: true, digital: false },
  { value: XBOX_SOURCE.JOY_X, title: '摇杆 X', short: '摇杆 X', imu: false, digital: false },
  { value: XBOX_SOURCE.JOY_Y, title: '摇杆 Y', short: '摇杆 Y', imu: false, digital: false },
  { value: XBOX_SOURCE.TRIGGER_PULL, title: '扳机「拉」', short: '扳机拉', imu: false, digital: false },
  { value: XBOX_SOURCE.KNOB, title: '旋钮位置', short: '旋钮位置', imu: false, digital: false },
  { value: XBOX_SOURCE.BTN_LOCK, title: '按键 LOCK', short: 'LOCK', imu: false, digital: true },
  { value: XBOX_SOURCE.BTN_MH, title: '按键 MH', short: 'MH', imu: false, digital: true },
  { value: XBOX_SOURCE.BTN_EC11, title: '旋钮按下', short: '旋钮', imu: false, digital: true },
  { value: XBOX_SOURCE.BTN_SHOT, title: '按键 SHOT', short: 'SHOT', imu: false, digital: true },
  { value: XBOX_SOURCE.BTN_POWER, title: '按键 POWER', short: 'POWER', imu: false, digital: true },
  { value: XBOX_SOURCE.BTN_TRIGGER_PUSH, title: '扳机「推」', short: '扳机推', imu: false, digital: true },
  { value: XBOX_SOURCE.KNOB_UP, title: '旋钮上拨', short: '旋钮上拨', imu: false, digital: true },
  { value: XBOX_SOURCE.KNOB_DOWN, title: '旋钮下拨', short: '旋钮下拨', imu: false, digital: true },
]

const XBOX_DIGITAL_SOURCES = new Set<number>(
  XBOX_SOURCE_OPTIONS.filter(o => o.digital).map(o => o.value),
)
const XBOX_IMU_SOURCES = new Set<number>(
  XBOX_SOURCE_OPTIONS.filter(o => o.imu).map(o => o.value),
)

export function isXboxImuSource (source: number): boolean {
  return XBOX_IMU_SOURCES.has(source)
}

export function isXboxDigitalSource (source: number): boolean {
  return XBOX_DIGITAL_SOURCES.has(source)
}

/** 模拟轴可选源：模拟源 + NONE（数字源是布尔量，不允许映射到模拟轴） */
export const XBOX_AXIS_SOURCE_OPTIONS: readonly XboxSourceOption[]
  = XBOX_SOURCE_OPTIONS.filter(o => !o.digital)

/** 按钮可选源：排除 IMU（IMU 只允许映射到模拟轴） */
export const XBOX_BUTTON_SOURCE_OPTIONS: readonly XboxSourceOption[]
  = XBOX_SOURCE_OPTIONS.filter(o => !o.imu)

export const XBOX_HALF_OPTIONS = [
  { value: XBOX_HALF.BOTH, title: '全周 |v|' },
  { value: XBOX_HALF.POSITIVE, title: '正半周 +v' },
  { value: XBOX_HALF.NEGATIVE, title: '负半周 −v' },
] as const

export interface XboxAxisCfg {
  source: number
  invert: boolean
  half_range_deg: number // 5..90，仅 IMU_* 源有效；其余源恒 0
}

export interface XboxButtonCfg {
  source: number
  half: number
  threshold: number // 0..100；数字源恒 0
}

export interface XboxConfig {
  version: number
  axes: Record<XboxAxisKey, XboxAxisCfg>
  buttons: Record<XboxButtonKey, XboxButtonCfg>
}

export const XBOX_BLOB_VERSION = 2
export const XBOX_BLOB_VERSION_V1 = 1
// v1: version + 6 轴 = 19B；v2: 再 + 15 按钮 = 64B
export const XBOX_BLOB_SIZE_V1 = 1 + XBOX_AXIS_KEYS.length * 3
export const XBOX_BLOB_SIZE = 1 + XBOX_AXIS_KEYS.length * 3 + XBOX_BUTTON_KEYS.length * 3

export const XBOX_AXIS_LABELS: Record<XboxAxisKey, string> = {
  lx: '左摇杆 X', ly: '左摇杆 Y', rx: '右摇杆 X',
  ry: '右摇杆 Y', lt: '左扳机 LT', rt: '右扳机 RT',
}

export const XBOX_BUTTON_LABELS: Record<XboxButtonKey, string> = {
  dpad_up: '十字键 ↑', dpad_down: '十字键 ↓', dpad_left: '十字键 ←', dpad_right: '十字键 →',
  start: 'Start', back: 'Back', l3: 'L3 左摇杆按下', r3: 'R3 右摇杆按下',
  lb: 'LB 左肩键', rb: 'RB 右肩键', guide: 'Guide',
  a: 'A', b: 'B', x: 'X', y: 'Y',
}

/** 按钮分组（页面按组折叠；顺序即 blob 索引顺序的子集） */
export const XBOX_BUTTON_GROUPS: ReadonlyArray<{
  title: string
  subtitle: string
  icon: string
  keys: readonly XboxButtonKey[]
}> = [
  { title: '面部键', subtitle: 'A / B / X / Y', icon: 'mdi-gamepad-variant', keys: ['a', 'b', 'x', 'y'] },
  { title: '肩键与摇杆键', subtitle: 'LB / RB / L3 / R3', icon: 'mdi-gamepad-right', keys: ['lb', 'rb', 'l3', 'r3'] },
  { title: '十字键', subtitle: 'D-pad 四方向', icon: 'mdi-axis-arrow', keys: ['dpad_up', 'dpad_down', 'dpad_left', 'dpad_right'] },
  { title: '系统键', subtitle: 'Start / Back / Guide', icon: 'mdi-circle', keys: ['start', 'back', 'guide'] },
]

/** 出厂默认 = 固件 XboxCfg::kDefaults（按钮映射与改造前固定行为一致） */
export function defaultXboxConfig (): XboxConfig {
  const buttons = {} as Record<XboxButtonKey, XboxButtonCfg>
  for (const k of XBOX_BUTTON_KEYS) {
    buttons[k] = { source: XBOX_SOURCE.NONE, half: 0, threshold: 0 }
  }
  buttons.start = { source: XBOX_SOURCE.BTN_POWER, half: 0, threshold: 0 }
  buttons.lb = { source: XBOX_SOURCE.BTN_SHOT, half: 0, threshold: 0 }
  buttons.a = { source: XBOX_SOURCE.BTN_LOCK, half: 0, threshold: 0 }
  buttons.b = { source: XBOX_SOURCE.BTN_MH, half: 0, threshold: 0 }
  buttons.x = { source: XBOX_SOURCE.BTN_EC11, half: 0, threshold: 0 }
  buttons.y = { source: XBOX_SOURCE.BTN_TRIGGER_PUSH, half: 0, threshold: 0 }
  return {
    version: XBOX_BLOB_VERSION,
    axes: {
      lx: { source: XBOX_SOURCE.IMU_ROLL, invert: false, half_range_deg: 25 },
      ly: { source: XBOX_SOURCE.IMU_PITCH, invert: true, half_range_deg: 15 },
      rx: { source: XBOX_SOURCE.JOY_X, invert: false, half_range_deg: 0 },
      ry: { source: XBOX_SOURCE.JOY_Y, invert: false, half_range_deg: 0 },
      lt: { source: XBOX_SOURCE.TRIGGER_PULL, invert: false, half_range_deg: 0 },
      rt: { source: XBOX_SOURCE.NONE, invert: false, half_range_deg: 0 },
    },
    buttons,
  }
}

/** 源短名（十字图标注用） */
export function xboxSourceShort (source: number): string {
  return XBOX_SOURCE_OPTIONS.find(o => o.value === source)?.short ?? '?'
}

/** 解码 6 个模拟轴（v1/v2 前 19B 布局相同）；strict=v2 时额外拒绝非 IMU 带量程 */
function decodeXboxAxes (bytes: Uint8Array, cfg: XboxConfig, strict: boolean): void {
  for (const [i, key] of XBOX_AXIS_KEYS.entries()) {
    const p = 1 + i * 3
    const source = bytes[p] ?? 0
    const invert = bytes[p + 1] ?? 0
    const half = bytes[p + 2] ?? 0
    if (source >= XBOX_SOURCE_OPTIONS.length || isXboxDigitalSource(source) || invert > 1) {
      throw new Error(`Xbox 配置 ${key} 源/翻转值非法`)
    }
    const imu = isXboxImuSource(source)
    if (imu && (half < 5 || half > 90)) {
      throw new Error(`Xbox 配置 ${key} 角度量程须在 5..90°`)
    }
    if (strict && !imu && half !== 0) {
      throw new Error(`Xbox 配置 ${key} 非姿态源不应带角度量程`)
    }
    cfg.axes[key] = { source, invert: invert !== 0, half_range_deg: imu ? half : 0 }
  }
}

/** 解码 15 个按钮（仅 v2） */
function decodeXboxButtons (bytes: Uint8Array, cfg: XboxConfig): void {
  const b0 = 1 + XBOX_AXIS_KEYS.length * 3
  for (const [i, key] of XBOX_BUTTON_KEYS.entries()) {
    const p = b0 + i * 3
    const source = bytes[p] ?? 0
    const half = bytes[p + 1] ?? 0
    const threshold = bytes[p + 2] ?? 0
    if (source >= XBOX_SOURCE_OPTIONS.length || half > XBOX_HALF.NEGATIVE || threshold > 100) {
      throw new Error(`Xbox 配置按钮 ${key} 参数非法`)
    }
    if (isXboxImuSource(source)) {
      throw new Error(`Xbox 配置按钮 ${key} 不允许映射 IMU（IMU 只用于模拟轴）`)
    }
    const digital = source === XBOX_SOURCE.NONE || isXboxDigitalSource(source)
    cfg.buttons[key] = digital
      ? { source, half: 0, threshold: 0 }
      : { source, half, threshold: threshold === 0 ? 50 : threshold }
  }
}

/** v2 64B（或 v1 19B）blob → 配置对象；v1 的按钮填出厂默认 */
export function decodeXboxBlob (bytes: Uint8Array): XboxConfig {
  const version = bytes[0] ?? 0
  const cfg = defaultXboxConfig()
  if (version === XBOX_BLOB_VERSION_V1 && bytes.length === XBOX_BLOB_SIZE_V1) {
    decodeXboxAxes(bytes, cfg, false)
    return cfg
  }
  if (version !== XBOX_BLOB_VERSION || bytes.length !== XBOX_BLOB_SIZE) {
    throw new Error(`Xbox 配置版本/长度不符: v${version}, ${bytes.length}B`)
  }
  decodeXboxAxes(bytes, cfg, true)
  decodeXboxButtons(bytes, cfg)
  return cfg
}

/** 配置对象 → v2 64B blob（前端先规范化+校验，避免设备回 S_BAD_PARAM） */
export function encodeXboxBlob (cfg: XboxConfig): Uint8Array {
  const out = new Uint8Array(XBOX_BLOB_SIZE)
  out[0] = XBOX_BLOB_VERSION
  for (const [i, key] of XBOX_AXIS_KEYS.entries()) {
    const a = cfg.axes[key]
    if (isXboxDigitalSource(a.source)) {
      throw new Error(`Xbox 配置 ${key} 数字源不能映射到模拟轴`)
    }
    const imu = isXboxImuSource(a.source)
    const half = imu ? Math.min(90, Math.max(5, Math.round(a.half_range_deg))) : 0
    const p = 1 + i * 3
    out[p] = a.source & 0xff
    out[p + 1] = a.invert ? 1 : 0
    out[p + 2] = half
  }

  const b0 = 1 + XBOX_AXIS_KEYS.length * 3
  for (const [i, key] of XBOX_BUTTON_KEYS.entries()) {
    const b = cfg.buttons[key]
    if (isXboxImuSource(b.source)) {
      throw new Error(`Xbox 配置按钮 ${key} 不允许映射 IMU`)
    }
    const digital = b.source === XBOX_SOURCE.NONE || isXboxDigitalSource(b.source)
    const p = b0 + i * 3
    out[p] = b.source & 0xff
    out[p + 1] = digital ? 0 : Math.min(XBOX_HALF.NEGATIVE, Math.max(0, b.half))
    out[p + 2] = digital ? 0 : Math.min(100, Math.max(1, Math.round(b.threshold || 50)))
  }
  return out
}

// ── 枚举名称表（对齐固件 protocol.h） ──

const INPUT_SOURCE_NAMES = [
  'NONE', 'BUTTON_LOCK', 'BUTTON_MH', 'BUTTON_EC11_BTN', 'BUTTON_SHOT',
  'ANALOG_TRIGGER', 'ANALOG_JOYSTICK_X', 'ANALOG_JOYSTICK_Y',
  'IMU_ROLL', 'IMU_PITCH', 'KNOB_EC11', 'MIX', 'IMU_YAW',
]

const TRIGGER_NAMES = ['SINGLE_CLICK', 'DOUBLE_CLICK', 'LONG_PRESS', 'LONG_PRESS_UP', 'PRESS', 'RELEASE']

/** 通道触发动作 (与固件 ChannelAction 一致) */
const CHANNEL_ACTION_NAMES = ['NONE', 'BEEP']

/** 触发动作名 → 枚举 id */
export function actionToId(a: string): number {
  const i = CHANNEL_ACTION_NAMES.indexOf(a)
  return i > 0 ? i : 0
}

/** 触发动作枚举 id → 名 */
export function actionFromId(id: number): string {
  return CHANNEL_ACTION_NAMES[id] ?? 'NONE'
}

const CAL_TYPE_NAMES = ['none', 'trigger', 'joy_x', 'joy_y', 'imu', 'joy_xy']

/** 输出响应曲线类型 (cubic-bezier): 与固件 CMD_CAL_SET_CURVE type 一致 */
const CURVE_TYPE_NAMES = ['none', 'trigger', 'joy_x', 'joy_y', 'imu_roll', 'imu_pitch', 'imu_yaw']

function sourceToId(s: string): number {
  const idx = INPUT_SOURCE_NAMES.indexOf(s)
  return idx > 0 ? idx : 0
}

function sourceFromId(id: number): string {
  return INPUT_SOURCE_NAMES[id] ?? 'NONE'
}

function triggerToId(t: string): number {
  if (t === 'NONE') return 0xFF
  const idx = TRIGGER_NAMES.indexOf(t)
  return idx >= 0 ? idx : 0
}

function triggerFromId(id: number): string {
  if (id === 0xFF) return 'NONE'
  return TRIGGER_NAMES[id] ?? 'SINGLE_CLICK'
}

function calTypeToId(t: string): number {
  const idx = CAL_TYPE_NAMES.indexOf(t)
  return idx > 0 ? idx : 0
}

function calTypeFromId(id: number): string {
  return CAL_TYPE_NAMES[id] ?? 'none'
}

function curveTypeToId(t: string): number {
  const idx = CURVE_TYPE_NAMES.indexOf(t)
  return idx > 0 ? idx : 0
}

function curveTypeFromId(id: number): string {
  return CURVE_TYPE_NAMES[id] ?? 'none'
}

/** 单帧最大 payload：超过则拆成 FRAGMENT 帧 */
const SINGLE_FRAME_MAX = 1000
const FRAGMENT_CHUNK = 512

// ── 请求编码 ──

/** 编码请求，返回帧数组（大 payload 自动分片为 FRAGMENT 帧） */
export function encodeRequest(cmd: string, params?: Record<string, unknown>): Uint8Array[] {
  const id = cmdNameToId(cmd)
  if (id === null) throw new Error(`未知命令: ${cmd}`)
  const w = new Writer().u16(id)
  if (params) encodeParams(id, w, params)
  const payload = w.toBytes()
  if (payload.length <= SINGLE_FRAME_MAX) {
    return [buildFrame(FRAME_REQUEST, payload)]
  }
  return buildFragmented(payload)
}

function encodeParams(id: number, w: Writer, params: Record<string, unknown>): void {
  switch (id) {
    case CMD.GET_MODEL:
    case CMD.SET_ACTIVE:
    case CMD.SET_RUNTIME_MODEL:
      w.u8(Number(params.slot ?? 0))
      break
    case CMD.SET_MODEL:
      w.u8(Number(params.slot ?? 0))
      if (params.diff) {
        // 差分同步: flags=0x01 (FLAG_PARTIAL), 固件按现有 RAM 模型合并缺失字段
        w.u8(1)
        const d = params.diff as {
          name: string | null
          channels: Map<number, ModelChannel>
          curveEnabled: boolean | null
          modelId: number | null
        }
        w.bytes(encodeModelDiffTlv(d.name, d.channels, d.curveEnabled, d.modelId))
      } else {
        // 全量覆盖: flags=0x00 (兼容旧语义, 缺失字段恢复默认)
        w.u8(0)
        if (params.data) w.bytes(encodeModelTlv(params.data as ModelConfig))
      }
      break
    case CMD.CAL_START:
      w.u8(calTypeToId(String(params.type ?? 'none')))
      break
    case CMD.CAL_STEP:
      w.u8(calTypeToId(String(params.type ?? 'joy_x')))
      w.u8(Number(params.step ?? 0))
      break
    case CMD.CAL_SET_DEADZONE:
      w.u8(calTypeToId(String(params.type ?? 'trigger')))
      w.u16(Number(params.deadzone ?? 0))
      break
    case CMD.CAL_SET_LPF_ALPHA:
      w.u16(Number(params.alpha ?? 500))
      break
    case CMD.CAL_SET_CURVE:
      w.u8(curveTypeToId(String(params.type ?? 'trigger')))
      w.i8(Number(params.x1 ?? 50))
      w.i8(Number(params.y1 ?? 50))
      w.i8(Number(params.x2 ?? 50))
      w.i8(Number(params.y2 ?? 50))
      break
    case CMD.SET_POWER_CFG:
      w.u16(Number(params.idle_warning_s ?? 0))
      w.u16(Number(params.idle_shutdown_s ?? 0))
      break
    case CMD.ELRS_SET_PARAM:
      w.u8(Number(params.field_id ?? 0))
      w.i32(Number(params.value ?? 0))
      break
    case CMD.STREAM_START:
      w.u8(Number(params.content_type ?? 0))
      w.u16(Number(params.interval_ms ?? 20))
      w.u8(Number(params.flags ?? 0))
      break
    case CMD.SET_TELEM2:
      // 独占遥测转发端口位掩码: bit0=USB, bit1=BLE
      // ⚠ 自锁风险 (FE-02): 被置位的端口会转为**纯 CRSF 遥测输出口**，该口的二进制
      //   指令由固件通道层门卫**静默丢弃**（上位机侧表现为无响应），且该值**落 NVS
      //   持久化**（重启不恢复）。固件拒绝 mask=0x03（两口全占）。
      //   解除方式只有三种: 从另一个未被占用的口改回、NVS 全分区擦除、出厂复位。
      //   → UI 侧必须提示用户，并禁止把"当前正在使用的那个口"置位。
      w.u8(Number(params.mask ?? 0))
      break
    case CMD.SET_TELEM_RSSI_MODE:
      // 转发出口的 RSSI 字节口径: 0=ELRS 原生 int8 dBm(透传) / 1=TBS·Crossfire uint8=-dBm
      //   两种口径对同一字节的解释互斥: ELRS 的 0xD4(-44 dBm) 若被按 uint8 读成 212，
      //   即 -212 dBm 越界 → 地面站显示 0%。第三方手机地面站按后者解析，故默认 1。
      w.u8(Number(params.mode ?? 1) ? 1 : 0)
      break
    case CMD.SET_LOCK_ZERO:
      // 「AUX1 解锁时三轴归零」开关: 0=关, 1=开
      w.u8(Number(params.enable ?? 0) ? 1 : 0)
      break
    case CMD.SET_SILENT:
      // 「静音模式」开关: 0=关 (有提示音), 1=开 (蜂鸣器全局禁鸣)
      w.u8(Number(params.enable ?? 0) ? 1 : 0)
      break
    case CMD.SET_RF_BYPASS:
      // RF 安全门旁路: 0=恢复安全门, 1=未校准也放行射频 (仅本次上电有效)
      w.u8(Number(params.enable ?? 0) ? 1 : 0)
      break
    case CMD.XBOX_GET_CFG:
      // 无参数：设备回 19B blob
      break
    case CMD.XBOX_SET_CFG:
      // 19B blob（u8 version + 6×{source,invert,half_range_deg}）
      if (params.data instanceof Uint8Array) w.bytes(params.data)
      break
    // ── 教练输入 / Trainer ──
    case CMD.TRAINER_GET_CONFIG:
      w.u8(Number(params.slot ?? 0))
      break
    case CMD.TRAINER_SET_CONFIG:
      w.u8(Number(params.slot ?? 0))
      w.bytes(encodeTrainerFields(params.trainer as TrainerCfg))
      break
    // ── 许可证（仅付费版固件）──
    case CMD.LICENSE_CHALLENGE:
      // 无参数：设备回 salt(16) ‖ mac(6) ‖ chip_rev(1)
      break
    case CMD.LICENSE_ACTIVATE:
      // 96B = secret(32) ‖ sig(64)
      //   接受两种入参：已解码的字节（data）或 base64url 串（license）。
      //   串非法时不写任何字节 —— 设备会因长度不符回 S_BAD_PARAM，
      //   比在编码层抛异常更稳（调用方也能先自行校验长度给出准确提示）。
      if (params.data instanceof Uint8Array) {
        w.bytes(params.data)
      } else if (typeof params.license === 'string') {
        const bytes = b64UrlToBytes(params.license)
        if (bytes) w.bytes(bytes)
      }
      break
    case CMD.LICENSE_STATUS:
    case CMD.LICENSE_TRIAL:
      // 无参数
      break
    case CMD.OTA_BEGIN:
      w.u32(Number(params.size ?? 0))
      break
    case CMD.OTA_CHUNK:
      // F-28: u32 offset(本片首字节在镜像中的绝对偏移) + 数据(可空)
      // 负载 ≤4B(仅 offset 或无负载) = 进度探针: 固件只回读"已接受累计", 不写 flash
      w.u32(Number(params.offset ?? 0))
      if (params.data instanceof Uint8Array) w.bytes(params.data)
      break
    case CMD.ELRS_FLASH_BEGIN:
      // §5.14: u32 offset + u32 image_size + u8 flags(bit0=烧录前整片擦除)
      w.u32(Number(params.offset ?? 0))
      w.u32(Number(params.image_size ?? 0))
      w.u8(Number(params.flags ?? 0))
      break
    case CMD.ELRS_FLASH_CHUNK:
      // §5.14: u32 offset(本片首字节绝对地址) + 原始固件字节
      w.u32(Number(params.offset ?? 0))
      if (params.data instanceof Uint8Array) w.bytes(params.data)
      break
    // ── 配置备份 / 还原（§5.15）──
    case CMD.CONFIG_EXPORT_BEGIN:
      // flags: bit0 = pretty(缩进输出)
      w.u8(Number(params.flags ?? 0))
      break
    case CMD.CONFIG_EXPORT_CHUNK:
      w.u32(Number(params.offset ?? 0))
      w.u16(Number(params.want ?? 2048))
      break
    case CMD.CONFIG_IMPORT_BEGIN:
      w.u32(Number(params.total_len ?? 0))
      w.u16(Number(params.crc16 ?? 0))
      w.u8(Number(params.flags ?? 0))
      break
    case CMD.CONFIG_IMPORT_CHUNK:
      w.u32(Number(params.offset ?? 0))
      if (params.data instanceof Uint8Array) w.bytes(params.data)
      break
    default:
      break
  }
}

/** 大 payload 分片：payload = u16 frag_id + u8 total + u8 index + u16 total_len + u8 orig_type + data */
function buildFragmented(payload: Uint8Array): Uint8Array[] {
  const fragId = Math.floor(Math.random() * 0xffff)
  const total = Math.ceil(payload.length / FRAGMENT_CHUNK)
  const frames: Uint8Array[] = []
  for (let i = 0; i < total; i++) {
    const data = payload.subarray(i * FRAGMENT_CHUNK, (i + 1) * FRAGMENT_CHUNK)
    const w = new Writer()
      .u16(fragId).u8(total).u8(i).u16(payload.length).u8(FRAME_REQUEST)
      .bytes(data)
    frames.push(buildFrame(FRAME_FRAGMENT, w.toBytes(), FLAG_FRAGMENTED))
  }
  return frames
}

// ── 模型 TLV 编码/解码 ──

/** 每个通道支持的按钮挡位数 (与固件 MODEL_GEAR_COUNT 一致) */
export const GEAR_COUNT = 5

/**
 * gear[n] 对应的通道级 TLV tag。
 * tag 序列不连续: 0x05..0x10 已被量程/reverse/condition/mix/lock 占用,
 * 扩到 5 挡只能追加 0x11 / 0x12 (旧固件按未知 tag 跳过, 仅保留前 3 挡)。
 */
const GEAR_TAGS = [0x02, 0x03, 0x04, 0x11, 0x12] as const

/**
 * 通道默认配置。
 *
 * 注意单位: output_min/max/center、各挡位 value、condition 阈值、lock_value 全部是 **CRSF raw** (186/991/1796)，
 * 与固件 ModelChannel 默认值 (lib/Config/config.h:63-105) 一致。
 * UI 层 (pages/config.vue) 负责 raw ↔ μs 换算，此处绝不能写 μs 值（否则经 rawToUs 二次换算会溢出量程）。
 */
const DEFAULT_CHANNEL: ModelChannel = {
  source: 'NONE',
  gears: Array.from({ length: GEAR_COUNT }, () => ({ trigger: 'NONE', value: RAW_MIN })),
  input_min: 0,
  input_center: 0,
  input_max: 0,
  output_min: RAW_MIN,
  output_center: RAW_CENTER,
  output_max: RAW_MAX,
  deadzone: 0,
  ec11_step: 50,
  reverse: false,
  condition: {
    enabled: false, source_channel: 0, low: RAW_MIN, high: RAW_MAX,
    switch_source: false, value: RAW_CENTER, alt_source: 'NONE',
  },
  lock_enabled: false,
  lock_value: RAW_CENTER,
  lock_reset_input: false,
  default_value: 0,
  mix_items: [],
  triggers: [],
  aux_source: 'NONE',
}

/** 深拷贝默认通道: 避免多个回退通道共享 condition / mix_items / gears 引用而被互相串改 */
function defaultChannel(): ModelChannel {
  return {
    ...DEFAULT_CHANNEL,
    gears: DEFAULT_CHANNEL.gears.map(g => ({ ...g })),
    condition: { ...DEFAULT_CHANNEL.condition },
    mix_items: [],
    triggers: [],
    lock_reset_input: false,
    aux_source: 'NONE',
  }
}

/** 模型对象 TLV：0x01 name, 0x02..0x11 通道 0..15, 0x12 curve_enabled
 *  legacyMix=true 时按 V1 固件布局编码（0x0F 旧布局, 见 Legacy_Config_Import_Plan.md） */
export function encodeModelTlv(model: ModelConfig, legacyMix = false): Uint8Array {
  const w = new Writer()
  if (model.name) w.tlv(0x01, new Writer().str(model.name).toBytes())
  if (model.curve_enabled !== undefined) {
    w.tlv(0x12, new Writer().u8(model.curve_enabled ? 1 : 0).toBytes())
  }
  if (model.model_id !== undefined) w.tlv(0x13, new Writer().u8(model.model_id).toBytes())
  const channels = model.channels ?? []
  for (let i = 0; i < 16 && i < channels.length; i++) {
    const ch = channels[i]
    if (ch) w.tlv(0x02 + i, encodeChannelTlv(ch, legacyMix))
  }
  return w.toBytes()
}

/**
 * 差分模型 TLV: 仅发送变化的 name (null=未变, 不发送) 与指定的通道索引集合。
 * 固件收到 flags=FLAG_PARTIAL 时按现有 RAM 模型合并: 未提及的字段/通道保持原值。
 */
export function encodeModelDiffTlv(
  name: string | null,
  channels: Map<number, ModelChannel>,
  curveEnabled: boolean | null = null,
  modelId: number | null = null,
): Uint8Array {
  const w = new Writer()
  // name 有变化就发送 (即使空串, 用于清空模型名)
  if (name !== null) w.tlv(0x01, new Writer().str(name).toBytes())
  // 模型级曲线总开关有变化才发送
  if (curveEnabled !== null) w.tlv(0x12, new Writer().u8(curveEnabled ? 1 : 0).toBytes())
  // 模型 ID 有变化才发送
  if (modelId !== null) w.tlv(0x13, new Writer().u8(modelId).toBytes())
  for (const [idx, ch] of channels) {
    if (idx >= 0 && idx < 16) w.tlv(0x02 + idx, encodeChannelTlv(ch))
  }
  return w.toBytes()
}

export function encodeChannelTlv(ch: ModelChannel, legacyMix = false): Uint8Array {
  const w = new Writer()
  w.tlv(0x01, new Writer().u8(sourceToId(ch.source ?? 'NONE')).toBytes())
  const gears = (ch.gears ?? []).slice(0, GEAR_COUNT)
  for (let g = 0; g < GEAR_COUNT; g++) {
    const ge = gears[g]
    if (!ge) continue
    w.tlv(GEAR_TAGS[g]!, new Writer().u8(triggerToId(ge.trigger)).u16(ge.value).toBytes())
  }
  if (ch.input_min !== undefined) w.tlv(0x05, new Writer().i32(ch.input_min).toBytes())
  if (ch.input_center !== undefined) w.tlv(0x06, new Writer().i32(ch.input_center).toBytes())
  if (ch.input_max !== undefined) w.tlv(0x07, new Writer().i32(ch.input_max).toBytes())
  if (ch.output_min !== undefined) w.tlv(0x08, new Writer().i32(ch.output_min).toBytes())
  if (ch.output_center !== undefined) w.tlv(0x09, new Writer().i32(ch.output_center).toBytes())
  if (ch.output_max !== undefined) w.tlv(0x0a, new Writer().i32(ch.output_max).toBytes())
  if (ch.deadzone !== undefined) w.tlv(0x0b, new Writer().i32(ch.deadzone).toBytes())
  if (ch.ec11_step !== undefined) w.tlv(0x0c, new Writer().i32(ch.ec11_step).toBytes())
  if (ch.reverse !== undefined) w.tlv(0x0d, new Writer().u8(ch.reverse ? 1 : 0).toBytes())
  if (ch.condition) {
    const c = ch.condition
    w.tlv(0x0e, new Writer()
      .u8(c.enabled ? 1 : 0).u8(c.source_channel ?? 0).u16(c.low ?? 1000).u16(c.high ?? 2000)
      .u8(c.switch_source ? 1 : 0).u16(c.value ?? 0).u8(sourceToId(c.alt_source ?? 'NONE'))
      .toBytes())
  }
  if (ch.mix_items !== undefined) {
    const items = (ch.mix_items ?? []).slice(0, 4)
    const t = new Writer()
    if (legacyMix) {
      // V1 布局: [enabled, count, items...] —— mix_enabled 独立字节 (V1 固件语义)
      t.u8(ch.mix_enabled ? 1 : 0).u8(items.length)
    } else {
      // V2 布局: [count, items...] —— mix 数量由 items 长度派生
      t.u8(items.length)
    }
    for (const m of items) t.u8(sourceToId(m.src ?? 'NONE')).i8(m.w ?? 0).u8(m.reverse ? 1 : 0)
    w.tlv(0x0f, t.toBytes())
  }
  if (ch.lock_enabled !== undefined || ch.lock_value !== undefined) {
    w.tlv(0x10, new Writer().u8(ch.lock_enabled ? 1 : 0).u16(ch.lock_value ?? 0).toBytes())
  }
  if (ch.lock_reset_input !== undefined) {
    w.tlv(0x14, new Writer().u8(ch.lock_reset_input ? 1 : 0).toBytes())
  }
  if (ch.aux_source && ch.aux_source !== 'NONE') {
    w.tlv(0x15, new Writer().u8(sourceToId(ch.aux_source)).toBytes())
  }
  if (ch.default_value !== undefined && !legacyMix) {
    // 0x16 default_value 是 V2 新增 tag, V1 固件不认识 → V1 布局下跳过
    w.tlv(0x16, new Writer().u16(ch.default_value).toBytes())
  }
  if (ch.triggers?.length) {
    const items = ch.triggers.slice(0, 5)
    const t = new Writer().u8(items.length)
    for (const g of items) {
      t.u16(g.low ?? 0).u16(g.high ?? 0)
        .u8(actionToId(g.action ?? 'NONE')).u8(g.param ?? 0).u8(g.enabled === false ? 0 : 1)
    }
    w.tlv(0x13, t.toBytes())
  }
  return w.toBytes()
}

export function decodeModelTlv(data: Uint8Array, legacyMix = false): ModelConfig {
  const model: ModelConfig = { name: '', channels: [], curve_enabled: true, model_id: 0 }
  for (const { tag, value } of parseTlvList(data)) {
    if (tag === 0x01) {
      // 防御: name 字段数据异常(如长度越界)时降级为空名, 不让整个响应丢失
      try {
        model.name = new Reader(value).str()
      } catch {
        model.name = ''
      }
    } else if (tag === 0x12) {
      model.curve_enabled = !!new Reader(value).u8()
    } else if (tag === 0x13) {
      model.model_id = new Reader(value).u8()
    } else if (tag >= 0x02 && tag <= 0x11) {
      const idx = tag - 0x02
      if (idx < 16) {
        try {
          model.channels[idx] = decodeChannelTlv(value, legacyMix)
        } catch {
          // 单个通道解析失败不致命, 保留默认通道
        }
      }
    }
  }
  const channels: ModelChannel[] = []
  for (let i = 0; i < 16; i++) channels[i] = model.channels[i] ?? defaultChannel()
  model.channels = channels
  return model
}

function decodeChannelTlv(value: Uint8Array, legacyMix = false): ModelChannel {
  const ch: Partial<ModelChannel> = {}
  for (const { tag, value: val } of parseTlvList(value)) {
    const r = new Reader(val)
    switch (tag) {
      case 0x01: ch.source = sourceFromId(r.u8()); break
      case 0x02:
      case 0x03:
      case 0x04:
      case 0x11:
      case 0x12: {
        const gi = GEAR_TAGS.indexOf(tag as typeof GEAR_TAGS[number])
        if (gi < 0) break
        if (!ch.gears) {
          ch.gears = Array.from({ length: GEAR_COUNT }, () => ({ trigger: 'NONE', value: RAW_MIN }))
        }
        ch.gears[gi] = { trigger: triggerFromId(r.u8()), value: r.u16() }
        break
      }
      case 0x05: ch.input_min = r.i32(); break
      case 0x06: ch.input_center = r.i32(); break
      case 0x07: ch.input_max = r.i32(); break
      case 0x08: ch.output_min = r.i32(); break
      case 0x09: ch.output_center = r.i32(); break
      case 0x0a: ch.output_max = r.i32(); break
      case 0x0b: ch.deadzone = r.i32(); break
      case 0x0c: ch.ec11_step = r.i32(); break
      case 0x0d: ch.reverse = !!r.u8(); break
      case 0x0e: {
        ch.condition = {
          enabled: !!r.u8(),
          source_channel: r.u8(),
          low: r.u16(),
          high: r.u16(),
          switch_source: !!r.u8(),
          value: r.u16(),
          alt_source: sourceFromId(r.u8()),
        }
        break
      }
      case 0x0f: {
        // V2 布局: [count, items...]; V1 布局(legacyMix): [enabled, count, items...]
        if (legacyMix) ch.mix_enabled = !!r.u8()
        const cnt = Math.min(r.u8(), 4)
        ch.mix_items = []
        for (let i = 0; i < cnt; i++) {
          ch.mix_items.push({ src: sourceFromId(r.u8()), w: r.i8(), reverse: !!r.u8() })
        }
        break
      }
      case 0x10: ch.lock_enabled = !!r.u8(); ch.lock_value = r.u16(); break
      case 0x14: ch.lock_reset_input = !!r.u8(); break
      case 0x15: ch.aux_source = sourceFromId(r.u8()); break
      case 0x16: ch.default_value = r.u16(); break
      case 0x13: {
        const cnt = Math.min(r.u8(), 5)
        ch.triggers = []
        for (let i = 0; i < cnt; i++) {
          ch.triggers.push({
            low: r.u16(), high: r.u16(),
            action: actionFromId(r.u8()), param: r.u8(), enabled: !!r.u8(),
          })
        }
        break
      }
      default: break
    }
  }
  return { ...defaultChannel(), ...ch } as ModelChannel
}

// ── 响应解码（还原为旧 JSON 字段名对象） ──

export function decodeResponse(cmdId: number, status: number, data: Uint8Array): Record<string, unknown> | null {
  const name = cmdIdToName(cmdId)
  if (status !== STATUS_OK) {
    // OTA 失败时设备随响应回传具体原因 —— "ota queue create failed" / "ota queue full" /
    //   "ota not started" / "ota task create failed"，以及 esp_err_to_name() 转出的 ESP_ERR_*。
    //   必须透出，否则 UI 只有笼统的「内部错误」，无从区分堆不足、队列积压还是 esp_ota_* 本身失败。
    //   ★ 注意载荷格式分两种，必须按 status 区分，否则必然误读：
    //     · S_INTERNAL —— 固件走 out.str(g_ota_error)，**只有** u8 长度前缀的原因字符串，不带 offset；
    //     · S_SEQ/SIZE —— 固件走 out.u32(期望 offset)，是纯 u32，不带字符串。
    //     旧代码一律按 u32 解析，于是原因字符串的前 4 字节被当成 offset 读走、原因整个丢失。
    if (cmdId === CMD.OTA_BEGIN || cmdId === CMD.OTA_CHUNK || cmdId === CMD.OTA_FINISH) {
      if (status === STATUS_INTERNAL) {
        const reason = safeReadReason(data)
        return {
          cmd: name, ok: false, status, reason,
          error: reason ? `${statusText(status)}（${reason}）` : statusText(status),
        }
      }
      // F-28: SEQ/SIZE 的失败响应带 u32「期望 offset」—— 主机据此从该处重传
      if (cmdId === CMD.OTA_CHUNK && data.length >= 4) {
        return { cmd: name, ok: false, error: statusText(status), status, expected_offset: new Reader(data).u32() }
      }
      return { cmd: name, ok: false, error: statusText(status), status }
    }
    // 配置导入失败: 设备随响应回传具体原因 ——
    //   "no import session" / "crc mismatch" / "low memory" / "snapshot apply failed"
    // 必须透出, 否则 UI 只显示笼统的「参数错误」, 无法区分是传输丢字节、堆不足还是快照解析失败。
    if (cmdId === CMD.CONFIG_IMPORT_APPLY && data.length >= 1) {
      try {
        const rerr = new Reader(data)
        const itemCount = rerr.u8()
        const message = rerr.remaining >= 1 ? rerr.str() : ''
        return {
          cmd: name,
          ok: false,
          status,
          item_count: itemCount,
          message,
          error: message ? `${statusText(status)}（${message}）` : statusText(status),
        }
      } catch { /* 解析失败时落到下面的通用分支 */ }
    }
    return { cmd: name, ok: false, error: statusText(status), status }
  }
  const r = new Reader(data)
  try {
    switch (cmdId) {
      case CMD.GET_INFO: return decodeGetInfo(r, name)
      case CMD.GET_EFUSE: return decodeEfuse(r, name)
      case CMD.GET_SYS_STATS: return decodeSysStats(r, name)
      case CMD.GET_CONFIG: return decodeGetConfig(r, name)
      case CMD.GET_MODEL: return { cmd: name, ...decodeModelTlv(data) }
      case CMD.CAL_STATUS: return decodeCalStatus(r, name)
      case CMD.CAL_GET: return decodeCalGet(r, name)
      case CMD.GET_WORK_MODE: return decodeWorkMode(r, name)
      case CMD.CAL_RESET: return { cmd: name, ok: true, cal_mask: r.u8() }
      case CMD.GET_POWER_CFG: return { cmd: name, idle_warning_s: r.u16(), idle_shutdown_s: r.u16() }
      case CMD.GET_POWER_STATE: return decodePowerState(r, name)
      case CMD.GET_LINK_STATS: return decodeLinkStats(r, name)
      case CMD.ELRS_LIST_FIELDS: return decodeElrsFields(r, name)
      case CMD.OTA_BEGIN:
        return { cmd: name, ok: true, chunk_hint: r.u16(), partition_size: r.u32(), label: r.str() }
      case CMD.OTA_CHUNK:
        return { cmd: name, ok: true, total_written: r.u32(), this_chunk: r.u32() }
      case CMD.OTA_FINISH:
        return { cmd: name, ok: true, total_written: r.u32(), message: r.str() }
      // ── 外部模块烧录会话（§5.14）──
      case CMD.ELRS_FLASH_BEGIN:
        return {
          cmd: name,
          ok: true,
          chunk_hint: r.u16(),
          block_size: r.u32(),
          image_size: r.u32(),
          target_flash_size: r.u32(),
          // 尾字段: 整片擦除耗时(0=未做整片擦除)。旧固件无此字段, 缺失按 0 处理
          erase_ms: r.remaining >= 4 ? r.u32() : 0,
        }
      case CMD.ELRS_FLASH_CHUNK:
        return { cmd: name, ok: true, accepted_total: r.u32(), written_total: r.u32() }
      case CMD.ELRS_FLASH_FINISH:
        return {
          cmd: name,
          ok: true,
          total_written: r.u32(),
          chunks: r.u32(),
          elapsed_ms: r.u32(),
          md5_ok: !!r.u8(),
          error: r.remaining >= 1 ? r.str() : '',
        }
      case CMD.STREAM_START:
        return { cmd: name, content_type: r.u8(), interval_ms: r.u16(), flags: r.u8() }
      case CMD.SET_TELEM2:
        // 回显生效后的掩码 (bit0=USB, bit1=BLE)
        // 注: 非 OK 状态已在 decodeResponse() 入口提前返回，故此处读到的一定是成功回显；
        //     固件对 mask==0x03 返回 S_BAD_PARAM (自锁保护)，前端会走错误分支。
        return { cmd: name, ok: true, telem2_mask: r.u8() }
      case CMD.SET_TELEM_RSSI_MODE:
        // 回显生效后的口径 (0=ELRS 原生 int8 dBm / 1=TBS·Crossfire uint8=-dBm)
        return { cmd: name, ok: true, rssi_mode: r.u8() }
      case CMD.SET_LOCK_ZERO:
        // 回显生效后的开关值
        return { cmd: name, ok: true, lock_zero_imu: r.u8() !== 0 }
      case CMD.SET_SILENT:
        // 回显生效后的开关值
        return { cmd: name, ok: true, silent_mode: r.u8() !== 0 }
      case CMD.SET_RF_BYPASS:
        // 回显生效后的旁路值 (1 = 安全门已旁路, 射频放行)
        return { cmd: name, ok: true, rf_bypass: r.u8() !== 0 }
      case CMD.XBOX_GET_CFG:
      case CMD.XBOX_SET_CFG:
        // 两者响应同为 19B 生效值 blob；SET 的回显用于核对设备实际采用的配置
        return { cmd: name, ok: true, xbox: decodeXboxBlob(data) }
      // ── 教练输入 / Trainer ──
      case CMD.TRAINER_GET_CONFIG:
        return { cmd: name, ok: true, trainer: decodeTrainerFields(r) }
      case CMD.TRAINER_SET_CONFIG:
        return { cmd: name, ok: true }
      // ── 配置备份 / 还原（§5.15）──
      case CMD.CONFIG_EXPORT_BEGIN:
        return {
          cmd: name, ok: true,
          total_len: r.u32(),
          chunk_hint: r.u16(),
          item_count: r.u8(),
        }
      case CMD.CONFIG_EXPORT_CHUNK: {
        // payload: u32 offset + 原始 JSON 字节
        const offset = r.u32()
        return { cmd: name, ok: true, offset, bytes: data.subarray(r.offset) }
      }
      case CMD.CONFIG_IMPORT_BEGIN:
        return { cmd: name, ok: true, chunk_hint: r.u16() }
      case CMD.CONFIG_IMPORT_CHUNK:
        return { cmd: name, ok: true, accepted_total: r.u32() }
      case CMD.CONFIG_IMPORT_APPLY:
        return { cmd: name, ok: true, item_count: r.u8(), message: r.str() }
      // ── 许可证（仅付费版固件）──
      case CMD.LICENSE_CHALLENGE: {
        // salt(16) ‖ mac(6) ‖ chip_rev(1) = 23B → base64url，供离线签发工具直接食用
        const raw = data.subarray(r.offset)
        if (raw.length < 23) return { cmd: name, ok: false, error: '挑战串长度不足' }
        return {
          cmd: name,
          ok: true,
          challenge: bytesToB64Url(raw),
          mac: macFromChallenge(raw),
          chip_rev: raw[22] ?? 0,
        }
      }
      case CMD.LICENSE_ACTIVATE:
        return { cmd: name, ok: true, activated: r.u8() !== 0 }
      case CMD.LICENSE_STATUS:
        // has_gate=0 → 基础版（无许可证机制）；active_mask 的 bit0 = 已激活
        //   trial: 8h 体验状态（未激活时可能有体验在跑）——都**如实上报**
        return {
          cmd: name,
          ok: true,
          has_gate: r.u8() !== 0,
          active_mask: r.u8(),
          trial_active: r.u8() !== 0,
          trial_remaining: r.i32(),
        }
      case CMD.LICENSE_TRIAL:
        // 固件只回 S_OK / S_BAD_PARAM，无负载
        return { cmd: name, ok: true }
      default:
        return { cmd: name, ok: true }
    }
  } catch {
    return { cmd: name, ok: false, error: '响应解析失败' }
  }
}

/** 挑战串（salt16 ‖ mac6 ‖ chip_rev1）中的 MAC 段 → AA:BB:CC:DD:EE:FF */
function macFromChallenge (raw: Uint8Array): string {
  if (raw.length < 22) return ''
  return Array.from(raw.subarray(16, 22))
    .map(b => b.toString(16).padStart(2, '0').toUpperCase())
    .join(':')
}

function statusText(status: number): string {
  switch (status) {
    case 0: return 'OK'
    case 1: return '未知命令'
    case 2: return '参数错误'
    case 3: return 'NVS 读写失败'
    case 4: return '设备忙' // 字段未就绪/未找到
    case 5: return 'CRC 错误'
    case 6: return '序号错误'
    case 7: return '大小错误'
    case 8: return '不支持'
    case 9: return '内部错误'
    default: return `设备错误(${status})`
  }
}

/**
 * 读取设备随错误响应回传的原因字符串（固件 Proto::Writer::str = u8 长度前缀 + 字节）。
 * 空载荷或越界一律返回空串 —— 诊断信息不该把响应解析拖崩。
 */
function safeReadReason(data: Uint8Array): string {
  if (data.length < 1) return ''
  try {
    return new Reader(data).str()
  } catch {
    return ''
  }
}

function decodeEfuse(r: Reader, name: string): Record<string, unknown> {
  // payload（与固件协议对齐）：9 个 u8
  //   前 7 个逐位反映关键 eFuse 状态；后 2 个是 USB_PHY_SEL 的烧写结果与错误码
  //   （release 变体日志级别 NONE，烧位失败在串口上没有任何痕迹，只能靠这两个字节诊断）
  return {
    cmd: name,
    usb_phy_sel: r.u8() !== 0,        // 0=USB Serial/JTAG, 1=USB OTG (TinyUSB)
    dis_usb_jtag: r.u8() !== 0,       // 1=已禁用 USB JTAG
    dis_usb_serial_jtag: r.u8() !== 0, // 1=已禁用 USB Serial/JTAG
    flash_crypt_cnt: r.u8(),          // 0=未加密 1=Development 3=Release
    secure_boot_en: r.u8() !== 0,     // 1=已启用 secure boot
    dis_download_mode: r.u8() !== 0,  // 1=已禁用下载模式
    secure_mode: r.u8(),              // 0/1/2，与 get_info 一致
    switch_status: r.u8(),            // 0=未尝试（非 Release） 1=已烧写 2=烧写失败
    switch_err: r.u8(),               // 烧写失败时的 esp_err_t
  }
}

/** 组合 u32 hi+lo → number（≤2^53 安全） */
function u64FromHiLo (r: Reader): number {
  const hi = r.u32()
  const lo = r.u32()
  return hi * 0x1_0000_0000 + lo
}

function decodeSysStats (r: Reader, name: string): Record<string, unknown> {
  // payload（与固件 CMD_GET_SYS_STATS 对齐）：
  //   u32 free_heap + u32 largest_block + u32 min_free_heap
  //   + u64 wall_us + u8 core_count + 每核 u64 idle_us（FreeRTOS run-time 计数, esp_timer µs）
  //   CPU% 由前端对两次轮询差分: usage = 1 - Δidle/Δwall
  const free_heap = r.u32()
  const largest_block = r.u32()
  const min_free_heap = r.u32()
  const wall_us = u64FromHiLo(r)
  const core_count = r.u8()
  const cores: number[] = []
  for (let i = 0; i < core_count; i++) {
    cores.push(u64FromHiLo(r))
  }
  return { cmd: name, free_heap, largest_block, min_free_heap, wall_us, cores }
}

function decodeGetInfo(r: Reader, name: string): Record<string, unknown> {
  const device = r.str()
  const fw_version = r.str()
  const hw_version = r.str()
  const model_count = r.u8()
  const channel_count = r.u8()
  const input_src_count = r.u8()
  const input_sources = []
  for (let i = 0; i < input_src_count; i++) {
    input_sources.push({ id: sourceFromId(r.u8()), is_button: !!r.u8(), name: r.str() })
  }
  const btnCount = r.u8()
  const button_triggers: string[] = []
  for (let i = 0; i < btnCount; i++) button_triggers.push(r.str())
  // 安全模式：0=未加密 1=Development 2=Release（旧固件无此字段，按 0 处理）
  const secure_mode = r.remaining >= 1 ? r.u8() : 0
  // 配置 schema 版本（备份编解码引擎用，尾追加字段；旧固件无此字段 → undefined，
  // 由备份流程按 V1 兼容模式处理——未上报等价于早于 V2，见 Legacy_Config_Import_Plan.md §二）
  const cfg_schema_version = r.remaining >= 2 ? `${r.u8()}.${r.u8()}` : undefined
  // 教练输入能力位（尾追加字段；旧固件无此字段 → undefined，视为不支持）
  //   supported=编译启用即 true；usable=许可证激活（执行层门禁在固件叠加层，此位仅供 UI 置灰）
  const trainerSupported = r.remaining >= 1 ? !!r.u8() : undefined
  const trainerUsable = r.remaining >= 1 ? !!r.u8() : undefined
  return {
    cmd: name, device, fw_version, hw_version,
    model_count, channel_count, input_src_count,
    input_sources, button_triggers, secure_mode, cfg_schema_version,
    trainer_supported: trainerSupported,
    trainer_usable: trainerUsable,
  }
}

function decodeGetConfig(r: Reader, name: string): Record<string, unknown> {
  const cfg: Record<string, unknown> = { cmd: name, models: [] }
  for (const { tag, value } of parseTlvList(r.rest())) {
    const rr = new Reader(value)
    if (tag === 0x01) cfg.radio_mode = rr.i32()
    else if (tag === 0x02) cfg.active_model = rr.i32()
    else if (tag === 0x03) cfg.lpf_alpha = rr.i32()
    else if (tag === 0x04) cfg.runtime_model = rr.i32()
    // 遥测转发端口掩码 (bit0=USB, bit1=BLE)：系统页开关的回读来源；无此项 = 固件不支持
    else if (tag === 0x05) cfg.telem2_mask = rr.u8()
    // 转发口 RSSI 口径 (tag 0x07): 1=TBS/Crossfire uint8=-dBm, 0=ELRS 原生 int8 dBm
    else if (tag === 0x07) cfg.telem_rssi_cf = rr.u8() !== 0
    else if (tag === 0x06) cfg.lock_zero_imu = rr.u8() !== 0
    // 静音模式 (tag 0x08): 1=蜂鸣器全局禁鸣; 无此项 = 固件不支持
    else if (tag === 0x08) cfg.silent_mode = rr.u8() !== 0
    else if (tag >= 0x10 && tag <= 0x17) {
      const slot = tag - 0x10
      // 固件仅回模型名 str（完整通道数据经 GET_MODEL 按需拉取）
      ;(cfg.models as ModelConfig[])[slot] = { name: new Reader(value).str(), channels: [], curve_enabled: true, model_id: 0 }
    }
  }
  return cfg
}

function decodeCalStatus(r: Reader, name: string): Record<string, unknown> {
  return {
    cmd: name,
    state: r.u8(),
    type: calTypeFromId(r.u8()),
    progress: r.u8(),
    message: r.str(),
  }
}

function readCalData(r: Reader): Record<string, number | boolean> {
  return {
    min: r.i32(),
    center: r.i32(),
    max: r.i32(),
    deadzone: r.i32(),
    invert: !!r.u8(),
    half_range: r.i32(),
  }
}

function readCurveData(r: Reader): Record<string, number> {
  return { x1: r.i8(), y1: r.i8(), x2: r.i8(), y2: r.i8() }
}

function decodeCalGet(r: Reader, name: string): Record<string, unknown> {
  const adc: Record<string, unknown> = {
    trigger: readCalData(r),
    joy_x: readCalData(r),
    joy_y: readCalData(r),
    trigger_curve: readCurveData(r),
    joy_x_curve: readCurveData(r),
    joy_y_curve: readCurveData(r),
    imu_roll_curve: readCurveData(r),
    imu_pitch_curve: readCurveData(r),
    imu_yaw_curve: readCurveData(r),
  }
  return {
    cmd: name,
    adc,
    imu: { cal: { gyro_bias_x: r.f32(), gyro_bias_y: r.f32(), gyro_bias_z: r.f32() } },
    cal_state: r.u8(),
    lpf_alpha: r.i32(),
    // 校准完成位图 (bit0 扳机 bit1 摇杆X bit2 摇杆Y bit3 IMU)。
    //   固件追加在**载荷末尾**。Reader.u8() 越界会抛异常并让整个 CAL_GET 解析失败,
    //   故必须先看 remaining —— 旧固件没有这一字节时按 0 (未校准) 处理, 保守且安全。
    cal_mask: r.remaining >= 1 ? r.u8() : 0,
  }
}

/** RF 安全门状态 (0x010B): u8 rf_locked + u8 cal_mask + str desc */
function decodeWorkMode(r: Reader, name: string): Record<string, unknown> {
  return {
    cmd: name,
    rf_locked: !!r.u8(),
    cal_mask: r.u8(),
    message: r.str(),
  }
}

function chargeStatusMap(v: number): string {
  if (v === 0) return 'none'
  if (v <= 2) return 'charging'
  if (v === 3) return 'full'
  return 'none'
}

function decodePowerState(r: Reader, name: string): Record<string, unknown> {
  return {
    cmd: name,
    state: 'normal',
    charge: chargeStatusMap(r.u8()),
    battery_mv: r.u16(),
    battery_level: r.u8(), // 电量档位 0~4 (0=警告挡; 1 已取消; 2/3/4=格数)
    vbus_mv: r.u16(),
    sys_mv: r.u16(),
    temp: r.i16() / 10,
    charge_current_ma: r.u16(),
    irq_count: r.u32(),
    activity_src: r.u8(), // 活动源位掩码 (复用原 debug_mode 占位字节; 必须在 irq_count 之后读, 与固件布局一致)
    idle_s: r.u16(),
    vbus_type: r.u8(),
    idpm_limit_ma: r.u16(),
  }
}

function decodeLinkStats(r: Reader, name: string): Record<string, unknown> {
  const valid = !!r.u8()
  const field_count = r.u8()
  const out: Record<string, unknown> = { cmd: name, valid, field_count }
  if (valid) {
    out.ul_rssi = r.i8()
    out.ul_lq = r.u8()
    out.dl_rssi = r.i8()
    out.dl_lq = r.u8()
    r.u8()  // rf_mode: 协议占位, 前端不再消费, 必须读取以保持字节对齐
    out.tx_power = r.u8()
  }
  // 尾字段: CRSF 串口波特率(0 = 未知/旧固件无此字段)。旧固件缺失时按 0 处理,
  //   UI 显示 '--'，不影响其余字段解析。
  out.uart_baud = r.remaining >= 4 ? r.u32() : 0
  return out
}

/** 清理 ELRS 字段文本：剔除非法解码残留（U+FFFD）与不可见控制字符，并去除首尾空白 */
function sanitizeFieldText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001F\u007F-\u009F\uFFFD]/g, '').trim()
}

function decodeElrsFields(r: Reader, name: string): Record<string, unknown> {
  const count = r.u8()
  const fields: Array<Record<string, unknown>> = []
  let truncated = false
  for (let i = 0; i < count; i++) {
    try {
      fields.push(decodeElrsField(r))
    } catch {
      // 声明项数与实际载荷不符（或中途错位）时保留已解析的部分：
      // 整帧判废会让 UI 一直停在上一份旧快照上（表现为「N 项参数只显示一部分」）。
      truncated = true
      break
    }
  }
  return { cmd: name, fields, field_count: count, truncated }
}

/** 单个 ELRS 参数字段（变长）：头 5B + name + unit [+ value + text] [+ options] */
function decodeElrsField(r: Reader): Record<string, unknown> {
  // 字节顺序必须与固件一致：id / parent / hidden / value_valid / type
  const id = r.u8()
  const parent = r.u8()
  const hidden = !!r.u8()
  const valueValid = !!r.u8()
  const f: Record<string, unknown> = {
    id,
    parent,
    hidden,
    value_valid: valueValid,
    type: r.u8(),
    min: r.i32(),
    max: r.i32(),
    step: r.i32(),
    name: sanitizeFieldText(r.str()),
    unit: sanitizeFieldText(r.str()),
  }
  if (valueValid) {
    f.value = r.i32()
    f.text = sanitizeFieldText(r.str())
  }
  // 选项段只在「SELECT 且选项串解析成功」时存在。固件侧编码条件是
  //   type == 9 && optionsText[0] != '\0'（optionsText 仅在选项串完整解析成功时非空，
  //   成功解析的同时 valueValid 也被置 true，失败则两者皆空）。
  // 旧实现只看 type === 9 就无条件读 optCount，遇到无选项的 SELECT 会多读 1B，
  // 之后每个字段都错位，最终越界抛异常使整帧判废 —— 这正是「19 项只渲染 10 项」的根因。
  if (f.type === 9 && valueValid && r.remaining > 0) {
    const optCount = r.u8()
    if (optCount > 0) {
      const opts: string[] = []
      for (let j = 0; j < optCount; j++) opts.push(sanitizeFieldText(r.str()))
      f.options = opts
    }
  }
  return f
}

// ── 流式事件解码 ──

/** XInput input report 长度（wire 20B） */
export const XBOX_REPORT_SIZE = 20

/** 按钮位：XBOX_BUTTON_KEYS 第 i 项在 buttons 位图中的位置（bit11 保留） */
const XBOX_BUTTON_BITS: readonly number[] = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15,
]

export interface XboxLiveData {
  /** 采样任务在跑、数据有效 */
  active: boolean
  /** 正向主机发送 XInput 报告（Xbox 模式且已枚举） */
  usbActive: boolean
  /** 20B 原始 wire 报告（hex 展示用） */
  report: Uint8Array
  buttons: number
  buttonStates: Record<XboxButtonKey, boolean>
  lt: number
  rt: number
  lx: number
  ly: number
  rx: number
  ry: number
  frameSeq: number
}

/**
 * 解码 STREAM_CT_XBOX_OUTPUT 负载：
 *   u8 active + u8 usb_active + 20B report + u32 frame_seq(LE，帧尾可选)
 * report 为 Xbox 360 XInput input report 原始字节，按 espp xinput.hpp::report() 布局：
 *   [0]=0x00 [1]=0x14 [2..3]=buttons LE [4]=LT [5]=RT
 *   [6..7]=LX [8..9]=LY [10..11]=RX [12..13]=RY (i16 LE) [14..19]=reserved
 */
export function decodeXboxOutput(dataBytes: Uint8Array): XboxLiveData {
  if (dataBytes.length < 2 + XBOX_REPORT_SIZE) throw new Error('Xbox 实时帧长度不足')
  const active = dataBytes[0] !== 0
  const usbActive = dataBytes[1] !== 0
  const report = dataBytes.slice(2, 2 + XBOX_REPORT_SIZE)
  const dv = new DataView(report.buffer, report.byteOffset, report.byteLength)
  const buttons = dv.getUint16(2, true)

  const buttonStates = {} as Record<XboxButtonKey, boolean>
  for (const [i, key] of XBOX_BUTTON_KEYS.entries()) {
    buttonStates[key] = (buttons & (1 << (XBOX_BUTTON_BITS[i] ?? 0))) !== 0
  }

  let frameSeq = 0
  if (dataBytes.length >= 2 + XBOX_REPORT_SIZE + 4) {
    const off = 2 + XBOX_REPORT_SIZE
    frameSeq = new DataView(dataBytes.buffer, dataBytes.byteOffset + off, 4).getUint32(0, true)
  }

  return {
    active,
    usbActive,
    report,
    buttons,
    buttonStates,
    lt: report[4] ?? 0,
    rt: report[5] ?? 0,
    lx: dv.getInt16(6, true),
    ly: dv.getInt16(8, true),
    rx: dv.getInt16(10, true),
    ry: dv.getInt16(12, true),
    frameSeq,
  }
}

export function decodeEvent(payload: Uint8Array, streamFlags = 0): Record<string, unknown> | null {
  const r = new Reader(payload)
  if (r.remaining < 3) return null
  const eventId = r.u16()
  const contentType = r.u8()
  // 教练链路状态事件（非流式，负载 = u8 state，无后续 data）
  if (eventId === EVENT_TRAINER_STATE) {
    return { evt: eventId, state: contentType }
  }
  const dataBytes = payload.subarray(r.offset)
  try {
    switch (contentType) {
      case STREAM_CHANNELS: {
        // 帧内首字节为 START 回显的 flags（文档 §5.11），覆盖本地缓存
        const frameFlags = dataBytes.length > 0 ? new Reader(dataBytes).u8() : streamFlags
        return { evt: eventId, contentType, data: decodeChannels(dataBytes.subarray(1), frameFlags) }
      }
      case STREAM_RAW_IMU:
        return { evt: eventId, contentType, data: decodeRawImu(dataBytes) }
      case STREAM_POWER:
        return { evt: eventId, contentType, data: decodePowerState(new Reader(dataBytes), 'stream_power') }
      case STREAM_LINK:
        return { evt: eventId, contentType, data: decodeLinkStats(new Reader(dataBytes), 'stream_link') }
      case STREAM_CRSF_TELEM:
        // 飞控遥测原始帧：不做对象化，整段字节交给遥测 Store 解析
        //   （帧内含 CRSF 二进制，展开成对象既费时又丢失 CRC 校验信息）
        return { evt: eventId, contentType, raw: dataBytes }
      case STREAM_FACTORY:
        return { evt: eventId, contentType, data: decodeFactoryInputs(dataBytes) }
      case STREAM_XBOX_OUTPUT:
        return { evt: eventId, contentType, data: decodeXboxOutput(dataBytes) }
      default:
        return null
    }
  } catch {
    return null
  }
}

/** 通道事件：16 通道（u16 或 11-bit 打包）+ 可选 16×source 名称 */
function decodeChannels(bytes: Uint8Array, streamFlags: number): Record<string, unknown> {
  const packed = !!(streamFlags & 0x02)
  const withSources = !!(streamFlags & 0x01)
  // 长度校验: 短帧直接判废, 避免把缺失字节静默读成 0 (source 会假性显示成 NONE)
  const valueLen = packed ? 22 : 32
  const need = valueLen + (withSources ? 16 : 0)
  if (bytes.length < need) {
    throw new Error(`通道帧长度不足: 需要 ${need}B, 实际 ${bytes.length}B`)
  }
  const channels: number[] = []
  if (packed) {
    channels.push(...unpack11bit(bytes.subarray(0, 22), 16))
  } else {
    const r = new Reader(bytes)
    for (let i = 0; i < 16; i++) channels.push(r.u16())
  }
  let sources: string[] | undefined
  if (withSources) {
    sources = []
    for (let i = 0; i < 16; i++) sources.push(sourceFromId(bytes[valueLen + i] ?? 0))
  }
  return { channels, sources }
}

/**
 * 出厂测试专用帧（content_type=5，固件 STREAM_CT_FACTORY）:
 *   u8 flags | u16 btn_level | u16 btn_edge | i16 knob | u8 press[5] | u16 ch[16] | u8 src[16]
 *   | [扩展] u16 trigger | u16 joy_x | u16 joy_y | i16 roll | i16 pitch | i16 yaw
 * 按钮字段全部来自**固件按钮库的事件回调**（PRESS_DOWN / PRESS_UP），不读通道值：
 *   - btn_level: bit n = InputSource n 当前按下（位号与 INPUT_SOURCE_NAMES 一致）
 *   - btn_edge : bit n = 自上一帧以来翻转过（短按也能捕获，轮询做不到）
 *   - press[n] : 各按钮自开流以来的按下次数（按 Button 枚举顺序，位号与下标一致）
 * 所以模型没把按键挂到通道上、甚至没配挡位，都照样测得出来。
 * knob 是 EC11 的 PCNT 累计格数（有符号），同样与通道映射无关。
 */
function decodeFactoryInputs(bytes: Uint8Array): Record<string, unknown> {
  // 长度校验: 短帧直接判废, 避免把缺失字节静默读成 0 (电平位图会假性显示成"全松开")
  const need = 1 + 2 + 2 + 2 + 5 + 32 + 16
  if (bytes.length < need) {
    throw new Error(`出厂测试帧长度不足: 需要 ${need}B, 实际 ${bytes.length}B`)
  }
  const r = new Reader(bytes)
  const flags = r.u8()
  const btnLevel = r.u16()
  const btnEdge = r.u16()
  const knob = r.i16()
  const press: number[] = []
  for (let i = 0; i < 5; i++) press.push(r.u8())
  const channels: number[] = []
  for (let i = 0; i < 16; i++) channels.push(r.u16())
  const sources: string[] = []
  for (let i = 0; i < 16; i++) sources.push(sourceFromId(r.u8()))
  // 扩展段（新固件才有，追加在帧尾）: 扳机 / 摇杆 ADC 原始值 + IMU 全量数据，仅供观察、不参与判定。
  //   need 仍按旧帧长算 —— 老固件没有这段时 remaining 不足，得到 undefined，按钮与旋钮照旧能解。
  //   量化与轴映射同 STREAM_CT_RAW_IMU（acc g×100 / rate °/s×10，轴映射 {2,0,1}）
  let analog: Record<string, number> | undefined
  if (r.remaining >= 12) {
    const trigger = r.u16()
    const joyX = r.u16()
    const joyY = r.u16()
    const roll = r.i16() / 100
    const pitch = r.i16() / 100
    const yaw = r.i16() / 100
    analog = { trigger, joy_x: joyX, joy_y: joyY, roll, pitch, yaw }
    if (r.remaining >= 12) { // 再有一段: acc ×3 + rate ×3
      const accX = r.i16() / 100
      const accY = r.i16() / 100
      const accZ = r.i16() / 100
      const rateX = r.i16() / 10
      const rateY = r.i16() / 10
      const rateZ = r.i16() / 10
      analog.acc_x = accZ
      analog.acc_y = accX
      analog.acc_z = accY
      analog.rate_x = rateZ
      analog.rate_y = rateX
      analog.rate_z = rateY
    }
  }
  return { flags, btnLevel, btnEdge, knob, press, channels, sources, analog }
}

/** 11-bit 小端位流解包（固件 pack_channels_11bit 的逆过程） */
export function unpack11bit(data: Uint8Array, count: number): number[] {
  const out: number[] = []
  let bitPos = 0
  for (let i = 0; i < count; i++) {
    let val = 0
    for (let b = 0; b < 11; b++) {
      const byteIdx = bitPos >> 3
      const bitIdx = bitPos & 7
      const bit = byteIdx < data.length ? ((data[byteIdx] ?? 0) >> bitIdx) & 1 : 0
      val |= bit << b
      bitPos++
    }
    out.push(val)
  }
  return out
}

/** RAW+IMU 事件：u16 trigger, u16 joy_x, u16 joy_y, i16 roll/pitch/yaw, i16 acc_x/y/z, i16 rate_x/y/z（×100/×10 定点）。
 *  固件 acc/rate 为传感器原始轴，这里按 AHRS installMap {2,0,1} 重映射：新X←原Z, 新Y←原X, 新Z←原Y */
function decodeRawImu(bytes: Uint8Array): Record<string, unknown> {
  const r = new Reader(bytes)
  const raw = { trigger: r.u16(), joy_x: r.u16(), joy_y: r.u16() }
  const roll = r.i16() / 100
  const pitch = r.i16() / 100
  const yaw = r.i16() / 100
  const accX = r.i16() / 100
  const accY = r.i16() / 100
  const accZ = r.i16() / 100
  const rateX = r.i16() / 10
  const rateY = r.i16() / 10
  const rateZ = r.i16() / 10
  return {
    raw,
    imu: {
      roll,
      pitch,
      yaw,
      acc: { x: accZ, y: accX, z: accY },     // 轴映射 {2,0,1}
      rate: { x: rateZ, y: rateX, z: rateY }, // 轴映射 {2,0,1}
    },
  }
}

export const STREAM_EVENT_ID = EVENT_STREAM_DATA
