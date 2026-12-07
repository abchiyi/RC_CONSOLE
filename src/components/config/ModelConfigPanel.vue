<template>
  <div class="model-panel">
    <!-- 模型级设置: 名称 / AUX1 三轴归零 / ELRS Model Match, 合并为一张卡片 (槽位未就绪时由下方骨架屏覆盖) -->
    <v-sheet v-if="configStore.config && editChannels.length > 0" rounded="lg" class="pa-3 mb-3 model-curve-sheet">
      <div class="param-group">
        <span class="text-caption font-weight-bold">
          <v-icon size="16" class="me-1">mdi-tag-text-outline</v-icon>
          模型名称</span>
        <div class="d-flex align-center ga-2">
          <v-btn variant="tonal" color="primary" prepend-icon="mdi-check-circle" height="40"
            :disabled="isActiveModel || license.restricted" :loading="activating" @click="activateThisModel">
            设为默认</v-btn>
          <v-text-field v-model="modelName" density="compact" hide-details variant="outlined"
            style="max-width: 240px" maxlength="31" placeholder="Model 名称" />
        </div>
      </div>
      <div class="text-caption text-medium-emphasis mt-1">
        自定义当前模型的显示名称 (≤31 字符)，在模型选项卡与状态中显示。
      </div>

      <v-divider class="my-3" />

      <div class="param-group">
        <span class="text-caption font-weight-bold">
          <v-icon size="16" class="me-1">mdi-axis-arrow</v-icon>
          AUX1 解锁时陀螺仪以当前姿态归零</span>
        <v-switch v-model="lockZeroImu" />
      </div>
      <div class="text-caption text-medium-emphasis mt-1">
        AUX1 解锁时（&gt;1500μs），陀螺仪以当前姿态归零。
      </div>

      <v-divider class="my-3" />

      <div class="param-group">
        <span class="text-caption font-weight-bold">
          <v-icon size="16" class="me-1">mdi-identifier</v-icon>
          ELRS 模型 ID (Model Match)</span>
        <v-text-field v-model.number="modelId" type="number" density="compact"
          hide-details variant="outlined" style="max-width: 120px" min="0" max="63" step="1" />
      </div>
      <div class="text-caption text-medium-emphasis mt-1">
        切到此槽位时下发给 ELRS 高频头 (0~63)，配合接收机 Model Match 编号使用；默认 0。
      </div>

      <v-divider class="my-3" />

      <div class="param-group">
        <span class="text-caption font-weight-bold">
          <v-icon size="16" class="me-1">mdi-swap-horizontal</v-icon>
          单槽配置导出导入</span>
        <span class="d-flex ga-2">
          <v-btn size="small" rounded="lg" variant="tonal" color="primary"
            prepend-icon="mdi-import" @click="importModelChannels">导入</v-btn>
          <v-btn size="small" rounded="lg" variant="tonal" color="primary"
            prepend-icon="mdi-export" @click="exportModelChannels">导出</v-btn>
        </span>
      </div>
    </v-sheet>

    <!-- 通道卡片列表 -->
    <template v-if="configStore.config && editChannels.length > 0">
      <template v-for="{ ch, idx } in visibleChannels" :key="idx">
        <v-sheet rounded="lg" class="my-2 chan-card"
          :class="{ 'card-selected': expandedIdx === idx, 'chan-locked': license.restricted && idx >= 6 }"
          style="position:relative; overflow:visible; background: rgb(var(--v-theme-surface));">
          <!-- 头部行 -->
          <div class="chan-header-row" style="cursor:pointer" @click="toggleExpand(idx)">
            <div class="chan-header-wide">
              <div class="chan-head-left">
                <div class="chan-id-row">
                  <span class="text-caption font-weight-bold chan-id">{{ channelPrimaryName(idx) }}</span>
                  <span class="text-caption chan-id-sub">{{ channelNumberLabel(idx) }}</span>
                  <span class="text-caption chan-live-value">{{ chanValueUs(idx) }} μs</span>
                </div>
                <div class="chan-source-row">
                  <v-select v-model="ch.source" :items="sourceOptions" density="compact" hide-details
                    variant="solo" class="chan-source-select"
                    @update:model-value="(val: string) => onSourceChange(idx, val)" @click.stop />
                </div>
              </div>
              <template v-if="ch.source !== 'NONE'">
                <div class="chan-head-right" @click.stop>
                  <template v-if="isButtonSource(ch.source)">
                    <div class="range-wrap">
                      <div class="slider-box" :ref="(el) => setSliderBoxRef(idx, el)">
                        <div v-for="l in chanLivePxList(idx)" :key="'chan-live'" class="chan-live-bg"
                          :style="{ left: l.left + 'px', width: l.width + 'px' }" />
                        <v-range-slider :model-value="[ch.output_min ?? 1000, ch.output_max ?? 2000]"
                          @update:model-value="onBtnOutputRangeChange(idx, $event)" :min="1000" :max="2000"
                          :step="50" density="compact" hide-details thumb-label />
                      </div>
                      <div class="range-ticks">
                        <span v-for="t in tickValues" :key="t" class="range-tick"
                          :class="{ 'tick-hl': tickHighlight.has(t) }"
                          :style="{ left: tickLeftPx(idx, t, 1000, 2000) }">{{ t }}</span>
                      </div>
                    </div>
                  </template>
                  <template v-else>
                    <div class="range-wrap">
                      <div class="slider-box" :ref="(el) => setSliderBoxRef(idx, el)">
                        <div v-for="l in chanLivePxList(idx)" :key="'chan-live'" class="chan-live-bg"
                          :style="{ left: l.left + 'px', width: l.width + 'px' }" />
                        <v-range-slider :model-value="[ch.output_min ?? 1000, ch.output_max ?? 2000]"
                          @update:model-value="(v: number[]) => { ch.output_min = v[0]!; ch.output_max = v[1]! }"
                          :min="1000" :max="2000" :step="50" density="compact" hide-details thumb-label />
                        <div class="center-mark" :style="{ left: centerMarkLeftPx(idx) + 'px' }"
                          @pointerdown="startCenterDrag(idx, $event)"
                          @pointermove="onCenterDragMove($event)"
                          @pointerup="endCenterDrag" @pointercancel="endCenterDrag">
                          <SliderLabel v-if="centerDragShow && centerDragIdx === idx"
                            :value="ch.output_center ?? 1500" class="center-mark-label" />
                        </div>
                      </div>
                      <div class="range-ticks">
                        <span v-for="t in tickValues" :key="t" class="range-tick"
                          :class="{ 'tick-hl': tickHighlight.has(t), 'tick-overlap': isTickOverlap(idx, t) }"
                          :data-t="t"
                          :style="{ left: tickLeftPx(idx, t, 1000, 2000) }">{{ t }}</span>
                        <span class="range-tick tick-center"
                          :style="{ left: tickLeftPx(idx, centerValue(ch), 1000, 2000) }">{{ centerValue(ch) }}</span>
                      </div>
                    </div>
                  </template>
                </div>
              </template>
            </div>
          </div>
          <!-- 展开详情 (动画) -->
          <v-expand-transition>
            <div v-if="expandedIdx === idx">
              <v-divider />
              <div class="pa-3 chan-expand-body">

                <!-- 按钮通道: 触发配置 -->
                <v-sheet v-if="isButtonSource(ch.source)" rounded="lg" class="pa-3 mb-3">
                  <div class="text-caption text-medium-emphasis mb-2">
                    多挡触发：挡位 1 为默认值；只有 1 挡时选择触发方式，触发后在输出最小↔最大值间切换（默认输出为通道最小值）；2 挡及以上每条指定触发方式与输出值，同一种触发方式绑定多个挡位时循环切换，最多 {{ GEAR_COUNT }} 挡。
                  </div>
                  <template v-for="(entry, i) in btnEntries(ch)" :key="i">
                    <v-divider v-if="i > 0" class="my-2" />
                    <div class="param-group">
                      <span class="text-caption font-weight-bold">挡位 {{ i + 1 }}</span>
                      <span class="param-controls">
                        <v-select v-model="entry.trigger" :items="triggerOptionsNoNone(ch.source)"
                          class="param-select" density="compact" hide-details variant="outlined" />
                        <template v-if="btnEntryCount(ch) >= 2">
                          <v-icon class="mx-1" size="16">mdi-arrow-right</v-icon>
                          <v-number-input v-model="entry.value" :reverse="false"
                            :min="ch.output_min ?? 1000" :max="ch.output_max ?? 2000" :step="50" class="param-val"
                            controlVariant="stacked" density="compact" hide-details :hideInput="false"
                            :inset="false" variant="outlined" style="width:130px" />
                        </template>
                        <span v-else class="text-caption text-medium-emphasis ml-2">
                          触发时在输出最小↔最大间切换
                        </span>
                        <v-btn v-if="btnEntryCount(ch) > 1" icon="mdi-close" size="x-small" variant="text"
                          color="error" @click="removeBtnEntry(ch, i)" />
                      </span>
                    </div>
                  </template>
                  <div v-if="btnEntryCount(ch) < GEAR_COUNT" class="mt-2">
                    <v-btn size="small" rounded="lg" color="primary" variant="tonal" prepend-icon="mdi-plus"
                      @click="addBtnEntry(ch)">添加按钮</v-btn>
                  </div>
                </v-sheet>
                <!-- 连续量通道: 死区/反向/输出中心 -->
                <v-sheet v-if="isContinuousSource(ch.source)" rounded="lg" class="pa-3 mb-3">
                  <div class="param-group">
                    <span class="text-caption font-weight-bold">死区抖动</span>
                    <span class="param-input-wrap">
                      <v-number-input v-model="ch.deadzone" :min="0" :max="255" :step="1" controlVariant="stacked"
                        density="compact" hide-details :hideInput="false" :inset="false" variant="outlined"
                        style="min-width:100px" />
                    </span>
                  </div>
                  <v-divider class="my-2" />
                  <div class="param-group">
                    <span class="text-caption font-weight-bold">反向</span>
                    <v-switch v-model="ch.reverse" />
                  </div>
                  <template v-if="isImuSource(ch.source)">
                    <v-divider class="my-2" />
                    <div class="detail-slider-wide">
                      <div class="d-flex align-center mb-1">
                        <span class="text-caption font-weight-bold mr-2" style="min-width:90px">输入角度限制</span>
                        <span class="text-caption text-medium-emphasis">{{ ch.input_min ?? 0 }}° ~ {{ ch.input_max ?? 0 }}°</span>
                      </div>
                      <div class="range-wrap">
                        <v-range-slider :model-value="[ch.input_min ?? 0, ch.input_max ?? 0]"
                          @update:model-value="(v: number[]) => { ch.input_min = v[0]!; ch.input_max = v[1]! }"
                          :min="inputRangeBounds(ch.source).min" :max="inputRangeBounds(ch.source).max" :step="1"
                          density="compact" hide-details thumb-label />
                        <div class="range-ticks">
                          <span v-for="t in inputTicks(inputRangeBounds(ch.source).min, inputRangeBounds(ch.source).max)"
                            :key="t" class="range-tick"
                            :style="{ left: ((t - inputRangeBounds(ch.source).min) / (inputRangeBounds(ch.source).max - inputRangeBounds(ch.source).min) * 100) + '%' }">{{ t }}</span>
                        </div>
                      </div>
                    </div>
                  </template>
                  <!-- MIX 混合配置 -->
                  <template v-if="ch.source === 'MIX'">
                    <v-divider class="my-2" />
                    <div class="mt-2">
                      <div v-for="(mi, miIdx) in ch.mix_items" :key="miIdx"
                        class="mix-item-card mb-2 pa-2" style="border-radius:8px">
                        <div class="d-flex align-center ga-2 mb-2 mix-row1">
                          <v-select v-model="mi.src" :items="mixSourceOptions" density="compact"
                            hide-details variant="outlined" style="max-width:140px" />
                          <v-slider v-model="mi.w" :min="-100" :max="100" :step="1"
                            density="compact" hide-details thumb-label style="flex-grow:1" />
                          <span class="text-caption" style="min-width:60px">权重: {{ mi.w }}</span>
                          <v-btn icon="mdi-close" size="x-small" variant="text" color="error"
                            @click="ch.mix_items!.splice(miIdx, 1)" />
                        </div>
                        <div class="d-flex align-center ga-3">
                          <v-switch v-model="mi.reverse" color="warning" label="反向" />
                        </div>
                      </div>
                      <v-btn v-if="(ch.mix_items?.length ?? 0) < 4" size="x-small"
                        rounded="lg" color="primary" variant="tonal" prepend-icon="mdi-plus"
                        @click="ch.mix_items!.push({ src: 'IMU_ROLL', w: 50, reverse: false })">
                        添加混合项
                      </v-btn>
                    </div>
                  </template>
                  <v-divider class="my-2" />
                </v-sheet>

                <!-- 通道级输出响应曲线 (连续量通道; 拖拽/预设直接改写 ch.curve_*, 防抖自动写设备) -->
                <ChannelCurveCard v-if="isContinuousSource(ch.source)" :ch="ch" :channel-index="idx" />

                <!-- 未设置输入源: 默认输出值 -->
                <v-sheet v-if="ch.source === 'NONE'" rounded="lg" class="pa-3 mb-3">
                  <div class="param-group">
                    <span class="text-caption font-weight-bold">默认输出值 (μs)</span>
                    <span class="param-input-wrap">
                      <v-number-input :model-value="ch.default_value || 1500"
                        @update:model-value="(v: number) => { ch.default_value = v }"
                        :min="1000" :max="2000" :step="50" controlVariant="stacked" density="compact"
                        hide-details :hideInput="false" :inset="false" variant="outlined" style="min-width:100px" />
                    </span>
                  </div>
                  <div class="text-caption text-medium-emphasis mt-1">
                    未设置输入源时按此值输出。
                  </div>
                </v-sheet>

                <!-- 辅助输入 (旋钮) -->
                <v-sheet v-if="isAnalogLikeSource(ch.source) || isKnobEc11Source(ch.source)" rounded="lg"
                  class="pa-3 mb-3" :class="{ 'aux-active': ch.aux_source === 'KNOB_EC11' }">
                  <div class="param-group">
                    <span class="text-caption font-weight-bold">
                      <v-icon size="16" class="me-1">mdi-knob</v-icon>辅助输入 (旋钮)</span>
                    <v-select v-if="isAnalogLikeSource(ch.source)" v-model="ch.aux_source"
                      :items="auxSourceOptions" density="compact" hide-details variant="outlined"
                      style="max-width:150px" @update:model-value="(val: string) => onAuxChange(idx, val)" />
                    <span v-else class="text-caption text-medium-emphasis">旋钮为本通道主输入源</span>
                  </div>
                  <template v-if="isKnobEc11Source(ch.source) || ch.aux_source === 'KNOB_EC11'">
                    <v-divider class="my-2" />
                    <div class="param-group">
                      <span class="text-caption font-weight-bold">旋钮步长 (µs/格)</span>
                      <span class="param-input-wrap">
                        <v-number-input v-model="ch.ec11_step" :min="1" :max="500" :step="50"
                          controlVariant="stacked" density="compact" hide-details :hideInput="false"
                          :inset="false" variant="outlined" style="min-width:100px" />
                      </span>
                    </div>
                  </template>
                  <div v-if="isAnalogLikeSource(ch.source)" class="text-caption text-medium-emphasis mt-1">
                    旋钮按钮按下：锁定当前输出值并交由旋钮增减微调。扳机/摇杆回中后有输入动作自动退出；IMU
                    需再次点击旋钮按钮退出（该按钮退出方式对摇杆/IMU 同样有效）。设为辅助后，旋钮
                    按钮与旋钮均不可再作为其他通道的输入源。
                  </div>
                </v-sheet>

                <!-- 条件覆盖 -->
                <v-sheet v-if="isConditionSource(ch.source)" rounded="lg" class="pa-3 mb-3"
                  :class="{ 'cond-active': ch.condition.enabled }">
                  <div class="param-group">
                    <span class="text-caption font-weight-bold"
                      style="color:rgb(var(--v-theme-warning))">&#9888; 条件覆盖</span>
                    <v-switch v-model="ch.condition.enabled" />
                  </div>
                  <v-expand-transition>
                    <div v-if="ch.condition.enabled">
                      <v-divider class="my-2" />
                      <div class="cond-row mb-2">
                        <div class="cond-row-item">
                          <span class="text-caption font-weight-bold">监视通道</span>
                          <v-select v-model="ch.condition.source_channel" :items="sourceChannelOptions"
                            density="compact" hide-details variant="outlined" />
                        </div>
                        <div class="cond-action-block">
                          <div class="cond-action-half">
                            <span class="text-caption font-weight-bold">动作</span>
                            <v-select v-model="ch.condition.switch_source" :items="conditionActionOptions"
                              density="compact" hide-details variant="outlined" />
                          </div>
                          <div class="cond-action-half">
                            <template v-if="!ch.condition.switch_source">
                              <span class="text-caption font-weight-bold">输出值 (μs)</span>
                              <v-number-input v-model="ch.condition.value" :min="1000" :max="2000" :step="50"
                                controlVariant="stacked" density="compact" hide-details :hideInput="false"
                                :inset="false" variant="outlined" />
                            </template>
                            <template v-else>
                              <span class="text-caption font-weight-bold">替代输入源</span>
                              <v-select v-model="ch.condition.alt_source" :items="altSourceOptions" density="compact"
                                hide-details variant="outlined" />
                            </template>
                          </div>
                        </div>
                      </div>
                      <div class="cond-range-wrap">
                        <span class="text-caption font-weight-bold">阈值范围 (μs)</span>
                        <v-range-slider
                          :model-value="[ch.condition.low ?? 1000, ch.condition.high ?? 2000]"
                          @update:model-value="(v: number[]) => { ch.condition.low = v[0]!; ch.condition.high = v[1]! }"
                          :min="1000" :max="2000" :step="1" density="compact" hide-details thumb-label />
                        <div class="range-ticks">
                          <span v-for="t in tickValues" :key="t" class="range-tick"
                            :class="{ 'tick-hl': tickHighlight.has(t) }"
                            :style="{ left: tickLeftPx(null, t, 1000, 2000) }">{{ t }}</span>
                        </div>
                      </div>
                    </div>
                  </v-expand-transition>
                </v-sheet>

                <!-- 安全锁 -->
                <v-sheet v-if="idx !== LOCK_CHANNEL_INDEX && ch.source !== 'NONE'" rounded="lg" class="pa-3 mb-3"
                  :class="{ 'cond-active': ch.lock_enabled }">
                  <div class="param-group">
                    <span class="text-caption font-weight-bold">&#128274;
                      安全锁 ({{ channelDisplayName(LOCK_CHANNEL_INDEX) }} &gt;
                      1500μs 时解锁)</span>
                    <v-switch v-model="ch.lock_enabled" />
                  </div>
                  <v-expand-transition>
                    <div v-if="ch.lock_enabled">
                      <v-divider class="my-2" />
                      <div class="param-group">
                        <span class="text-caption font-weight-bold">锁定输出值 (μs)</span>
                        <span class="param-input-wrap">
                          <v-number-input v-model="ch.lock_value" :min="1000" :max="2000" :step="50"
                            controlVariant="stacked" density="compact" hide-details :hideInput="false"
                            :inset="false" variant="outlined" style="min-width:100px" />
                        </span>
                      </div>
                    </div>
                  </v-expand-transition>
                </v-sheet>

                <!-- 锁定后重置输入值 -->
                <v-sheet v-if="idx !== LOCK_CHANNEL_INDEX && (isButtonSource(ch.source) || isKnobEc11Source(ch.source))"
                  rounded="lg" class="pa-3 mb-3">
                  <div class="param-group">
                    <span class="text-caption font-weight-bold">&#8617; 锁定后重置输入值</span>
                    <v-switch v-model="ch.lock_reset_input" density="compact" hide-details />
                  </div>
                  <div class="text-caption text-medium-emphasis mt-1">
                    AUX1 锁定时，将按钮挡位、旋钮设置到默认值。
                  </div>
                </v-sheet>

                <!-- 通道触发规则 -->
                <v-sheet v-if="ch.source !== 'NONE'" rounded="lg" class="pa-3 mb-3">
                  <div class="param-group">
                    <span class="text-caption font-weight-bold">&#9889; 触发规则</span>
                    <v-btn size="x-small" rounded="lg" color="primary" variant="tonal" prepend-icon="mdi-plus"
                      :disabled="(ch.triggers?.length ?? 0) >= TRIGGER_COUNT" @click="addTrigger(ch)">
                      添加规则
                    </v-btn>
                  </div>
                  <div class="text-caption text-medium-emphasis mt-1 mb-2">
                    本通道输出值进入设定区间时触发一次动作（离开区间后可再次触发），最多
                    {{ TRIGGER_COUNT }} 条。
                  </div>
                  <template v-for="(tg, ti) in (ch.triggers ?? [])" :key="ti">
                    <v-divider v-if="ti > 0" class="my-2" />
                    <div class="mix-item-card pa-2" style="border-radius:8px">
                      <div class="d-flex align-center ga-2 mb-2">
                        <span class="text-caption font-weight-bold">规则 {{ ti + 1 }}</span>
                        <v-spacer />
                        <v-btn icon="mdi-close" size="x-small" variant="text" color="error"
                          @click="removeTrigger(ch, ti)" />
                      </div>
                      <div class="d-flex align-center ga-2 mb-2 flex-wrap">
                        <span class="text-caption" style="min-width:52px">功能</span>
                        <v-select v-model="tg.action" :items="triggerActionOptions" density="compact"
                          hide-details variant="outlined" style="max-width:140px" />
                        <template v-if="tg.action === 'BEEP'">
                          <span class="text-caption" style="min-width:52px">蜂鸣音</span>
                          <v-select v-model="tg.param" :items="beepSoundOptions" density="compact"
                            hide-details variant="outlined" style="max-width:170px" />
                        </template>
                      </div>
                      <div class="cond-range-wrap">
                        <span class="text-caption font-weight-bold">触发范围 (μs): {{ tg.low }} ~
                          {{ tg.high }}</span>
                        <v-range-slider :model-value="[tg.low, tg.high]"
                          @update:model-value="(v: number[]) => setTriggerRange(tg, v[0]!, v[1]!)"
                          :min="1000" :max="2000" :step="50" density="compact" hide-details thumb-label />
                        <div class="range-ticks">
                          <span v-for="t in tickValues" :key="t" class="range-tick"
                            :class="{ 'tick-hl': tickHighlight.has(t) }"
                            :style="{ left: tickLeftPx(null, t, 1000, 2000) }">{{ t }}</span>
                        </div>
                      </div>
                    </div>
                  </template>
                </v-sheet>
              </div>
            </div>
          </v-expand-transition>
        </v-sheet>
      </template>
    </template>

    <!-- 该槽位数据尚未就绪: 骨架屏以卡片为基本单位, 数据到达自动切换 -->
    <template v-else-if="configStore.config">
      <!-- 模型级设置卡: 3 行参数 (名称/AUX1/ELRS ID), 与真实卡同高 -->
      <v-sheet rounded="lg" class="pa-3 mb-3 sk-card">
        <div v-for="n in 3" :key="'ms' + n" :class="['sk-row', n < 3 ? 'mb-4' : '']">
          <div class="sk-line" :style="{ width: n === 1 ? '88px' : n === 2 ? '190px' : '160px' }" />
          <div class="sk-block" :style="{ width: n === 2 ? '44px' : '120px' }" />
        </div>
      </v-sheet>

      <!-- 通道卡 × 16: 头部行 (左线 + 右块) + 全宽滑轨 + 刻度占位行 -->
      <v-sheet v-for="n in 16" :key="'cs' + n" rounded="lg" class="pa-3 my-2 sk-card">
        <div class="sk-row mb-3">
          <div class="sk-line" style="width: 120px" />
          <div class="sk-block" style="width: 220px; height: 32px" />
        </div>
        <div class="sk-track">
          <div class="sk-thumb" />
          <div class="sk-thumb" style="left: auto; right: 0" />
        </div>
      </v-sheet>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick, inject } from 'vue'
