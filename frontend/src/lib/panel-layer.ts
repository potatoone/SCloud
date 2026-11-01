/**
 * 浮层面板层 — 贴屏幕边框的浮动面板统一挂载在这里。
 *
 * 为什么需要：
 * 这些浮动层（启动器 / 主题 / 用户 / 上传 / 日历 / 音乐 / 天气卡片）挂在 body 上，
 * 需要一个与视口完全重合的挂载点：内容区 `.app-content` 有四周边距且自带 clip-path，
 * 直接挂进去会成为面板 fixed 定位的包含块，各面板 JS 里按视口算出的 left/top 会整体偏移。
 * 这一层是 `position: fixed; inset: 0` 且无边框内边距，其 padding box 与视口重合，
 * 面板坐标不需要任何换算。
 *
 * 这层**不能加裁剪**（clip-path / mask 等）：祖先一旦带裁剪就构成 backdrop root，
 * 层内面板的 `backdrop-filter` 会采不到页面背景，模糊整体失效（表现为"半透明但没有模糊"）。
 * 贴边角的形状改由面板自身的 border-radius 承担（见 _components.css 的说明）。
 */
let layer: HTMLElement | null = null

/** 取得（必要时创建）浮层面板层。
 *  命名为 getXxx 而非 panelLayer：调用方（上传球 / 日历 / 音乐）内部已有同名局部变量。 */
export function getPanelLayer(): HTMLElement {
  if (!layer || !layer.isConnected) {
    layer = document.createElement('div')
    layer.className = 'scloud-panel-layer'
    // 挂进内容区（.app-content）：面板层级随内容区落在边框之下，
    // 贴边的面板被内容区圆角裁剪，不会再盖住边框弧线。
    // .app-content 无 transform/filter/contain，不是 fixed 包含块，
    // 面板按视口算出的坐标不需要换算；模糊的 backdrop 采样根也在这里，
    // 壁纸在根内，backdrop-filter 正常生效。
    const host = document.querySelector('.app-content')
    ;(host ?? document.body).appendChild(layer)
  }
  return layer
}
