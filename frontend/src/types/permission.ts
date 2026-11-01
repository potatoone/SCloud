/**
 * 权限类型 — 冻结契约
 * 冻结契约：权限位与后端一一对应，修改需双侧同步（见 docs/api/README.md）
 *
 * Perm 常量数值与后端 permission_service.go 严格一一对应：
 *   R=1 / W=2 / D=4 / S=8 / U=16 / DL=32
 * 后端权限判定：(effective & action) == action；admin 绕过、owner 全权限。
 */

/** 权限位掩码常量 */
export const Perm = {
  Read: 1,
  Write: 2,
  Delete: 4,
  Share: 8,
  Upload: 16,
  Download: 32,
} as const

/** 权限键名 */
export type PermKey = keyof typeof Perm

/**
 * 判断权限掩码是否包含指定权限位。
 * @param perm 当前用户对该节点的有效权限掩码
 * @param key  权限键名（Read/Write/Delete/Share/Upload/Download）
 */
export function can(perm: number, key: PermKey): boolean {
  return (perm & Perm[key]) !== 0
}