import SliderLabel from '@/components/SliderLabel.vue'
import ChannelCurveCard from '@/components/config/ChannelCurveCard.vue'
import { useConfigStore, type ModelChannel, type ButtonEntry, type ChannelTrigger } from '@/stores/config'
import { useChannelStore } from '@/stores/channels'
import { useLicenseStore } from '@/stores/license'
import { rawToUs, usToRaw } from '@/utils/crsf'
import { GEAR_COUNT } from '@/utils/commands'
import { CHANNEL_LINK_ONLY } from '@/utils/debugFlags'
import {
  channelDisplayName, channelNumberLabel, channelPrimaryName, LOCK_CHANNEL_INDEX,
} from '@/utils/channelName'
import { openTextFile, saveTextFile } from '@/utils/fileDialog'

const props = defineProps<{ slotIndex: number }>()

/** 页面层统一提示 (provide/inject, 避免 v-window 多页重复渲染 snackbar) */
const notify = inject<(text: string, color?: string, timeoutMs?: number) => void>('configNotify')!

const configStore = useConfigStore()
const chStore = useChannelStore()
const license = useLicenseStore()

// 本槽位的可编辑通道副本 (存储 μs 值供 UI 编辑); 每个 panel 实例独立一份
const editChannels = reactive<ModelChannel[]>([])

