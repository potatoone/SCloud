/**
 * spt 工具栏：关键功能组（撤销/重做/打印导出 PDF/导出 pptx）+ 格式组
 * （页面 / 插入 / 删除 / 层级 / 对齐分布 / 粗斜 / 文本对齐 / 字号 / 颜色 / 页面背景）
 * + 舞台右键菜单 + 按钮可用性同步（syncFmt，选区变化后由 ctx.syncFmt 触发）。
 */
import { createCompactIconBtn } from '@/components/md'
import { markToolbarPriority, toolbarHost, type ToolbarPriority } from '@/components/editor-toolbar'
import { ContextMenu } from '@/components/file/context-menu'
import { t } from '@/stores/i18n-store'
import { SPT_CANVAS_H, SPT_CANVAS_W, type SptTextAlign } from '@/lib/office/slide-model'
import { createMenuButton, openColorMenu, openFontSizeGrid, quickColorRow, type OfficeMenuItem } from '../office-menu'
import { buildPrintPages, printElement } from '../print'
import { openPrintPreview } from '../print-preview'
import { createExportMenuButton } from '../save-menu'
import type { SlideEditorCtx } from './slide-editor-ctx'

export interface SlideToolbar {
  /** 格式按钮组（宿主销毁时 remove） */
  fmtGroup: HTMLElement
  /** 关键功能组（宿主销毁时 remove） */
  keyGroup: HTMLElement
}

