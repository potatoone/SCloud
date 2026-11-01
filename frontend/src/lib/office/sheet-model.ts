/**
 * sxl 数据模型统一出口（barrel）。
 *
 * 按职责拆分到同目录四个模块，公共 API 全量再导出，调用点无需感知内部拆分：
 * - `sheet-core.ts`      类型 + A1 记法 + 单元格值 / 工具（displayValue、引用插入）
 * - `sheet-filter.ts`    自动筛选纯函数（匹配 / 去重值 / 结构变更后的筛选区平移）
 * - `sheet-structure.ts` 行列增删 / 移动 / 合并 / 排序
 * - `sheet-formula.ts`   公式求值器
 *
 * 新增代码请直接落到对应子模块；本文件只做再导出。
 */
export * from './sheet-core'
export * from './sheet-filter'
export * from './sheet-structure'
export * from './sheet-formula'