// 模型级可编辑副本 (与通道同一套逻辑): 绑定 UI, 防抖写设备, 看门狗仅在未编辑时回读覆盖
const modelEdit = reactive({
  name: '',
  model_id: 0,
  lock_zero_imu: false,
})

// 当前展开的通道行 (null = 无展开)
const expandedIdx = ref<number | null>(null)

// ELRS Model Match 模型 ID (0~63)
const modelId = computed<number>({
  get: () => modelEdit.model_id,
  set: (v: number) => {
    modelEdit.model_id = Math.max(0, Math.min(63, Math.round(v)))
    configStore.markConfigDirty()
    scheduleAutoWrite()
  },
})

// AUX1 解锁时三轴归零 (模型级): 双向绑定到本槽位模型的 lock_zero_imu (固件 tag 0x14)
const lockZeroImu = computed<boolean>({
  get: () => modelEdit.lock_zero_imu,
  set: (v: boolean) => {
    modelEdit.lock_zero_imu = v
    configStore.markConfigDirty()
    scheduleAutoWrite()
  },
})

// 设为默认 (激活本槽位): SET_ACTIVE 固件侧即落 NVS, 不计入 cfgDirty
const activating = ref(false)
const isActiveModel = computed(() => configStore.config?.active_model === props.slotIndex)
async function activateThisModel(): Promise<void> {
  if (license.restricted) {
    notify('设为默认需先激活', 'warning')
    return
  }
  activating.value = true
  const ok = await configStore.setActiveModel(props.slotIndex)
  activating.value = false
  notify(ok ? '模型已激活' : '激活失败', ok ? 'success' : 'error')
}

