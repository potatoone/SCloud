/**
 * 音乐播放器类型 — 共享契约
 * @see docs/architecture/frontend.md
 *
 * 供 FE-MUSIC (music-store / music-player) 及 FE-FILES (双击音频文件联动) 共用。
 */

/** 音乐曲目 */
export interface MusicTrack {
  /** 文件节点 id */
  id: string
  /** 显示名称 */
  name: string
  /** 规范化全路径，用于构建流式播放 url */
  path: string
  /** MIME 类型 */
  mime: string
  /** 时长（秒），可选，来自元数据 */
  duration?: number
}
