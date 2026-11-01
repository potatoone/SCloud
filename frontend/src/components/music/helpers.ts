/**
 * 音乐播放器通用工具函数。
 *
 * - 文件名处理：`stripFileExt` 去后缀
 * - 时间格式化：`fmtTime` 秒 → m:ss
 * - 播放模式：`modeIcon` / `modeLabel` / `nextMode`
 * - 主题模式检测：`isDarkMode`
 */
import type { PlayMode } from '@/stores/music-store'
import { t } from '@/stores/i18n-store'

/** 去掉文件名后缀（如 .mp3 .flac .wav .m4a .ogg .aac） */
export function stripFileExt(name: string): string {
  return name.replace(/\.[^./]+$/, '')
}

/** 格式化秒 → m:ss */
export function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec <= 0) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

/** 播放模式 → 图标名 */
export function modeIcon(m: PlayMode): string {
  return m === 'repeat-one' ? 'repeat_one'
    : m === 'repeat-all' ? 'repeat'
    : m === 'shuffle' ? 'shuffle'
    : 'format_list_numbered'
}

/** 播放模式 → 国际化标签 */
export function modeLabel(m: PlayMode): string {
  return m === 'repeat-one' ? t('music.modeRepeatOne')
    : m === 'repeat-all' ? t('music.modeRepeatAll')
    : m === 'shuffle' ? t('music.modeShuffle')
    : t('music.modeOrder')
}

/** 下一个播放模式（顺序循环） */
export function nextMode(m: PlayMode): PlayMode {
  const modes: PlayMode[] = ['order', 'repeat-all', 'repeat-one', 'shuffle']
  return modes[(modes.indexOf(m) + 1) % modes.length]
}

/** 检测当前是否为暗色主题模式（document.documentElement.classList.contains('dark')） */
export function isDarkMode(): boolean {
  return document.documentElement.classList.contains('dark')
}