// 模型名称
const modelName = computed<string>({
  get: () => modelEdit.name,
  set: (v: string) => {
    modelEdit.name = v.slice(0, 31) // 固件 name[32], 留 1 字节给 NUL 终止
    configStore.markConfigDirty()
    scheduleAutoWrite()   // 名称同样实时写设备内存 (看门狗 3s 会回读覆盖未写入的改动)
  },
})

// 通道列表: 保留原始索引, 展开/实时值/源切换等逻辑不受影响
const visibleChannels = computed<{ ch: ModelChannel; idx: number }[]>(() =>
  editChannels.map((ch, idx) => ({ ch, idx })),
)

function toggleExpand(idx: number): void {
  expandedIdx.value = expandedIdx.value === idx ? null : idx
}

// 输入源枚举 → 中文标签
const SOURCE_LABELS: Record<string, string> = {
  NONE: '无',
  BUTTON_LOCK: 'LOCK 按钮',
  BUTTON_MH: 'MH 按钮',
  BUTTON_EC11_BTN: '旋钮按钮',
  BUTTON_SHOT: 'SHOT 按钮',
  ANALOG_TRIGGER: '扳机',
  ANALOG_JOYSTICK_X: '摇杆 X',
  ANALOG_JOYSTICK_Y: '摇杆 Y',
  IMU_ROLL: 'IMU Roll',
  IMU_PITCH: 'IMU Pitch',
  IMU_YAW: 'IMU Yaw',
  KNOB_EC11: '旋钮',
  MIX: '混合输入',
}

// 按钮触发方式 → 中文标签
const TRIGGER_LABELS: Record<string, string> = {
  SINGLE_CLICK: '单击',
  DOUBLE_CLICK: '双击',
  LONG_PRESS: '长按',
  LONG_PRESS_UP: '长按释放',
  PRESS: '按下',
  RELEASE: '释放',
}

// 按钮类输入源
const BUTTON_SOURCES = new Set(['BUTTON_LOCK', 'BUTTON_MH', 'BUTTON_EC11_BTN', 'BUTTON_SHOT'])
// 连续量输入源
const CONTINUOUS_SOURCES = new Set([
  'ANALOG_TRIGGER', 'ANALOG_JOYSTICK_X', 'ANALOG_JOYSTICK_Y',
  'IMU_ROLL', 'IMU_PITCH', 'IMU_YAW', 'KNOB_EC11', 'MIX',
])

function isButtonSource(s: string): boolean { return BUTTON_SOURCES.has(s) }
function isContinuousSource(s: string): boolean { return CONTINUOUS_SOURCES.has(s) }

// IMU 类输入源 (中心值固定为 0，无需配置)
const IMU_SOURCES = new Set(['IMU_ROLL', 'IMU_PITCH', 'IMU_YAW'])
function isImuSource(s: string): boolean { return IMU_SOURCES.has(s) }

// EC11 旋钮输入源 (仅能绑定一个通道)
function isKnobEc11Source(s: string): boolean { return s === 'KNOB_EC11' }

// 支持条件覆盖的输入源: 模拟输入(摇杆 & IMU & 扳机)
const CONDITION_SOURCES = new Set([
  'ANALOG_TRIGGER', 'ANALOG_JOYSTICK_X', 'ANALOG_JOYSTICK_Y',
  'IMU_ROLL', 'IMU_PITCH', 'IMU_YAW',
])
function isConditionSource(s: string): boolean { return CONDITION_SOURCES.has(s) }

// 来源变更时：EC11 互斥，自动从旧通道移除
function onSourceChange(idx: number, newSource: string): void {
  if (newSource === 'KNOB_EC11' || newSource === 'BUTTON_EC11_BTN') {
    for (let i = 0; i < editChannels.length; i++) {
      if (i === idx) continue
      if (newSource === 'KNOB_EC11' && editChannels[i]!.source === 'KNOB_EC11') {
        editChannels[i]!.source = 'NONE'
        notify(`旋钮已从 ${channelDisplayName(i)} 移动到 ${channelDisplayName(idx)}`, 'success')
      }
      if (editChannels[i]!.aux_source === 'KNOB_EC11') {
        editChannels[i]!.aux_source = 'NONE'
        notify(`旋钮已作为 ${channelDisplayName(idx)} 的输入源，${channelDisplayName(i)} 的辅助输入已取消`, 'success')
      }
    }
  }
  if (isButtonSource(newSource)) {
    const ch = editChannels[idx]!
    if (btnEntryCount(ch) === 0) addBtnEntry(ch)
  }
}

// ── 辅助输入 (旋钮) ──
const auxSourceOptions = [
  { title: '无', value: 'NONE' },
  { title: '旋钮', value: 'KNOB_EC11' },
]

// 可作为辅助输入宿主的模拟类输入源 (扳机 / 摇杆 / IMU)
const ANALOG_LIKE_SOURCES = new Set([
  'ANALOG_TRIGGER', 'ANALOG_JOYSTICK_X', 'ANALOG_JOYSTICK_Y',
  'IMU_ROLL', 'IMU_PITCH', 'IMU_YAW',
])
function isAnalogLikeSource(s: string): boolean { return ANALOG_LIKE_SOURCES.has(s) }

/** 辅助输入变更: EC11 只能被一个通道持有, 且作为辅助时不可被其他通道设为输入源 */
function onAuxChange(idx: number, newAux: string): void {
  if (newAux !== 'KNOB_EC11') return
  for (let i = 0; i < editChannels.length; i++) {
    if (i === idx) continue
    if (editChannels[i]!.aux_source === 'KNOB_EC11') {
      editChannels[i]!.aux_source = 'NONE'
      notify(`旋钮辅助已从 ${channelDisplayName(i)} 移动到 ${channelDisplayName(idx)}`, 'success')
    }
    if (editChannels[i]!.source === 'KNOB_EC11' || editChannels[i]!.source === 'BUTTON_EC11_BTN') {
      editChannels[i]!.source = 'NONE'
      notify(`旋钮已作为 ${channelDisplayName(idx)} 的辅助输入，${channelDisplayName(i)} 的输入源已取消`, 'success')
    }
  }
}

// ── 按钮触发: 动态挡位条目 (gears 数组, 最多 GEAR_COUNT 个) ──

function btnEntries(ch: ModelChannel): ButtonEntry[] {
  return (ch.gears ?? []).filter(e => e && e.trigger !== 'NONE')
}

function btnEntryCount(ch: ModelChannel): number {
  return btnEntries(ch).length
}

function addBtnEntry(ch: ModelChannel): void {
  if (!ch.gears) ch.gears = []
  const n = btnEntryCount(ch)
  if (n >= GEAR_COUNT) return
  const slot = ch.gears.findIndex(g => !g || g.trigger === 'NONE')
  ch.gears[slot < 0 ? ch.gears.length : slot] = {
    trigger: 'SINGLE_CLICK',
    value: ch.output_center ?? 1500,
  }
}

// ── 通道触发规则 ──
const TRIGGER_COUNT = 5

const triggerActionOptions = [
  { title: '无', value: 'NONE' },
  { title: '蜂鸣器', value: 'BEEP' },
]

// 蜂鸣音: 对应固件 buzzer_sound 的可选音
const beepSoundOptions = [
  { title: '提示音', value: 0 },
  { title: '警告音 (双连音)', value: 1 },
  { title: '错误音', value: 2 },
  { title: '按键音', value: 3 },
  { title: '通道音 0', value: 4 },
  { title: '通道音 1', value: 5 },
  { title: '通道音 2', value: 6 },
]

function addTrigger(ch: ModelChannel): void {
  if (!ch.triggers) ch.triggers = []
  if (ch.triggers.length >= TRIGGER_COUNT) return
  ch.triggers.push({ low: 1000, high: 1250, action: 'BEEP', param: 0, enabled: true })
}

function setTriggerRange(tg: ChannelTrigger, low: number, high: number): void {
  let lo = Math.round(low / 50) * 50
  let hi = Math.round(high / 50) * 50
  lo = Math.min(Math.max(lo, 1000), 2000)
  hi = Math.min(Math.max(hi, 1000), 2000)
  if (hi - lo < 50) {
    if (hi + 50 <= 2000) hi = lo + 50
    else lo = hi - 50
  }
  tg.low = lo
  tg.high = hi
}

