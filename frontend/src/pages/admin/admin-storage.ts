/**
 * 管理后台 — 存储管理
 *
 * 结构：工具栏（新建）→ 存储后端行列表；表单走对话框。
 */
import { adminButton, adminTextField, adminSelect, adminLoading, adminConfirmDialog, adminDialog } from './admin-widgets'
import { adminApi, type StorageBackend } from '@/lib/api/admin'
import { createEmptyState, toast } from '@/components/ui'
import {
  adminPage,
  adminToolbar,
  adminList,
  adminRow,
  adminChip,
  adminField,
  adminSwitch,
  adminDialogBody,
  adminDialogFoot,
  refreshPage,
  narrowSelectValue,
} from './admin-common'
import { t } from '@/stores/i18n-store'
import { errMessage } from '@/lib/utils'

/**
 * 敏感字段掩码前缀（服务端返回 `__encrypted__` 哨兵，表单里渲染为 `******`）。
 *
 * 保存时必须按此前缀判断"该字段用户未修改"，不能用文案匹配
 * （此前用 `val.includes('已加密')`，英文界面下掩码文案是
 * " (encrypted, leave empty to keep)"，会被当成真实值提交，
 * 导致存储后端凭证被写坏）。
 */
const ENCRYPTED_MASK_PREFIX = '******'

export async function renderStorage(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())

  const page = adminPage()

  // 工具栏
  const toolbar = adminToolbar()
  const createBtn = adminButton('filled', t('admin.storage.newBackend'), 'add')
  createBtn.addEventListener('click', () => showStorageFormDialog(null))
  toolbar.appendChild(createBtn)
  page.appendChild(toolbar)

  try {
    const backends = await adminApi.listStorage()
    container.innerHTML = ''

    if (backends.length === 0) {
      page.appendChild(createEmptyState(t('admin.storage.noBackends'), 'storage'))
      container.appendChild(page)
      return
    }

    const list = adminList()
    for (const storage of backends) {
      list.appendChild(createStorageRow(storage))
    }
    page.appendChild(list)

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    page.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
    container.appendChild(page)
  }
}

function createStorageRow(storage: StorageBackend): HTMLElement {
  const row = adminRow()

  const main = document.createElement('div')
  main.className = 'admin-row__main'

  const title = document.createElement('div')
  title.className = 'admin-row__title'
  const name = document.createElement('span')
  name.textContent = storage.name
  title.appendChild(name)
  if (storage.isDefault) {
    title.appendChild(adminChip(t('admin.storage.default'), 'primary'))
  }
  main.appendChild(title)

  const info = document.createElement('div')
  info.className = 'admin-text-meta'
  info.textContent = t('admin.storage.meta', { type: storage.driver, mountPath: storage.mountPath, id: storage.id })
  main.appendChild(info)

  // 配置摘要
  if (storage.config && Object.keys(storage.config).length > 0) {
    const configParts: string[] = []
    for (const [k, v] of Object.entries(storage.config)) {
      if (v && v !== '__encrypted__') {
        configParts.push(`${k}: ${v}`)
      } else if (v === '__encrypted__') {
        configParts.push(`${k}: ******`)
      }
    }
    if (configParts.length > 0) {
      const summary = document.createElement('div')
      summary.className = 'admin-text-meta'
      summary.textContent = t('admin.storage.config', { config: configParts.join(' · ') })
      main.appendChild(summary)
    }
  }

  row.appendChild(main)

  const actions = document.createElement('div')
  actions.className = 'admin-row__actions'

  const editBtn = adminButton('text', t('admin.storage.edit'), 'edit')
  editBtn.addEventListener('click', () => showStorageFormDialog(storage))
  actions.appendChild(editBtn)

  const deleteBtn = adminButton('text', t('admin.delete'), 'delete')
  deleteBtn.classList.add('admin-btn-danger')
  deleteBtn.addEventListener('click', async () => {
    const confirmed = await adminConfirmDialog({
      title: t('admin.storage.deleteTitle'),
      content: t('admin.storage.confirmDelete', { name: storage.name }),
    })
    if (!confirmed) return
    try {
      await adminApi.deleteStorage(storage.id)
      toast({ message: t('admin.deleteSuccess') })
      refreshPage()
    } catch {
      toast({ message: t('admin.deleteFailed'), type: 'error' })
    }
  })
  actions.appendChild(deleteBtn)

  row.appendChild(actions)
  return row
}

