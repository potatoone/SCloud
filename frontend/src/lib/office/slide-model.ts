/**
 * spt（SCloud 演示）数据模型。
 *
 * content.json：固定 960×540 画布（16:9，与 pptx 标准尺寸 EMU 完全对应），
 * 幻灯片 = 背景色 + 绝对定位块（文本 / 图片 / 形状）。
 * 文本块内为行（行 = 富文本 span 数组），样式随导入保留；
 * 播放与编辑共用同一渲染（M4：文本重写为纯文本行，样式继承原行首 span）。
 */

/** 富文本 span（size 为 px） */
export interface SptSpan {
  text: string
  bold?: boolean
  italic?: boolean
  color?: string
  size?: number
}

/**
 * 文本横向对齐：
 * - justify（两端对齐）= 除末行外撑满
 * - distributed（分散对齐）= 每行都撑满（末行也撑）
 */
export type SptTextAlign = 'left' | 'center' | 'right' | 'justify' | 'distributed'

export interface SptLine {
  spans: SptSpan[]
  /** 文本在块内的横向对齐 */
  align?: SptTextAlign
}

/**
 * 所有块共享的几何与变换字段。
 * rot 为顺时针角度（度，0-359，与 pptx 的 a:xfrm@rot 对应）；flip 为翻转。
 * 旋转后仍以未旋转的 x/y/w/h 做命中测试（与早期版本一致），
 * 仅渲染与导出应用变换。
 */
export interface SptBlockBase {
  x: number
  y: number
  w: number
  h: number
  rot?: number
  flipH?: boolean
  flipV?: boolean
  /** 组合 id（同一 id 的块一起选中/移动/缩放；缺省 = 未组合） */
  group?: string
}

export interface SptTextBlock extends SptBlockBase {
  type: 'text'
  lines: SptLine[]
}

/** 图片块：src 为 'assets/<名>' 或外部 URL */
export interface SptImageBlock extends SptBlockBase {
  type: 'image'
  src: string
}

export interface SptShapeBlock extends SptBlockBase {
  type: 'shape'
  shape: 'rect' | 'ellipse'
  fill?: string
  /** 描边颜色 #RRGGBB（缺省无线条） */
  line?: string
  /** 描边宽度（px，缺省 1） */
  lineWidth?: number
  /** 圆角半径（px；仅 rect 生效，0/缺省 = 直角） */
  radius?: number
  /** 不透明度（0-1；缺省 1 = 不透明，作用于整个形状含描边） */
  opacity?: number
}

export type SptBlock = SptTextBlock | SptImageBlock | SptShapeBlock

export interface SptSlide {
  /** 背景色 #RRGGBB（缺省白） */
  bg?: string
  blocks: SptBlock[]
}

/** spt content.json */
export interface SptDoc {
  format: 'spt'
  version: 1
  /** 画布尺寸 px（960×540 = 16:9） */
  width: number
  height: number
  slides: SptSlide[]
}

/** 新建空白演示（一页白板） */
export function emptySptDoc(): SptDoc {
  return { format: 'spt', version: 1, width: 960, height: 540, slides: [{ blocks: [] }] }
}

/** 画布尺寸常量（导入器归一化用） */
export const SPT_CANVAS_W = 960
export const SPT_CANVAS_H = 540

/** EMU ↔ px（96dpi） */
export const EMU_PER_PX = 9525

export function emuToPx(emu: number): number {
  return Math.round(emu / EMU_PER_PX)
}

export function pxToEmu(px: number): number {
  return Math.round(px * EMU_PER_PX)
}