function removeTrigger(ch: ModelChannel, idx: number): void {
  ch.triggers?.splice(idx, 1)
}

function removeBtnEntry(ch: ModelChannel, idx: number): void {
  if (!ch.gears) ch.gears = []
  const entries = btnEntries(ch)
  entries.splice(idx, 1)
  for (let i = 0; i < GEAR_COUNT; i++) {
    ch.gears![i] = entries[i] ?? { trigger: 'NONE', value: ch.output_center ?? 1500 }
  }
}

function onBtnOutputRangeChange(idx: number, vals: number[]): void {
  const ch = editChannels[idx]!
  const lo = vals[0] ?? 1000
  const hi = vals[1] ?? 2000
  ch.output_min = lo
  ch.output_max = hi
  for (const g of ch.gears ?? []) {
    const v = g.value ?? 1500
    g.value = v < lo ? lo : v > hi ? hi : v
  }
}

function inputRangeBounds(source: string): { min: number; max: number } {
  if (source.startsWith('IMU_')) return { min: -90, max: 90 }
  if (source.startsWith('ANALOG_')) return { min: 0, max: 4095 }
  if (source === 'KNOB_EC11') return { min: -2000, max: 2000 }
  return { min: -5000, max: 5000 }
}

// 输出范围刻度
const tickValues = [1000, 1250, 1500, 1750, 2000]

function centerValue(ch: ModelChannel): number {
  return Math.min(Math.max(ch.output_center ?? 1500, 1000), 2000)
}

const tickHighlight = new Set([1000, 2000])

function inputTicks(min: number, max: number): number[] {
  const arr: number[] = []
  for (let i = 0; i <= 8; i++) arr.push(Math.round(min + ((max - min) * i) / 8))
  return arr
}

// 下拉显示顺序 (与固件枚举 ID 无关, 仅影响展示)
const SOURCE_DISPLAY_ORDER = [
  'NONE',
  'BUTTON_LOCK', 'BUTTON_MH', 'BUTTON_EC11_BTN', 'BUTTON_SHOT',
  'ANALOG_TRIGGER', 'ANALOG_JOYSTICK_X', 'ANALOG_JOYSTICK_Y',
  'IMU_ROLL', 'IMU_PITCH', 'IMU_YAW',
  'KNOB_EC11', 'MIX',
]

function sourceDisplayIndex(id: string): number {
  const i = SOURCE_DISPLAY_ORDER.indexOf(id)
  return i < 0 ? SOURCE_DISPLAY_ORDER.length : i
}

// MIX 可选的连续量输入源 (排除按钮、EC11 旋钮、MIX 自身)
const mixSourceOptions = computed(() =>
  [...(configStore.deviceInfo?.input_sources ?? [])]
    .filter(s => s.id !== 'NONE' && !BUTTON_SOURCES.has(s.id)
      && s.id !== 'KNOB_EC11' && s.id !== 'MIX')
    .sort((a, b) => sourceDisplayIndex(a.id) - sourceDisplayIndex(b.id))
    .map(s => ({ title: SOURCE_LABELS[s.id] ?? s.id, value: s.id })),
)

// 输入源下拉选项
const sourceOptions = computed(() =>
  [...(configStore.deviceInfo?.input_sources ?? [])]
    .sort((a, b) => sourceDisplayIndex(a.id) - sourceDisplayIndex(b.id))
    .map(s => ({ title: SOURCE_LABELS[s.id] ?? s.id, value: s.id })),
)

// 条件覆盖: 替代输入源选项
const ALT_SOURCE_ALLOWED = new Set([
  'ANALOG_TRIGGER', 'ANALOG_JOYSTICK_X', 'ANALOG_JOYSTICK_Y',
  'IMU_ROLL', 'IMU_PITCH', 'IMU_YAW', 'KNOB_EC11',
])
const altSourceOptions = computed(() =>
  sourceOptions.value.filter(o => ALT_SOURCE_ALLOWED.has(o.value)),
)

/** 当前通道实时输出值 (μs), 无数据时显示 '--' */
function chanValueUs(idx: number): string {
  const c = chStore.activeChannels[idx]
  return c ? String(c.valueUs) : '--'
}

// 条件: 监视通道下拉
const sourceChannelOptions = computed(() =>
  Array.from({ length: 16 }, (_, i) => ({ title: channelDisplayName(i), value: i })),
)

// 条件: 动作下拉
const conditionActionOptions = [
  { title: '固定输出值', value: false },
  { title: '切换输入源', value: true },
]

// 按钮触发方式下拉选项
function triggerOptions(source?: string) {
  const noneOption = { title: '无', value: 'NONE' }
  const list = configStore.deviceInfo?.button_triggers
  let items: { title: string; value: string }[]
  if (list && list.length > 0) {
    items = list.map(t => ({ title: TRIGGER_LABELS[t] ?? t, value: t }))
  } else {
    items = Object.entries(TRIGGER_LABELS).map(([v, t]) => ({ title: t, value: v }))
  }
  if (source === 'BUTTON_SHOT') {
    items = items.filter(item => item.value !== 'SINGLE_CLICK')
  }
  return [noneOption, ...items]
}

function triggerOptionsNoNone(source?: string) {
  return triggerOptions(source).filter(o => o.value !== 'NONE')
}

/** 通道实时值在输出范围滑块上的定位 */
function chanLive(idx: number): { startPct: number; fillPct: number } | null {
  const ch = chStore.activeChannels.find(c => c.index === idx)
  if (!ch || !ch.used) return null
  const cfg = editChannels[idx]
  const lo = cfg?.output_min ?? 1000
  const hi = cfg?.output_max ?? 2000
  const us = ch.valueUs
  const startPct = (lo - 1000) / 10
  const endPct = (hi - 1000) / 10
  const curPct = (us - 1000) / 10
  const clamped = Math.max(startPct, Math.min(endPct, curPct))
  return {
    startPct,
    fillPct: Math.max(0, clamped - startPct),
  }
}

function chanLivePx(idx: number): { left: number; width: number } | null {
  const live = chanLive(idx)
  if (!live) return null
  void geoVersion.value // 依赖几何缓存版本号: 布局重测后触发重算
  const m = boxMetrics.get(idx)
  if (!m) return null
  const c0 = m.thumbCenterRel
  return {
    left: c0 - m.thumbR,
    width: Math.max(0, m.trackWidthRel * (live.fillPct / 100) + m.thumbR * 2),
  }
}

function chanLivePxList(idx: number): { left: number; width: number }[] {
  const px = chanLivePx(idx)
  return px ? [px] : []
}

/** 刻度相对 .range-ticks 容器的横向位置 */
function tickLeftPx(idx: number | null, value: number, min: number, max: number): string {
  void geoVersion.value
  const pct = (value - min) / (max - min)
  const m = idx == null ? undefined : boxMetrics.get(idx)
  if (m && m.trackWidthRel > 0) return `${m.trackLeftRel + m.trackWidthRel * pct}px`
  return `${pct * 100}%`
}

// 滑块容器引用 + 窗口尺寸变化 → 用于测量通道条
const sliderBoxRefs = new Map<number, HTMLElement>()
function setSliderBoxRef(idx: number, el: unknown): void {
  if (el) sliderBoxRefs.set(idx, el as HTMLElement)
  else sliderBoxRefs.delete(idx)
}
// ── 滑块轨道几何缓存 ──
interface BoxMetrics {
  thumbCenterRel: number
  trackLeftRel: number
  trackRightRel: number
  trackWidthRel: number
  thumbR: number
}
const boxMetrics = new Map<number, BoxMetrics>()
const geoVersion = ref(0)

function measureSliderGeometry(): void {
  const next = new Map<number, BoxMetrics>()
  sliderBoxRefs.forEach((box, idx) => {
    const thumbs = box.querySelectorAll<HTMLElement>('.v-slider-thumb')
    const track = box.querySelector<HTMLElement>('.v-slider-track')
    if (thumbs.length < 2 || !track) return
    const boxRect = box.getBoundingClientRect()
    const r0 = thumbs[0]!.getBoundingClientRect()
    const tr = track.getBoundingClientRect()
    if (!r0.width || !tr.width) return
    next.set(idx, {
      thumbCenterRel: r0.left + r0.width / 2 - boxRect.left,
      trackLeftRel: tr.left - boxRect.left,
      trackRightRel: tr.right - boxRect.left,
      trackWidthRel: tr.width,
      thumbR: r0.width / 2,
    })
  })
  boxMetrics.clear()
  next.forEach((v, k) => boxMetrics.set(k, v))
  geoVersion.value++
}

function onWindowResize(): void {
  nextTick(() => {
    measureTickOverlap()
    measureSliderGeometry()
  })
}

