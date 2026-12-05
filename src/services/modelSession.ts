/**
 * modelSession.ts — 模型分片读写会话（协议 §5.16）
 *
 * 单槽模型 TLV (~2.4KB) 按 MODEL_CHUNK_HINT(512B) 分片传输，完整 ModelConfig
 * 对象仅存在于设备端 config 组件 —— 前端只负责把 TLV 切成小片发送 / 组装回读，
 * 不再经单条 2.4KB 命令（旧 GET_MODEL/SET_MODEL 保留为兼容 fallback）。
 *
 * 会话式分块：GET BEGIN → CHUNK × N → END；SET BEGIN → CHUNK × N → COMMIT，
 * 与快照备份 exportSnapshot/importSnapshot 同一节奏（逐条等待响应，天然限速）。
 */
import {
  bleService,
  electronSerialService,
  serialService,
  webSerialService,
} from '@/services/SerialService'
import { MODEL_CHUNK_HINT } from '@/utils/protocol'
import { RequestResponseHandler } from '@/utils/requestResponse'

/** SET 的 FLAG_PARTIAL：差分合并，未提供的字段/通道保留设备 RAM 现有值 */
export const MODEL_FLAG_PARTIAL = 0x01

const rr = new RequestResponseHandler()

// 后端可切换（USB / Electron 串口 / BLE），对每个后端都注册，否则切换后收不到响应
let registered = false
function ensureRegistered (): void {
  if (registered) {
    return
  }
  registered = true
  const onObject = (obj: Record<string, unknown>): void => {
    const cmd = obj.cmd
    if (typeof cmd !== 'string') {
      return
    }
    if (!cmd.startsWith('model_get') && !cmd.startsWith('model_set')) {
      return
    }
    // 失败响应（ok:false）也要 resolve，由 send() 转成异常抛出
    rr.tryResolve(cmd, obj)
  }
  for (const svc of [serialService, webSerialService, electronSerialService, bleService]) {
    svc.onObject(onObject)
  }
}

/** 发一条命令并等待其响应；设备返回非 OK 时抛出 */
async function send (
  cmd: string,
  params?: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  ensureRegistered()
  const promise = rr.wait(cmd, timeoutMs)
  await serialService.sendCommand(cmd, params)
  const res = (await promise) as Record<string, unknown> | undefined
  if (!res) {
    throw new Error(`设备响应超时: ${cmd}`)
  }
  if (res.ok === false) {
    const err = res.error ?? res.message ?? `设备拒绝: ${cmd}`
    throw new Error(String(err))
  }
  return res
}

/** 从设备分片读取单槽模型 TLV 并组装成完整字节流 */
export async function readModel (slot: number): Promise<Uint8Array> {
  const begin = await send('model_get_begin', { slot }, 15_000)
  const total = Number(begin.total_len ?? 0)
  const hint = Math.min(
    Number(begin.chunk_hint ?? MODEL_CHUNK_HINT) || MODEL_CHUNK_HINT,
    MODEL_CHUNK_HINT,
  )
  if (total <= 0) {
    throw new Error('设备返回的模型为空')
  }

  const out = new Uint8Array(total)
  let off = 0
  try {
    while (off < total) {
      const want = Math.min(hint, total - off)
      const res = await send('model_get_chunk', { offset: off, want }, 10_000)
      const bytes = res.bytes
      if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
        throw new Error(`模型读取中断: offset=${off} 未收到数据`)
      }
      const gotOffset = Number(res.offset ?? off)
      if (gotOffset !== off) {
        throw new Error(`模型分片错位: 期望 ${off}, 收到 ${gotOffset}`)
      }
      out.set(bytes, off)
      off += bytes.length
    }
  } finally {
    // 无论成败都结束会话，释放设备侧缓冲
    try {
      await send('model_get_end', undefined, 5000)
    } catch { /* 已结束或超时：忽略 */ }
  }

  return out
}

/** 把单槽模型 TLV 分片写入设备并提交（flags=0 全量 / 0x01 差分） */
export async function writeModel (
  slot: number,
  tlv: Uint8Array,
  flags = 0,
): Promise<void> {
  if (tlv.length === 0) {
    throw new Error('模型数据为空')
  }
  if (tlv.length > 0xffff) {
    throw new Error(`模型数据过大: ${tlv.length} > 65535`)
  }

  await send('model_set_begin', { slot, flags, total: tlv.length }, 10_000)
  for (let off = 0; off < tlv.length; off += MODEL_CHUNK_HINT) {
    const slice = tlv.subarray(off, Math.min(off + MODEL_CHUNK_HINT, tlv.length))
    await send('model_set_chunk', { offset: off, data: slice }, 10_000)
  }
  await send('model_set_commit', undefined, 10_000)
}