/** 新增/编辑存储后端对话框 */
function showStorageFormDialog(storage: StorageBackend | null): void {
  const isEdit = storage !== null

  const content = adminDialogBody()

  // ID（仅创建时可填）
  const idField = adminTextField({
    label: t('admin.storage.idLabel'),
    value: isEdit ? storage!.id : '',
    disabled: isEdit,
  })
  content.appendChild(adminField({ control: idField }))

  // 名称
  const nameField = adminTextField({
    label: t('admin.storage.nameLabel'),
    value: isEdit ? storage!.name : '',
  })
  content.appendChild(adminField({ control: nameField }))

  // 类型（标签由 adminField 提供，不给 select 设 label 属性，避免两个标签）
  const typeSelect = adminSelect({
    options: [
      { value: 'local', label: t('admin.storage.typeLocal') },
      { value: 's3', label: t('admin.storage.typeS3') },
      { value: 'minio', label: t('admin.storage.typeMinio') },
      { value: 'webdav', label: t('admin.storage.typeWebdav') },
      { value: 'oss', label: t('admin.storage.typeOss') },
      { value: 'cos', label: t('admin.storage.typeCos') },
      { value: 'onedrive', label: t('admin.storage.typeOnedrive') },
    ],
    value: isEdit ? storage!.driver : '',
  })
  content.appendChild(adminField({ label: t('admin.storage.typeLabel'), control: typeSelect }))

  // MountPath
  const mountPathField = adminTextField({
    label: t('admin.storage.mountPathLabel'),
    value: isEdit ? storage!.mountPath || '' : '',
  })
  content.appendChild(adminField({ control: mountPathField }))

  // 配置字段（JSON key-value）
  const configArea = document.createElement('textarea')
  configArea.className = 'admin-dialog__textarea'
  if (isEdit && storage!.config) {
    const lines: string[] = []
    for (const [k, v] of Object.entries(storage!.config)) {
      if (v === '__encrypted__') {
        // 掩码前缀供保存时识别"未修改"，尾部提示文案仅用于展示（可随语言变化）
        lines.push(`${k}=${ENCRYPTED_MASK_PREFIX}${t('admin.storage.encryptedHint')}`)
      } else {
        lines.push(`${k}=${v}`)
      }
    }
    configArea.value = lines.join('\n')
  }
  configArea.placeholder = 'endpoint=https://s3.example.com\nbucket=my-bucket\nregion=us-east-1\naccessKey=AKxxx\nsecretKey=SKxxx'
  content.appendChild(adminField({ label: t('admin.storage.configHint'), control: configArea }))

  // 是否默认
  const defaultSwitch = adminSwitch({
    label: t('admin.storage.setDefault'),
    checked: isEdit && storage!.isDefault,
  })
  content.appendChild(defaultSwitch.el)

  // 操作按钮：取消 + 保存
  const cancelBtn = adminButton('text', t('common.cancel'))
  const saveBtn = adminButton('filled', t('common.save'))
  const foot = adminDialogFoot(cancelBtn, saveBtn)

  const dialog = adminDialog({
    title: isEdit ? t('admin.storage.editTitle') : t('admin.storage.newBackend'),
    content,
    actions: foot,
  })

  cancelBtn.addEventListener('click', () => dialog.close())

  saveBtn.addEventListener('click', async () => {
    const name = nameField.value || ''
    const mountPath = mountPathField.value || ''
    const id = idField.value || ''
    // driver 必须是 StorageType 联合里的值：select 的 value 是 string，
    // DOM 不受 TS 约束，直接 as 会把空串/脏值发给后端。
    const driver = narrowSelectValue(typeSelect.value, [
      'local', 's3', 'minio', 'webdav', 'oss', 'cos', 'onedrive',
    ] as const)

    if (!name || !driver) {
      toast({ message: t('admin.storage.nameTypeRequired'), type: 'warning' })
      return
    }

    // 解析配置
    const config: Record<string, string> = {}
    const configText = configArea.value
    for (const line of configText.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx === -1) continue
      const key = trimmed.substring(0, eqIdx).trim()
      const val = trimmed.substring(eqIdx + 1).trim()
      // 未修改的敏感字段（掩码前缀开头）跳过，服务端保留原值；
      // 不能用文案匹配语言相关的提示语，否则英文界面下会把掩码当新值提交。
      if (val && !val.startsWith(ENCRYPTED_MASK_PREFIX)) {
        config[key] = val
      }
    }
    const isDefault = defaultSwitch.input.checked === true

    try {
      if (isEdit) {
        await adminApi.updateStorage(storage!.id, {
          name,
          mountPath: mountPath || undefined,
          config,
          isDefault,
        })
      } else {
        if (!id || !mountPath) {
          toast({ message: t('admin.storage.idRequired'), type: 'warning' })
          return
        }
        await adminApi.createStorage({ id, name, driver, mountPath, config, isDefault })
      }
      toast({ message: t('admin.storage.saveSuccess') })
      dialog.close()
      refreshPage()
    } catch (e) {
      toast({ message: errMessage(e, t('admin.storage.saveFailed')), type: 'error' })
    }
  })

  dialog.show()
}