// 动态刻度与静态刻度字符重叠检测
const overlapTick = ref(0)
const tickOverlapCache = new Map<number, Set<number>>()
function isTickOverlap(idx: number, t: number): boolean {
  void overlapTick.value
  return tickOverlapCache.get(idx)?.has(t) ?? false
}
function measureTickOverlap(): void {
  const next = new Map<number, Set<number>>()
  sliderBoxRefs.forEach((box, idx) => {
    const ticksEl = box.parentElement?.querySelector<HTMLElement>('.range-ticks')
    const dyn = ticksEl?.querySelector<HTMLElement>('.range-tick.tick-center')
    if (!ticksEl || !dyn) return
    const dr = dyn.getBoundingClientRect()
    if (!dr.width) return
    const set = new Set<number>()
    ticksEl.querySelectorAll<HTMLElement>('.range-tick[data-t]').forEach((el) => {
      const r = el.getBoundingClientRect()
      if (dr.left < r.right && dr.right > r.left) set.add(Number(el.dataset.t))
    })
    next.set(idx, set)
  })
  tickOverlapCache.clear()
  next.forEach((v, k) => tickOverlapCache.set(k, v))
  overlapTick.value++
}

// 中心值竖线: 位置换算与拖拽手势
function centerMarkLeftPx(idx: number): number {
  void geoVersion.value
  const m = boxMetrics.get(idx)
  const ch = editChannels[idx]
  if (!m || !ch) return 0
  const v = Math.min(Math.max(ch.output_center ?? 1500, 1000), 2000)
  return m.trackLeftRel + ((v - 1000) / 1000) * m.trackWidthRel
}
const CENTER_STEP = 50
function centerValueFromClientX(idx: number, clientX: number): number {
  const track = sliderBoxRefs.get(idx)?.querySelector<HTMLElement>('.v-slider-track')
  if (!track) return 1500
  const r = track.getBoundingClientRect()
  const v = Math.round((1000 + ((clientX - r.left) / r.width) * 1000) / CENTER_STEP) * CENTER_STEP
  return Math.min(Math.max(v, 1000), 2000)
}
const centerDragShow = ref(false)
let centerDragIdx: number | null = null
function startCenterDrag(idx: number, e: PointerEvent): void {
  centerDragIdx = idx
  centerDragShow.value = true
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  const ch = editChannels[idx]
  if (ch) ch.output_center = centerValueFromClientX(idx, e.clientX)
}
function onCenterDragMove(e: PointerEvent): void {
  if (centerDragIdx == null) return
  const ch = editChannels[centerDragIdx]
  if (ch) ch.output_center = centerValueFromClientX(centerDragIdx, e.clientX)
}
function endCenterDrag(): void {
  centerDragIdx = null
  centerDragShow.value = false
}

// 防止同步时触发自动写入的标志
let syncing = false

// ---- 本地编辑检测: 与设备/store 数据是否一致 (看门狗自动刷新与「放弃修改」按钮共用) ----
//   快照包含通道副本 + 模型级副本, 任一被用户改动 → isDirty → 看门狗跳过本页 UI 刷新
const lastSyncJson = ref('')
const isDirty = computed(() =>
  editChannels.length > 0 && JSON.stringify({ ch: editChannels, m: modelEdit }) !== lastSyncJson.value)

// 将 store 中本槽位的通道数据(CRSF raw)同步到可编辑副本(μs)
function syncEditFromStore(): void {
  syncing = true
  editChannels.length = 0
  // 注意: 不重置 expandedIdx —— 看门狗周期重同步会走这里, 重置会把用户展开的通道详情折叠;
  // 展开态随索引保留 (按 idx 复用), 切到别的槽位由各 panel 实例自身的 expandedIdx 隔离
  const src = configStore.config?.models?.[props.slotIndex]?.channels
  if (src) {
    for (const ch of src) {
      const flat = ch as Record<string, any>
      const hasFlat = flat.cond_enabled !== undefined
      editChannels.push({
        source: ch.source,
        gears: Array.from({ length: GEAR_COUNT }, (_, g) => ({
          trigger: ch.gears?.[g]?.trigger ?? 'NONE',
          value: rawToUs(ch.gears?.[g]?.value ?? 186),
        })),
        input_min: ch.input_min,
        input_center: ch.input_center,
        input_max: ch.input_max,
        output_min: rawToUs(ch.output_min),
        output_max: rawToUs(ch.output_max),
        output_center: rawToUs(ch.output_center),
        deadzone: ch.deadzone,
        ec11_step: flat.ec11_step ?? 50,
        reverse: !!ch.reverse,
        condition: hasFlat ? {
          enabled: !!flat.cond_enabled,
          source_channel: flat.cond_src ?? 0,
          low: rawToUs(flat.cond_low ?? 1000),
          high: rawToUs(flat.cond_high ?? 2000),
          switch_source: !!flat.cond_switch,
          value: rawToUs(flat.cond_val ?? 991),
          alt_source: flat.cond_alt ?? 'NONE',
        } : {
          enabled: false, source_channel: 0, low: 1000, high: 2000,
          switch_source: false, value: 1500, alt_source: 'NONE',
        },
        lock_enabled: !!flat.lock_enabled,
        lock_value: rawToUs(flat.lock_value ?? 991),
        lock_reset_input: flat.lock_reset_input === undefined ? false : !!flat.lock_reset_input,
        aux_source: flat.aux_source ?? 'NONE',
        curve_enabled: !!flat.curve_enabled,
        curve_x1: flat.curve_x1 ?? 50,
        curve_y1: flat.curve_y1 ?? 50,
        curve_x2: flat.curve_x2 ?? 50,
        curve_y2: flat.curve_y2 ?? 50,
        default_value: flat.default_value ? rawToUs(flat.default_value) : 0,
        mix_items: Array.isArray(flat.mix_items) ? flat.mix_items.map((mi: any) => ({
          src: mi.src ?? 'NONE',
          w: mi.w ?? 0,
          reverse: !!mi.reverse,
        })) : [],
        triggers: Array.isArray(flat.triggers) ? flat.triggers.slice(0, TRIGGER_COUNT).map((t: any) => ({
          low: rawToUs(t.low ?? 186),
          high: rawToUs(t.high ?? 1796),
          action: t.action ?? 'NONE',
          param: t.param ?? 0,
          enabled: t.enabled === undefined ? true : !!t.enabled,
        })) : [],
      })
    }
  }
  nextTick(() => { syncing = false })
  const src2 = configStore.config?.models?.[props.slotIndex]
  modelEdit.name = src2?.name ?? ''
  modelEdit.model_id = src2?.model_id ?? 0
  modelEdit.lock_zero_imu = src2?.lock_zero_imu ?? false
  lastSyncJson.value = JSON.stringify({ ch: editChannels, m: modelEdit })
}

/** 供页面层在设备数据 (重)加载后触发本页重同步 */
function resyncFromStore(): void {
  syncEditFromStore()
  nextTick(() => {
    measureTickOverlap()
    measureSliderGeometry()
  })
}

// ---- 看门狗联动: store 中本槽位模型被周期刷新时, 若本页无未保存编辑则自动跟进显示 ----
// selfWrite: 本页防抖写回引发的 store 更新不需要 (也不应) 重同步 —— 会折叠展开中的通道
let selfWrite = false
watch(() => configStore.config?.models?.[props.slotIndex], (m) => {
  if (m && !syncing && !selfWrite && !isDirty.value) resyncFromStore()
})

defineExpose({ resyncFromStore, saveCurrentModel, isDirty })

// 将 μs 编辑副本转回 CRSF raw 通道对象 (保存 / 按通道导出共用同一序列化)
function channelToRaw (ch: ModelChannel, idx: number): Record<string, any> {
  const { condition, gears, ...rest } = ch
  const condRaw = {
    ...condition,
    low: usToRaw(condition.low),
    high: usToRaw(condition.high),
    value: usToRaw(condition.value),
  }
  return {
    ...rest,
    condition: condRaw,
    output_min: usToRaw(ch.output_min),
    output_max: usToRaw(ch.output_max),
    output_center: usToRaw(ch.output_center),
    gears: Array.from({ length: GEAR_COUNT }, (_, g) => ({
      trigger: gears?.[g]?.trigger ?? 'NONE',
      value: usToRaw(gears?.[g]?.value ?? 1500),
    })),
    cond_enabled: condition.enabled,
    cond_src: condition.source_channel,
    cond_low: condRaw.low,
    cond_high: condRaw.high,
    cond_switch: condition.switch_source,
    cond_val: condRaw.value,
    cond_alt: condition.alt_source,
    lock_enabled: idx === LOCK_CHANNEL_INDEX ? false : ch.lock_enabled,
    lock_value: usToRaw(ch.lock_value),
    lock_reset_input: idx === LOCK_CHANNEL_INDEX ? false : !!ch.lock_reset_input,
    aux_source: ch.aux_source ?? 'NONE',
    ec11_step: ch.ec11_step ?? 50,
    default_value: ch.default_value ? usToRaw(ch.default_value) : 0,
    mix_items: ch.mix_items?.map(mi => ({ src: mi.src, w: mi.w, reverse: mi.reverse })) ?? [],
    triggers: ch.triggers?.slice(0, TRIGGER_COUNT).map(t => ({
      low: usToRaw(t.low),
      high: usToRaw(t.high),
      action: t.action ?? 'NONE',
      param: t.param ?? 0,
      enabled: t.enabled !== false,
    })) ?? [],
  }
}

