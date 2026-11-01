/**
 * 等待上传任务完成（done → resolve；failed / 任务被移除 → reject）。
 *
 * 新建文件流程用它把"落盘完成"与"列表刷新 / 内联重命名"串起来：
 * 默认名文件先落盘，完成后刷新列表并在原位置进入改名状态。
 */
import { upload, uploadStore } from '@/stores/upload-store'

export function waitUploadDone(taskId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const check = (): void => {
      if (settled) return
      const task = upload.tasks.find((t) => t.id === taskId)
      if (!task) {
        settled = true
        un()
        reject(new Error('upload task removed'))
        return
      }
      if (task.status === 'done') {
        settled = true
        un()
        resolve()
      } else if (task.status === 'failed') {
        settled = true
        un()
        reject(new Error(task.error || 'upload failed'))
      }
    }
    const un = uploadStore.subscribe(check)
    check()
  })
}
