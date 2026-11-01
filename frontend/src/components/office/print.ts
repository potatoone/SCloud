/**
 * office 编辑器打印 / 导出 PDF。
 *
 * 做法：把编辑器根节点临时移到 <body> 下并加 .scloud-office-printing
 * （配合 @media print 规则隐藏工具栏、缩放控件等），调用系统打印对话框
 * （用户可选“另存为 PDF”），打印结束后还原 DOM 位置。
 * 这样不依赖任何 PDF 库，输出由浏览器排版（分页、页边距交给打印设置）。
 */

/** 打印元素（内部处理挂载/还原） */
export function printElement(el: HTMLElement): void {
  const parent = el.parentElement
  // 已挂载元素：记录原位（占位注释）后临时提升到 body 下，避免被祖先裁剪；
  // 未挂载元素（如演示逐页打印的临时容器）：打印后直接移除
  const anchor = parent ? document.createComment('print-anchor') : null
  if (parent && anchor) parent.insertBefore(anchor, el)
  el.classList.add('scloud-office-printing')
  document.body.appendChild(el)

  // restore 非幂等是已知坑：afterprint 迟到（晚于 1s 兜底）时会再执行一次，
  // 第二次 `anchor?.remove()` 后 anchor.parentElement 已为 null → 走
  // `parent?.appendChild(el)`，把编辑器根节点移到父容器末尾（打乱 DOM 顺序）。
  let restored = false
  const restore = (): void => {
    if (restored) return
    restored = true
    el.classList.remove('scloud-office-printing')
    if (anchor?.parentElement) anchor.parentElement.insertBefore(el, anchor)
    else if (anchor) parent?.appendChild(el)
    else el.remove()
    anchor?.remove()
  }

  // 打印对话框关闭后还原（部分浏览器不触发 afterprint：延时兜底还原一次）
  window.addEventListener('afterprint', restore, { once: true })
  requestAnimationFrame(() => {
    try {
      window.print()
    } finally {
      setTimeout(() => {
        if (el.classList.contains('scloud-office-printing')) restore()
      }, 1000)
    }
  })
}

/** 构建多页打印容器（演示用：每页一块，配合 CSS 分页） */
export function buildPrintPages(pages: HTMLElement[]): HTMLElement {
  const root = document.createElement('div')
  root.className = 'scloud-office-printing-pages'
  for (const p of pages) {
    const wrap = document.createElement('div')
    wrap.className = 'scloud-office-printing-page'
    wrap.appendChild(p)
    root.appendChild(wrap)
  }
  return root
}