// ── 按槽位导出 / 导入通道配置 ──
//   纯上位机能力: 导出 = 本槽位全部通道经 channelToRaw 序列化为一个 JSON 文件;
//   导入 = 文件内容反向转回 μs 副本覆盖本槽位通道, 经防抖自动写回设备内存
//   (只写 RAM 未落 NVS, 需用户点「保存到设备」固化)。
const CHANNELS_EXPORT_FORMAT = 'gp2rc-channels'
const CHANNELS_EXPORT_VERSION = 1

// 文件 raw 通道对象 → μs 编辑副本 (字段映射与 syncEditFromStore 一致, 缺字段走默认值)
function channelFromRaw (raw: Record<string, any>): ModelChannel {
  return {
    source: typeof raw.source === 'string' ? raw.source : 'NONE',
    gears: Array.from({ length: GEAR_COUNT }, (_, g) => ({
      trigger: raw.gears?.[g]?.trigger ?? 'NONE',
      value: rawToUs(raw.gears?.[g]?.value ?? 186),
    })),
    input_min: Number(raw.input_min ?? 0),
    input_center: Number(raw.input_center ?? 0),
    input_max: Number(raw.input_max ?? 0),
    output_min: rawToUs(raw.output_min ?? 172),
    output_max: rawToUs(raw.output_max ?? 992),
    output_center: rawToUs(raw.output_center ?? 992),
    deadzone: Number(raw.deadzone ?? 0),
    ec11_step: Number(raw.ec11_step ?? 50),
    reverse: !!raw.reverse,
    condition: {
      enabled: !!raw.cond_enabled,
      source_channel: Number(raw.cond_src ?? 0),
      low: rawToUs(raw.cond_low ?? 1000),
      high: rawToUs(raw.cond_high ?? 2000),
      switch_source: !!raw.cond_switch,
      value: rawToUs(raw.cond_val ?? 991),
      alt_source: raw.cond_alt ?? 'NONE',
    },
    lock_enabled: !!raw.lock_enabled,
    lock_value: rawToUs(raw.lock_value ?? 991),
    lock_reset_input: !!raw.lock_reset_input,
    aux_source: raw.aux_source ?? 'NONE',
    curve_enabled: !!raw.curve_enabled,
    curve_x1: Number(raw.curve_x1 ?? 50),
    curve_y1: Number(raw.curve_y1 ?? 50),
    curve_x2: Number(raw.curve_x2 ?? 50),
    curve_y2: Number(raw.curve_y2 ?? 50),
    default_value: raw.default_value ? rawToUs(raw.default_value) : 0,
    mix_items: Array.isArray(raw.mix_items) ? raw.mix_items.map((mi: any) => ({
      src: mi?.src ?? 'NONE',
      w: Number(mi?.w ?? 0),
      reverse: !!mi?.reverse,
    })) : [],
    triggers: Array.isArray(raw.triggers) ? raw.triggers.slice(0, TRIGGER_COUNT).map((t: any) => ({
      low: rawToUs(t?.low ?? 186),
      high: rawToUs(t?.high ?? 1796),
      action: t?.action ?? 'NONE',
      param: Number(t?.param ?? 0),
      enabled: t?.enabled === undefined ? true : !!t.enabled,
    })) : [],
  } as ModelChannel
}

/** 导出本槽位全部通道配置为 JSON 文件 */
async function exportModelChannels (): Promise<void> {
  if (editChannels.length === 0) {
    notify('当前槽位通道数据尚未加载，请稍后重试', 'warning')
    return
  }
  try {
    const slot = props.slotIndex
    const modelLabel = modelEdit.name || `M${slot + 1}`
    const payload = {
      format: CHANNELS_EXPORT_FORMAT,
      version: CHANNELS_EXPORT_VERSION,
      slot_index: slot,
      model_name: modelLabel,
      channels: editChannels.map((ch, idx) => channelToRaw(ch, idx)),
    }
    // 文件名: 模型名 (无名称回退槽号), 清理文件系统非法字符
    const base = modelLabel.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 31) || `M${slot + 1}`
    const name = `${base}_channels.json`
    const ok = await saveTextFile(name, JSON.stringify(payload, null, 2))
    notify(ok ? `已导出槽位 ${modelLabel} 的通道配置 (${name})` : '导出已取消', ok ? 'success' : 'warning')
  } catch (e) {
    notify(`导出失败: ${(e as Error).message || '未知错误'}`, 'error')
  }
}

/** 从 JSON 文件导入并覆盖本槽位全部通道配置 */
async function importModelChannels (): Promise<void> {
  if (editChannels.length === 0) {
    notify('当前槽位通道数据尚未加载，请稍后重试', 'warning')
    return
  }
  const file = await openTextFile()
  if (!file) return // 用户取消
  let obj: Record<string, any>
  try {
    obj = JSON.parse(file.text)
  } catch {
    notify('文件解析失败：不是有效的 JSON', 'error')
    return
  }
  if (obj?.format !== CHANNELS_EXPORT_FORMAT || Number(obj.version) !== CHANNELS_EXPORT_VERSION
    || !Array.isArray(obj.channels)) {
    notify('不是有效的通道配置文件', 'error')
    return
  }
  const list = obj.channels as Record<string, any>[]
  if (list.length === 0) {
    notify('文件中不含通道数据', 'error')
    return
  }
  // 逐通道覆盖 (文件通道数不足时补默认空通道; 超出部分截断)
  for (let i = 0; i < editChannels.length; i++) {
    editChannels[i] = channelFromRaw(list[i] ?? {})
  }
  // 导入后统一做互斥约束 (静默处理, 不复用 onSourceChange 避免连环提示):
  //   EC11 旋钮只能被一个通道持有 (主源或辅助); 按钮源通道至少保留一个挡位
  let knobOwner = -1
  for (let i = 0; i < editChannels.length; i++) {
    const ch = editChannels[i]!
    if (ch.source === 'KNOB_EC11') {
      if (knobOwner < 0) knobOwner = i
      else ch.source = 'NONE' // 多个旋钮主源: 保留第一个, 其余置空
    }
    if (ch.aux_source === 'KNOB_EC11') {
      if (knobOwner < 0 && ch.source !== 'KNOB_EC11') knobOwner = i
      else ch.aux_source = 'NONE'
    }
  }
  if (knobOwner >= 0) editChannels[knobOwner]!.aux_source = 'NONE'
  for (const ch of editChannels) {
    if (isButtonSource(ch.source) && btnEntryCount(ch) === 0) addBtnEntry(ch)
  }
  notify(`已将 ${file.name} 导入到槽位 ${modelEdit.name || `M${props.slotIndex + 1}`}，已写入设备内存；请核对后点「保存到设备」固化`, 'success', 3500)
}

// 将本槽位 μs 编辑副本转回 CRSF raw 并写入设备内存 (setModel)
async function saveCurrentModel(): Promise<boolean> {
  const model = configStore.config?.models?.[props.slotIndex]
  // 模型级三字段取本页可编辑副本 (与通道同一套防抖写回链路), 不直接读 store (可能已被看门狗覆盖)
  const name = modelEdit.name || ''
  const curveEnabled = !!model?.curve_enabled
  const modelIdValue = modelEdit.model_id
  const rawChannels = editChannels.map(channelToRaw)
  const r = await configStore.setModel(props.slotIndex, {
    name,
    channels: rawChannels as unknown as ModelChannel[],
    curve_enabled: curveEnabled,
    model_id: modelIdValue,
    lock_zero_imu: modelEdit.lock_zero_imu,
  })
  // 写回成功后刷新快照: 刚写回的内容即为最新基线, 避免「放弃修改」按钮残留可用态
  lastSyncJson.value = JSON.stringify({ ch: editChannels, m: modelEdit })
  return r
}

// 通道或模型级字段 (名称/模型ID/AUX1归零) 变更 → 防抖后自动写入设备内存 (不持久化)
let writeTimer: ReturnType<typeof setTimeout> | null = null
function scheduleAutoWrite(): void {
  if (CHANNEL_LINK_ONLY) return  // 调试: 暂停编辑自动写
  if (writeTimer) clearTimeout(writeTimer)
  writeTimer = setTimeout(() => {
    writeTimer = null
    selfWrite = true
    void saveCurrentModel().finally(() => {
      // setModel 可能替换 store 模型对象, 延迟到响应落地后再解除抑制
      setTimeout(() => { selfWrite = false }, 50)
    })
  }, 300)
}
watch(editChannels, () => {
  if (syncing) return   // 跳过程序化同步
  scheduleAutoWrite()
}, { deep: true })

