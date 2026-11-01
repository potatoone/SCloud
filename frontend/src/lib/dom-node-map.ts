/**
 * DOM ↔ FileNode 弱映射。
 *
 * 替代此前把业务数据挂到 DOM 元素上的做法（`(el as any)._node = node`），
 * 避免污染 DOM 对象、类型不可见、以及元素复用时的陈旧引用问题。
 * WeakMap 不阻止元素被回收，元素移除后映射自动失效。
 */
import type { FileNode } from '@/types/file'

const nodeMap = new WeakMap<HTMLElement, FileNode>()

/** 将节点关联到 DOM 元素 */
export function setNodeForElement(el: HTMLElement, node: FileNode): void {
  nodeMap.set(el, node)
}

/** 读取 DOM 元素关联的节点；未关联返回 undefined */
export function getNodeForElement(el: HTMLElement | null | undefined): FileNode | undefined {
  return el ? nodeMap.get(el) : undefined
}