export function installSlideToolbar(
  ctx: SlideEditorCtx,
  toolbar: HTMLElement,
  path: string,
): SlideToolbar {
  // ---- 多选项动作收成菜单：页面 / 插入 / 层级 ----
  /** 页面：新建 / 复制 / 删除 */
  const slideMenu = createMenuButton({
    icon: 'ri-file-text-line',
    title: t('office.sptSlideMenu'),
    priority: 1,
    items: () => [
      { label: t('office.sptAddSlide'), icon: 'ri-add-line', run: () => ctx.addSlide() },
      { label: t('office.sptDuplicateSlide'), icon: 'ri-file-copy-line', run: () => ctx.duplicateSlide() },
      {
        label: t('office.sptDelSlide'),
        icon: 'ri-delete-bin-line',
        separatorBefore: true,
        danger: true,
        disabled: ctx.doc.slides.length <= 1,
        run: () => ctx.deleteSlide(),
      },
    ],
  })
  /** 插入：文本框 / 图片 / 矩形 / 椭圆 */
  const insertMenu = createMenuButton({
    icon: 'ri-add-box-line',
    title: t('office.sptInsert'),
    priority: 1,
    items: () => [
      { label: t('office.sptAddText'), icon: 'ri-text', run: () => ctx.addTextBlock() },
      { label: t('office.sptAddImage'), icon: 'ri-image-add-line', run: () => ctx.addImageBlock() },
      { label: t('office.sptAddRect'), icon: 'ri-shape-line', run: () => ctx.addShapeBlock('rect') },
      { label: t('office.sptAddEllipse'), icon: 'ri-circle-line', run: () => ctx.addShapeBlock('ellipse') },
    ],
  })
  /** 层级：置顶 / 上移 / 下移 / 置底（选区为空时整组禁用） */
  const layerMenu = createMenuButton({
    icon: 'ri-stack-line',
    title: t('office.sptLayer'),
    priority: 2,
    items: () => {
      const disabled = ctx.selection.size === 0
      return [
        { label: t('office.sptBringFront'), icon: 'ri-arrow-up-double-line', disabled, run: () => ctx.moveLayer(true) },
        { label: t('office.sptLayerUp'), icon: 'ri-arrow-up-line', disabled, run: () => ctx.moveLayerStep(1) },
        { label: t('office.sptLayerDown'), icon: 'ri-arrow-down-line', disabled, run: () => ctx.moveLayerStep(-1) },
        { label: t('office.sptSendBack'), icon: 'ri-arrow-down-double-line', disabled, run: () => ctx.moveLayer(false) },
      ]
    },
  })
  /** 对象对齐 / 分布（多选时按整体包围盒；分布需 3 块以上） */
  const OBJECT_ALIGN_ICON: Record<string, string> = {
    left: 'ri-align-left',
    center: 'ri-align-center',
    right: 'ri-align-right',
    top: 'ri-align-top',
    middle: 'ri-align-vertically',
    bottom: 'ri-align-bottom',
  }
  const objectMenu = createMenuButton({
    icon: 'ri-focus-3-line',
    title: t('office.sptAlignObjects'),
    priority: 2,
    items: (): OfficeMenuItem[] => {
      const n = ctx.selection.size
      const values: [string, string][] = [
        ['left', 'office.alignLeft'],
        ['center', 'office.alignCenter'],
        ['right', 'office.alignRight'],
        ['top', 'office.alignTop'],
        ['middle', 'office.alignMiddle'],
        ['bottom', 'office.alignBottom'],
      ]
      const list: OfficeMenuItem[] = values.map(([mode, label]) => ({
        label: t(label),
        icon: OBJECT_ALIGN_ICON[mode]!,
        disabled: n === 0,
        run: () => ctx.alignSelected(mode as 'left'),
      }))
      list.push(
        {
          label: t('office.sptDistributeH'),
          icon: 'ri-arrow-left-right-line',
          separatorBefore: true,
          disabled: n < 3,
          run: () => ctx.distributeSelected('h'),
        },
        {
          label: t('office.sptDistributeV'),
          icon: 'ri-arrow-up-down-line',
          disabled: n < 3,
          run: () => ctx.distributeSelected('v'),
        },
      )
      return list
    },
  })

  /** 单动作按钮（保留：语义唯一，无需菜单） */
  const items: { run: () => void; icon: string; label: () => string }[] = [
    { run: () => ctx.openPlay(), icon: 'ri-slideshow-3-line', label: () => t('office.sptPlay') },
    { run: () => ctx.deleteSelected(), icon: 'ri-delete-bin-6-line', label: () => t('office.sptDeleteBlock') },
    { run: () => ctx.toggleBlockStyle('bold'), icon: 'ri-bold', label: () => t('editor.fmtBold') },
    { run: () => ctx.toggleBlockStyle('italic'), icon: 'ri-italic', label: () => t('editor.fmtItalic') },
  ]
  /** 逐页渲染幻灯片（打印与预览共用；每页一个打印分页块） */
  const buildSlidePages = (): HTMLElement[] =>
    ctx.doc.slides.map((_slide, i) => {
      const host = document.createElement('div')
      host.className = 'scloud-spt-canvas'
      host.style.width = `${SPT_CANVAS_W}px`
      host.style.height = `${SPT_CANVAS_H}px`
      ctx.renderSlide(host, i)
      return host
    })

  /** 关键功能：撤销 / 重做 / 打印 / 打印预览（左栏固定，折叠工具栏后保留）；
   *  导出 pptx / 另存为 / 保存到 收进三横菜单 */
  const keyItems: { run: () => void; icon: string; label: () => string }[] = [
    { run: () => ctx.undo(), icon: 'ri-arrow-go-back-line', label: () => t('office.undo') },
    { run: () => ctx.redo(), icon: 'ri-arrow-go-forward-line', label: () => t('office.redo') },
    {
      // 打印 / 导出 PDF：逐页渲染（每页一个打印分页块）
      run: () => printElement(buildPrintPages(buildSlidePages())),
      icon: 'ri-printer-line',
      label: () => t('office.print'),
    },
    {
      // 打印预览：一页一张幻灯片，按画布尺寸逐页查看
      run: () => {
        openPrintPreview({
          pageW: SPT_CANVAS_W,
          pageH: SPT_CANVAS_H,
          padding: 0,
          buildPages: buildSlidePages,
          onPrint: () => printElement(buildPrintPages(buildSlidePages())),
        })
      },
      icon: 'ri-eye-line',
      label: () => t('office.printPreview'),
    },
  ]
  const mkSep = (): HTMLElement => {
    const sep = document.createElement('span')
    sep.className = 'scloud-editor-sep'
    return sep
  }
  // 先建按钮，顺序在菜单都定义好之后统一排。
  // 优先级：播放(0)/粗/斜 = 0（永不收），删除块(1) = 1（窗口变窄时先收）
  const BTN_PRIORITY: ToolbarPriority[] = [0, 1, 0, 0]
  const btns = items.map((item, idx) => {
    const btn = createCompactIconBtn(item.icon, item.label(), 28, 16)
    markToolbarPriority(btn, BTN_PRIORITY[idx] ?? 0)
    btn.addEventListener('mousedown', (e) => e.preventDefault())
    btn.addEventListener('click', () => item.run())
    return btn
  })

  // ---- 多值功能：下拉菜单（可选值可见 + 悬停预览） ----
  /** 页面背景色：色板 + 默认白 */
  const bgMenu = createMenuButton({
    icon: 'ri-palette-line',
    title: t('office.sptBg'),
    priority: 2,
    // 主区直接套用上次页面背景色；图标色反映上次选择的颜色（不跟随当前页）
    initialValue: ctx.doc.slides[ctx.slideIdx]?.bg ?? null,
    onApply: (v) => ctx.setSlideBg((v as string) ?? null),
    onRemember: (v) => bgMenu.setAccent((v as string) ?? null),
    open: (anchor) => {
      ctx.snapshotSlideBg()
      openColorMenu(anchor, {
        current: ctx.doc.slides[ctx.slideIdx]?.bg ?? null,
        noneLabel: t('office.menuColorNone'),
        onPreview: (color) => ctx.setSlideBg(color, true),
        onPick: (color) => {
          ctx.setSlideBg(color)
          bgMenu.remember(color)
        },
        revertPreview: () => ctx.revertSlideBg(),
      })
    },
  })
  /** 文本横向对齐 → 图标（对象对齐用的是另一套，见 OBJECT_ALIGN_ICON） */
  const TEXT_ALIGN_ICON: Record<SptTextAlign, string> = {
    left: 'ri-align-left',
    center: 'ri-align-center',
    right: 'ri-align-right',
    justify: 'ri-align-justify',
    // remixicon 没有分散对齐专用图标，横向双向箭头表达"每行都向两侧撑开"
    distributed: 'ri-expand-horizontal-line',
  }
  /** 文本对齐：左 / 中 / 右 / 两端 / 分散，按钮图标反映当前值 */
  const alignMenu = createMenuButton({
    icon: 'ri-align-left',
    title: t('office.sptAlign'),
    priority: 1,
    // 主区直接套用上次文本对齐；图标随当前对齐变（WPS 对齐按钮反映当前值）
    initialValue: ctx.blockStyle().align,
    onApply: (v) => ctx.setBlockAlign((v as SptTextAlign) ?? 'left'),
    onRemember: (v) => alignMenu.setIcon(TEXT_ALIGN_ICON[(v as SptTextAlign) ?? 'left'] ?? 'ri-align-left'),
    items: () => {
      const cur = ctx.blockStyle().align
      ctx.snapshotSelection()
      const values: [SptTextAlign, string][] = [
        ['left', 'office.alignLeft'],
        ['center', 'office.alignCenter'],
        ['right', 'office.alignRight'],
        ['justify', 'office.alignJustify'],
        ['distributed', 'office.alignDistributed'],
      ]
      return values.map(([value, key]) => ({
        label: t(key),
        icon: TEXT_ALIGN_ICON[value],
        checked: cur === value,
        preview: () => ctx.setBlockAlign(value, true),
        run: () => {
          ctx.setBlockAlign(value)
          alignMenu.remember(value)
        },
      }))
    },
    revertPreview: () => ctx.revertBlock(),
  })
  /** 字号：档位列表（不再 ±2pt 盲调） */
  const sizeMenu = createMenuButton({
    icon: 'ri-font-size-2',
    title: t('office.sptFontSize'),
    priority: 2,
    // 主区直接套用上次字号
    initialValue: ctx.blockStyle().size,
    onApply: (v) => ctx.setBlockSize(v as number),
    open: (anchor) => {
      ctx.snapshotSelection()
      openFontSizeGrid(anchor, {
        current: ctx.blockStyle().size,
        sizes: [12, 14, 16, 18, 20, 24, 28, 32, 40, 48, 60, 72, 96],
        // 无「默认字号」项，null 不会出现；显式挡掉以满足网格菜单的签名
        onPreview: (size) => {
          if (size != null) ctx.setBlockSize(size, true)
        },
        onPick: (size) => {
          if (size == null) return
          ctx.setBlockSize(size)
          sizeMenu.remember(size)
        },
        revertPreview: () => ctx.revertBlock(),
      })
    },
  })
  /** 文字 / 形状颜色：色板 + 默认 */
  const colorMenu = createMenuButton({
    icon: 'ri-font-color',
    title: t('office.sptColor'),
    priority: 1,
    // 主区直接套用上次字色 / 形状色；图标色反映上次选择的颜色（不跟随选区）
    initialValue: ctx.blockStyle().color,
    onApply: (v) => ctx.setBlockColor((v as string) ?? null),
    onRemember: (v) => colorMenu.setAccent((v as string) ?? null),
    open: (anchor) => {
      ctx.snapshotSelection()
      openColorMenu(anchor, {
        current: ctx.blockStyle().color,
        onPreview: (color) => ctx.setBlockColor(color, true),
        onPick: (color) => {
          ctx.setBlockColor(color)
          colorMenu.remember(color)
        },
        revertPreview: () => ctx.revertBlock(),
      })
    },
  })

  // ---- 组装 ----
  const fmtGroup = document.createElement('div')
  fmtGroup.style.cssText = 'display:flex;align-items:center;gap:2px'
  // 顺序：播放 / 页面 / 插入 | 删除 / 层级 / 对齐分布 | 粗 / 斜 / 文本对齐 / 字号 / 颜色 | 页面背景
  const [playBtn, delBlockBtn, boldBtn, italicBtn] = btns as [
    HTMLElement,
    HTMLElement,
    HTMLElement,
    HTMLElement,
  ]
  fmtGroup.append(
    playBtn, slideMenu.el, insertMenu.el, mkSep(),
    delBlockBtn, layerMenu.el, objectMenu.el, mkSep(),
    boldBtn, italicBtn, alignMenu.el, sizeMenu.el, colorMenu.el, mkSep(),
    bgMenu.el,
  )

  /**
   * 按钮可用性 / 激活态同步：
   * - 选区为空 → 删除、层级、样式类按钮置灰（原来点了静默无反应）
   * - 选区里都是非文本块 → 文本样式按钮置灰
   * - 文本块已加粗 / 斜体 → 按钮高亮
   */
  const syncSlideFmt = (): void => {
    const b = ctx.selectedTextBlock()
    const n = ctx.selection.size
    boldBtn.classList.toggle('active', !!b?.lines[0]?.spans[0]?.bold)
    italicBtn.classList.toggle('active', !!b?.lines[0]?.spans[0]?.italic)
    for (const el of [boldBtn, italicBtn]) el.classList.toggle('disabled', !b)
    for (const el of [delBlockBtn, alignMenu.el, sizeMenu.el, colorMenu.el, layerMenu.el, objectMenu.el]) {
      el.classList.toggle('disabled', n === 0)
    }
  }
  ctx.syncFmt = syncSlideFmt
  syncSlideFmt()

  // 关键功能组（撤销 / 重做 / 打印 / 打印预览）：放左栏最前，折叠工具栏后保留
  const keyGroup = document.createElement('div')
  keyGroup.style.cssText = 'display:flex;align-items:center;gap:2px'
  for (const item of keyItems) {
    const btn = createCompactIconBtn(item.icon, item.label(), 28, 16)
    btn.addEventListener('mousedown', (e) => e.preventDefault())
    btn.addEventListener('click', () => item.run())
    keyGroup.appendChild(btn)
  }

  // 导出 pptx / 另存为 pptx / 保存到…：三合一菜单（与 sxl / swd 一致）。
  // 与 sheet / doc 一样插在保存按钮左侧
  const exportBtn = createExportMenuButton({
    path,
    title: t('office.exportMenu'),
    ext: 'pptx',
    icon: 'ri-file-ppt-2-line',
    exportLabel: t('office.sptExportPptx'),
    saveAsLabel: t('office.sptSaveAsPptx'),
    buildBlob: async () => {
      const { exportSptToPptx } = await import('@/lib/office/pptx-export')
      return exportSptToPptx(ctx.doc, ctx.assets)
    },
  })
  const keysHost = toolbarHost(toolbar, 'keys')
  const saveBtn = keysHost.querySelector<HTMLElement>('.scloud-editor-save')
  if (saveBtn) keysHost.insertBefore(exportBtn, saveBtn)
  else keyGroup.appendChild(exportBtn)

  // 关键功能（撤销 / 重做 / 打印 / 打印预览 / 导出）→ 左栏；格式与页面 / 块操作 → 中栏格式区
  toolbarHost(toolbar, 'keys').appendChild(keyGroup)
  toolbarHost(toolbar, 'fmt').appendChild(fmtGroup)

  /** 右键菜单（定位菜单）：命中块 → 块操作；空白处 → 插入 / 页面 */
  ctx.stage.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    const blockEl = (e.target as HTMLElement).closest<HTMLElement>('[data-index]')
    const idx = blockEl ? Number(blockEl.dataset.index) : Number.NaN
    const hit = Number.isFinite(idx) ? ctx.slideBlocks()[idx] ?? null : null
    // 右键落在选区之外才改选区；落在选区内保留整组（否则多选右键会把选区打散）
    if (hit && !ctx.selection.has(hit)) {
      ctx.selectOnly(hit)
      ctx.renderCurrent()
    }
    syncSlideFmt()
    const menu = new ContextMenu()
    const cur = ctx.primary
    const many = ctx.selection.size

    // ---- 剪贴板：块级复制/剪切/粘贴；图标横向平铺（参考 sxl 右键的紧凑布局）----
    menu.commandRow([
      { icon: 'ri-scissors-cut-line', label: t('office.cut'), disabled: many === 0, onClick: () => ctx.cutSelected() },
      { icon: 'ri-file-copy-line', label: t('office.copy'), disabled: many === 0, onClick: () => ctx.copySelected() },
      { icon: 'ri-clipboard-line', label: t('office.paste'), onClick: () => ctx.pasteClipboard() },
    ])

    if (cur) {
      menu.separator()
      if (cur.type === 'text' && many === 1) {
        menu.item({ label: t('office.sptEditText'), icon: 'ri-edit-line', onClick: () => ctx.editTextBlock(cur) })
      }
      // 多选时文案带数量（"再制 3 个块"），避免误以为只作用于右键的那一个；再制/删除平铺一行
      menu.commandRow([
        {
          icon: 'ri-file-copy-line',
          label: many > 1 ? t('office.sptDuplicateBlockMany', { n: many }) : t('office.sptDuplicateBlock'),
          onClick: () => ctx.duplicateBlock(),
        },
        {
          icon: 'ri-delete-bin-6-line',
          label: many > 1 ? t('office.sptDeleteBlockMany', { n: many }) : t('office.sptDeleteBlock'),
          danger: true,
          onClick: () => ctx.deleteSelected(),
        },
      ], { labeled: true })
      // 文本块：粗 / 斜 / 对齐 平铺（最高频，少点一层子菜单）
      if (cur.type === 'text') {
        menu.separator()
        // 粗 / 斜 / 对齐：高频文本格式，图标横向平铺（去掉标题行与逐项堆叠）
        menu.commandRow([
          { icon: 'ri-bold', label: t('editor.fmtBold'), onClick: () => ctx.toggleBlockStyle('bold') },
          { icon: 'ri-italic', label: t('editor.fmtItalic'), onClick: () => ctx.toggleBlockStyle('italic') },
        ])
        menu.commandRow(
          ([
            ['left', 'office.alignLeft'],
            ['center', 'office.alignCenter'],
            ['right', 'office.alignRight'],
            ['justify', 'office.alignJustify'],
            ['distributed', 'office.alignDistributed'],
          ] as [SptTextAlign, string][]).map(([value, key]) => ({
            icon: TEXT_ALIGN_ICON[value],
            label: t(key),
            onClick: () => ctx.setBlockAlign(value),
          })),
        )
        // 一键换色：文字颜色（点一下即应用，悬停预览）
        ctx.snapshotSelection()
        menu.separator()
        menu.custom(
          quickColorRow({
            onPick: (color) => {
              ctx.setBlockColor(color)
              menu.close('click-item')
            },
            onHover: (color) => {
              ctx.revertBlock()
              ctx.setBlockColor(color, true)
            },
            onLeave: () => ctx.revertBlock(),
          }),
        )
      }
      // 形状：填充色 / 线条颜色是最高频，直接平铺（点一下弹色板，比塞在子菜单里少一步）；
      // 线宽 / 圆角 / 透明度这些长尾项收进「设置形状格式」
      if (cur.type === 'shape') {
        const openShapeColor = (kind: 'fill' | 'line'): void => {
          const anchor = ctx.blockEl(cur) ?? ctx.stage
          ctx.snapshotSelection()
          openColorMenu(anchor, {
            current: kind === 'fill' ? (cur.fill ?? null) : (cur.line ?? null),
            noneLabel: kind === 'fill' ? t('office.menuColorNone') : t('office.sptNoLine'),
            onPreview: (color) =>
              kind === 'fill' ? ctx.setBlockColor(color, true) : ctx.setBlockLine(color, true),
            onPick: (color) =>
              kind === 'fill' ? ctx.setBlockColor(color) : ctx.setBlockLine(color),
            revertPreview: () => ctx.revertBlock(),
          })
        }
        // 填充色 / 线条颜色：各一行一键换色（点一下即用，悬停预览），
        // 尾部「更多颜色…」开完整色板（标准色 / 自定义）
        const quickRow = (kind: 'fill' | 'line'): HTMLElement => {
          const apply = (color: string | null, preview: boolean): void =>
            kind === 'fill' ? ctx.setBlockColor(color, preview) : ctx.setBlockLine(color, preview)
          return quickColorRow({
            onPick: (color) => {
              apply(color, false)
              menu.close('click-item')
            },
            onHover: (color) => {
              ctx.revertBlock()
              apply(color, true)
            },
            onLeave: () => ctx.revertBlock(),
          })
        }
        ctx.snapshotSelection()
        menu.separator()
        menu.groupLabel({ title: t('office.sptShapeFill') })
        menu.custom(quickRow('fill'))
        menu.item({ label: t('office.menuColorMore'), icon: 'ri-palette-line', onClick: () => openShapeColor('fill') })
        menu.separator()
        menu.groupLabel({ title: t('office.sptShapeLine') })
        menu.custom(quickRow('line'))
        menu.item({ label: t('office.menuColorMore'), icon: 'ri-palette-line', onClick: () => openShapeColor('line') })
        menu.submenu({
          label: t('office.sptShapeFormat'),
          icon: 'ri-palette-line',
          items: (m) => {
            const widths: [number, string][] = [
              [1, 'office.borderThin'],
              [2, 'office.borderMedium'],
              [3, 'office.borderThick'],
            ]
            for (const [w, key] of widths) {
              m.item({
                label: t(key),
                icon: 'ri-subtract-line',
                checked: (cur.lineWidth ?? 1) === w && !!cur.line,
                onClick: () => ctx.setBlockLineWidth(w),
              })
            }
            // 圆角：仅矩形生效（椭圆恒为圆，不给圆角项）
            if (cur.shape === 'rect') {
              m.separator()
              m.item({ label: t('office.sptShapeRadius'), icon: 'ri-shape-2-line', disabled: true })
              for (const r of [0, 4, 8, 12]) {
                m.item({
                  label: r === 0 ? t('office.sptRadiusNone') : t('office.sptRadiusValue', { n: String(r) }),
                  icon: 'ri-square-line',
                  checked: (cur.radius ?? 0) === r,
                  onClick: () => ctx.setBlockRadius(r),
                })
              }
            }
            // 透明度：100% = 不透明
            m.separator()
            m.item({ label: t('office.sptShapeOpacity'), icon: 'ri-contrast-drop-line', disabled: true })
            for (const op of [1, 0.75, 0.5, 0.25]) {
              m.item({
                label: t('office.opacityValue', { n: String(Math.round(op * 100)) }),
                icon: 'ri-contrast-drop-2-line',
                checked: (cur.opacity ?? 1) === op,
                onClick: () => ctx.setBlockOpacity(op),
              })
            }
            return m
          },
        })
      }
      menu.separator()
      // 旋转 / 翻转（位移与角度解耦：命中测试仍用未旋转的包围盒）
      menu.submenu({
        label: t('office.sptRotate'),
        icon: 'ri-refresh-line',
        items: (m) => {
          m.item({ label: t('office.sptRotate90'), icon: 'ri-rotate-clockwise', onClick: () => ctx.rotateSelected(90) })
          m.item({ label: t('office.sptRotateNeg90'), icon: 'ri-rotate-counterclockwise', onClick: () => ctx.rotateSelected(-90) })
          m.item({ label: t('office.sptRotate180'), icon: 'ri-refresh-line', onClick: () => ctx.rotateSelected(180) })
          m.item({
            label: t('office.sptRotateReset'),
            icon: 'ri-close-line',
            onClick: () => ctx.rotateSelected(360 - ((ctx.primary?.rot ?? 0) % 360)),
          })
          m.item({ label: t('office.sptFlipH'), icon: 'ri-flip-horizontal-line', onClick: () => ctx.flipSelected('h') })
          m.item({ label: t('office.sptFlipV'), icon: 'ri-flip-vertical-line', onClick: () => ctx.flipSelected('v') })
          return m
        },
      })
      menu.separator()
      menu.commandRow([
        { icon: 'ri-group-line', label: t('office.sptGroup'), disabled: many < 2, onClick: () => ctx.groupSelected() },
        { icon: 'ri-ungroup-line', label: t('office.sptUngroup'), onClick: () => ctx.ungroupSelected() },
      ], { labeled: true })
      menu.separator()
      menu.submenu({
        label: t('office.sptAlignObjects'),
        icon: 'ri-focus-3-line',
        items: (m) => {
          const values: [string, string][] = [
            ['left', 'office.alignLeft'],
            ['center', 'office.alignCenter'],
            ['right', 'office.alignRight'],
            ['top', 'office.alignTop'],
            ['middle', 'office.alignMiddle'],
            ['bottom', 'office.alignBottom'],
          ]
          for (const [mode, label] of values) {
            m.item({ label: t(label), icon: OBJECT_ALIGN_ICON[mode]!, onClick: () => ctx.alignSelected(mode as 'left') })
          }
          m.item({
            label: t('office.sptDistributeH'),
            icon: 'ri-arrow-left-right-line',
            disabled: many < 3,
            onClick: () => ctx.distributeSelected('h'),
          })
          m.item({
            label: t('office.sptDistributeV'),
            icon: 'ri-arrow-up-down-line',
            disabled: many < 3,
            onClick: () => ctx.distributeSelected('v'),
          })
          return m
        },
      })
      menu.submenu({
        label: t('office.sptLayer'),
        icon: 'ri-stack-line',
        items: (m) => {
          m.item({ label: t('office.sptBringFront'), icon: 'ri-arrow-up-double-line', onClick: () => ctx.moveLayer(true) })
          m.item({ label: t('office.sptLayerUp'), icon: 'ri-arrow-up-line', onClick: () => ctx.moveLayerStep(1) })
          m.item({ label: t('office.sptLayerDown'), icon: 'ri-arrow-down-line', onClick: () => ctx.moveLayerStep(-1) })
          m.item({ label: t('office.sptSendBack'), icon: 'ri-arrow-down-double-line', onClick: () => ctx.moveLayer(false) })
          return m
        },
      })
      menu.separator()
    }
    menu.submenu({
      label: t('office.sptInsert'),
      icon: 'ri-add-box-line',
      items: (m) => {
        m.item({ label: t('office.sptAddText'), icon: 'ri-text', onClick: () => ctx.addTextBlock() })
        m.item({ label: t('office.sptAddImage'), icon: 'ri-image-add-line', onClick: () => ctx.addImageBlock() })
        m.item({ label: t('office.sptAddRect'), icon: 'ri-shape-line', onClick: () => ctx.addShapeBlock('rect') })
        m.item({ label: t('office.sptAddEllipse'), icon: 'ri-circle-line', onClick: () => ctx.addShapeBlock('ellipse') })
        return m
      },
    })
    menu.submenu({
      label: t('office.sptSlideMenu'),
      icon: 'ri-file-text-line',
      items: (m) => {
        m.item({ label: t('office.sptAddSlide'), icon: 'ri-add-line', onClick: () => ctx.addSlide() })
        m.item({ label: t('office.sptDuplicateSlide'), icon: 'ri-file-copy-line', onClick: () => ctx.duplicateSlide() })
        m.item({
          label: t('office.sptDelSlide'),
          icon: 'ri-delete-bin-line',
          danger: true,
          disabled: ctx.doc.slides.length <= 1,
          onClick: () => ctx.deleteSlide(),
        })
        return m
      },
    })
    menu.separator()
    menu.item({ label: t('office.sptPlay'), icon: 'ri-slideshow-3-line', onClick: () => ctx.openPlay() })
    // 锚点用舞台容器：右键会重渲染选中块（被点的块元素已被替换）
    menu.show(e, { anchor: ctx.stage })
  })

  return { fmtGroup, keyGroup }
}