// 输出中心变化 → 重测刻度重叠
watch(() => editChannels.map((c) => c.output_center).join(','), () => {
  nextTick(measureTickOverlap)
})

// 影响滑块布局的因子 → 重测几何
watch(
  () => editChannels.map((c) =>
    `${c?.source}|${c?.output_min}|${c?.output_max}|${c?.output_center}`).join(';')
    + `#${expandedIdx.value}`,
  () => nextTick(measureSliderGeometry),
)

onMounted(() => {
  window.addEventListener('resize', onWindowResize)
  // 本槽位 store 已有数据 (页面加载/懒挂载晚于取数) → 立即恢复显示
  syncEditFromStore()
  // 占位模型 (channels 为空) 且未在加载中 → 本页自行拉取一次, 失败由看门狗兜底
  if (editChannels.length === 0 && !configStore.loading) {
    void configStore.fetchModel(props.slotIndex)
  }
  nextTick(() => {
    measureTickOverlap()
    measureSliderGeometry()
  })
  document.fonts?.ready.then(() => {
    measureTickOverlap()
    measureSliderGeometry()
  })
})

onUnmounted(() => {
  window.removeEventListener('resize', onWindowResize)
})
</script>

<style scoped>
.param-group {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

/* 条件覆盖: 监视通道/动作 横排 */
.cond-row {
  display: flex;
  gap: 8px;
  align-items: stretch;
}

.cond-row-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

/* 条件覆盖: 动作块 = 动作 + 输出值/输入源 左右结构, 占 2/3 */
.cond-action-block {
  display: flex;
  gap: 8px;
  flex: 2;
  min-width: 0;
}

.cond-action-half {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

.cond-row-item .v-select,
.cond-row-item .v-number-input,
.cond-action-half .v-select,
.cond-action-half .v-number-input {
  width: 100%;
}

/* 条件覆盖: 阈值范围滑块行 */
.cond-range-wrap {
  margin-top: 8px;
}

.param-controls {
  display: flex;
  align-items: center;
}

.param-input-wrap {
  flex-shrink: 0;
}

.param-select {
  max-width: 130px;
}

.param-val {
  max-width: 160px;
}

.detail-slider-wide {
  display: block;
}

.chan-header-wide {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
}

/* 左栏: 通道编号 + 名称 + 输入源 */
.chan-head-left {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex-shrink: 0;
  width: 190px;
  background: rgba(var(--v-theme-on-surface), 0.04);
  padding: 8px;
  border-radius: 8px;
  align-self: stretch;
}

.chan-id-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.chan-id {
  min-width: 32px;
  text-align: center;
}

.chan-id-sub {
  opacity: .55;
  font-size: 10px;
  letter-spacing: .3px;
}

.chan-live-value {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
  color: rgb(var(--v-theme-primary));
  white-space: nowrap;
}

.chan-source-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.chan-source-select {
  flex: 1;
  min-width: 0;
}

.chan-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  position: relative;
  padding: 0 24px 0 16px;
}

.range-wrap :deep(.v-slider) {
  margin-inline: 0 !important;
}

.range-wrap :deep(.v-slider-thumb) {
  --v-slider-thumb-size: 24px !important;
}

/* 窄卡片: 左右布局退回单行换行 (基于卡片实际宽度) */
@container (max-width: 900px) {
  .chan-header-wide {
    flex-wrap: wrap;
  }

  .chan-head-left {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
  }

  .chan-source-row {
    flex: 0 1 35%;
    max-width: 35%;
    min-width: 0;
  }

  .chan-head-right {
    width: 100%;
    padding: 0 24px 12px 16px;
  }
}

/* ── 移动端优化 ── */
@media (max-width: 600px) {
  .param-group {
    flex-wrap: wrap;
    row-gap: 8px;
  }

  .cond-row {
    flex-wrap: wrap;
  }

  .cond-row-item {
    flex: 1 1 calc(50% - 4px);
    min-width: 120px;
  }

  .cond-action-block {
    flex: 1 1 100%;
  }

  .mix-row1 {
    flex-wrap: wrap;
  }

  .mix-row1 .v-slider {
    flex-basis: 100%;
    order: 3;
  }

  .param-controls .v-btn,
  .chan-header-row .v-btn {
    min-width: 44px;
    min-height: 44px;
  }
}

.chan-live-bg {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  height: 24px;
  border-radius: 12px;
  background: rgba(var(--v-theme-primary), 0.3);
  border: 1px solid rgba(var(--v-theme-primary), 0.45);
  transition: left 0.15s ease, width 0.15s ease;
  pointer-events: none;
  z-index: 0;
}

.chan-header-row,
.v-expand-transition {
  position: relative;
  z-index: 1;
}

.chan-card {
  container-type: inline-size;
  transition: border-color 0.3s, background-color 0.3s;
}

.chan-locked {
  opacity: 0.45;
  pointer-events: none;
  filter: grayscale(0.6);
}

.chan-expand-body {
  background: rgba(var(--v-theme-on-surface), 0.05);
  border-radius: 0 0 8px 8px;
}

.card-selected {
  border-color: rgb(var(--v-theme-primary)) !important;
}

.cond-active {
  border-color: rgb(var(--v-theme-warning)) !important;
}

.aux-active {
  border-color: rgb(var(--v-theme-primary)) !important;
}

.range-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
}

.slider-box {
  position: relative;
}

:deep(.v-slider-track__background) {
  background: rgba(var(--v-theme-on-surface), 0.24) !important;
  opacity: 1 !important;
}

:deep(.v-slider-track__fill) {
  background: rgb(var(--v-theme-primary)) !important;
}

:deep(.v-slider-thumb__surface) {
  width: 24px;
  height: 24px;
  background: rgb(var(--v-theme-primary)) !important;
  border: none !important;
  box-shadow: none !important;
}

:deep(.v-slider-thumb__surface::after) {
  content: none;
}

.center-mark {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 16px;
  margin-left: -8px;
  cursor: ew-resize;
  z-index: 2;
}
.center-mark::before {
  content: '';
  position: absolute;
  left: 6.5px;
  top: 2px;
  bottom: 2px;
  width: 3px;
  border-radius: 2px;
  background: rgba(var(--v-theme-on-surface), 0.4);
  box-shadow: 0 0 2px rgba(0, 0, 0, 0.25);
}

.center-mark-label {
  z-index: 3;
}

:deep(.v-slider-thumb__label) {
  background: rgb(var(--v-theme-primary)) !important;
  color: #1a1a1a !important;
  font-weight: 700 !important;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4) !important;
}

:deep(.v-slider-thumb__label::before) {
  color: rgb(var(--v-theme-primary)) !important;
}

:deep(.v-slider-thumb__ripple) {
  color: rgb(var(--v-theme-primary)) !important;
  opacity: 0.35 !important;
}

/* 静态刻度 */
.range-ticks {
  position: relative;
  height: 22px;
  line-height: 1;
  margin-top: 2px;
  margin-left: 0;
  margin-right: 0;
  font-size: 0.68rem;
  color: rgba(var(--v-theme-on-surface), 0.4);
}

.range-tick {
  position: absolute;
  top: 8px;
  transform: translateX(-50%);
  font-size: 12px;
  line-height: 1;
  user-select: none;
  white-space: nowrap;
  transition: opacity 0.25s ease-in-out, visibility 0.25s ease-in-out;
}

.range-tick::before {
  content: '';
  position: absolute;
  left: 50%;
  top: -8px;
  width: 1px;
  height: 7px;
  background: rgba(var(--v-theme-on-surface), 0.3);
  transform: translateX(-50%);
}

.range-tick.tick-hl {
  color: rgb(var(--v-theme-on-surface));
  font-weight: 700;
}

.range-tick.tick-hl::before {
  background: rgb(var(--v-theme-on-surface));
  height: 9px;
}

.range-tick.tick-center {
  color: rgb(var(--v-theme-primary)) !important;
}
.range-tick.tick-center::before {
  background: rgb(var(--v-theme-primary)) !important;
  height: 9px;
}

.range-tick.tick-overlap {
  visibility: hidden;
  opacity: 0;
}

/* ── 骨架屏 (未就绪态): 以卡片为单位; 呼吸动画作用于整卡, 内部块为静态 ── */
.sk-card {
  animation: sk-pulse 1.4s ease-in-out infinite;
}
.sk-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.sk-line {
  height: 12px;
  border-radius: 4px;
  background: rgba(var(--v-theme-on-surface), 0.14);
}
.sk-block {
  height: 36px;
  border-radius: 8px;
  background: rgba(var(--v-theme-on-surface), 0.14);
}
.sk-track {
  position: relative;
  height: 14px;
}
.sk-track::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 6px;
  height: 4px;
  border-radius: 2px;
  background: rgba(var(--v-theme-on-surface), 0.18);
}
.sk-thumb {
  position: absolute;
  top: 0;
  left: 0;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: rgba(var(--v-theme-on-surface), 0.28);
}
@keyframes sk-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.55; }
}
</style>
