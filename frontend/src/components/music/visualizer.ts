/**
 * 播放列表项波形可视化 — 基于 Web Audio AnalyserNode 实时频谱。
 *
 * - `VisualizerController`：封装 AudioContext + AnalyserNode 的生命周期
 * - `startPlaylistVisualizer`：在指定容器内驱动 5 条柱条动画
 * - `stopVisualizer`：停止 RAF 循环
 *
 * fftSize = 64，5 条柱条映射频率分桶，暂停时隐藏波形。
 */
import { music } from '@/stores/music-store'

/** 可视化控制器：管理 AudioContext + AnalyserNode + RAF 循环 */
export class VisualizerController {
  private audioCtx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private freqData: Uint8Array<ArrayBuffer> | null = null
  private rafId = 0

  /** 初始化 AudioContext + AnalyserNode（延迟到首次播放后） */
  ensureAnalyser(audio: HTMLAudioElement): void {
    if (this.analyser) return
    try {
      this.audioCtx = new AudioContext()
      const src = this.audioCtx.createMediaElementSource(audio)
      this.analyser = this.audioCtx.createAnalyser()
      this.analyser.fftSize = 64
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount)
      src.connect(this.analyser)
      this.analyser.connect(this.audioCtx.destination)
    } catch {
      this.analyser = null
    }
  }

  /** 启动播放列表项内的 5 条波形可视化 */
  startPlaylistVisualizer(container: HTMLElement, audio: HTMLAudioElement): void {
    // 先停掉上一轮 RAF，防止同一控制器被复用时叠加多个 draw 循环
    this.stop()
    this.ensureAnalyser(audio)
    const bars = Array.from(container.querySelectorAll('.pl-viz-bar')) as HTMLElement[]
    const barCount = bars.length
    if (barCount === 0) return

    const draw = (): void => {
      // 容器已离开文档（路由切换/窗口关闭）→ 自动终止，不再空转
      if (!container.isConnected) {
        this.stop()
        return
      }
      this.rafId = requestAnimationFrame(draw)
      if (!this.analyser || !this.freqData || !music.playing) {
        // 暂停/空闲态：隐藏波形
        container.style.display = 'none'
        return
      }
      // 播放中：恢复显示并绘制频谱
      container.style.display = ''
      this.analyser.getByteFrequencyData(this.freqData)
      const step = Math.floor(this.freqData.length / barCount)
      for (let i = 0; i < barCount; i++) {
        const v = this.freqData[i * step] / 255
        // 2.4px(20%) ~ 12px(100%) 之间
        const pct = Math.max(20, Math.min(100, 20 + v * 80))
        bars[i].style.height = `${pct}%`
      }
    }
    draw()
  }

  /** 停止可视化绘制 */
  stop(): void {
    cancelAnimationFrame(this.rafId)
    this.rafId = 0
  }
}
