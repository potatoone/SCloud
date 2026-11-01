/**
 * spt 只读协作的写入口封锁。
 *
 * viewer 票据（对该文件只有读权限）进入协作时，编辑器必须表现为"能看能选、
 * 不能改"。但 spt 的写入口散落在五个子模块里（指针拖拽 / 文本编辑 / 样式 /
 * 结构操作 / 工具栏），逐个加 `if (readOnly) return` 会把只读判定复制十几遍，
 * 漏一处就等于只读形同虚设。
 *
 * 这里改为**在 ctx 边界一次性封锁**：列出全部会改动模型的方法名，生成一个
 * 以原 ctx 为原型（getter / setter 全部透传）、但把这些方法替换为 no-op 的
 * 派生对象，只交给**面向用户的子模块**（installSlidePointer / installSlideText
 * / installSlideStyle / installSlideOps / installSlideToolbar）。
 *
 * 为什么用 Object.create 而不是对象展开：
 * - 展开会把 ctx 上的 getter（slideIdx / primary / scale …）求值成静态值，
 *   子模块随后读到的是过期快照；
 * - 原型链上后续在 ctx 上挂回的能力（install 时才赋值的方法）依然可见。
 *
 * 注意：编辑流程中 commit 之前的**预览**（样式菜单悬停预览、拖拽中的临时几何）
 * 同样会改模型，对 viewer 也必须封锁，故它们同样在名单内。
 */
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import type { SlideEditorCtx } from './slide-editor-ctx'

/** 全部会改动模型（doc.slides）的 ctx 方法 */
const MUTATING_METHODS = [
  // 文本块编辑
  'editTextBlock',
  // 指针交互：拖拽 / 缩放 / 整组缩放（框选不改模型，不在名单内）
  'beginDrag',
  'beginResize',
  'beginGroupResize',
  // 样式与页面背景
  'toggleBlockStyle',
  'mutateBlock',
  'setBlockAlign',
  'setBlockSize',
  'setBlockColor',
  'setBlockLine',
  'setBlockLineWidth',
  'setBlockRadius',
  'setBlockOpacity',
  'revertBlock',
  'setSlideBg',
  'revertSlideBg',
  // 块 / 页面结构操作
  'addTextBlock',
  'addShapeBlock',
  'addImageBlock',
  'deleteSelected',
  'cutSelected',
  'pasteClipboard',
  'rotateSelected',
  'flipSelected',
  'groupSelected',
  'ungroupSelected',
  'moveLayer',
  'moveLayerStep',
  'duplicateBlock',
  'alignSelected',
  'distributeSelected',
  'nudgeSelected',
  'addSlide',
  'deleteSlide',
  'duplicateSlide',
  // 撤销 / 重做（会改模型；协作下撤销栈是本地快照栈，viewer 不该用它改稿）
  'undo',
  'redo',
  'pushUndo',
] as const satisfies ReadonlyArray<keyof SlideEditorCtx>

/**
 * 派生只读 ctx：写方法全部 no-op（首次触发时提示一次），其余能力原样透传。
 */
export function readonlySlideCtx(ctx: SlideEditorCtx): SlideEditorCtx {
  const guard = Object.create(ctx) as SlideEditorCtx
  let notified = false
  const deny = (): void => {
    // 只提示一次：只读用户往往会反复点同一个按钮，逐次弹提示只会更烦
    if (notified) return
    notified = true
    toast({ message: t('office.collabReadonly'), type: 'warning' })
  }
  for (const name of MUTATING_METHODS) {
    Object.defineProperty(guard, name, {
      value: (): void => {
        deny()
      },
      configurable: true,
    })
  }
  return guard
}
