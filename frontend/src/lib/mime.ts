/**
 * 扩展名 → MIME 类型映射。
 *
 * 用于文件上传时设置 Content-Type、预览器分发等。
 * 不保证穷举所有类型，仅覆盖常见格式。
 */

const mimeMap: Record<string, string> = {
  // 文本
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  htm: 'text/html',
  xml: 'text/xml',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  json: 'application/json',

  // 代码
  js: 'text/javascript',
  mjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  css: 'text/css',
  scss: 'text/x-scss',
  less: 'text/x-less',
  go: 'text/x-go',
  rs: 'text/x-rust',
  py: 'text/x-python',
  java: 'text/x-java',
  c: 'text/x-c',
  h: 'text/x-c',
  cpp: 'text/x-c++',
  cc: 'text/x-c++',
  hpp: 'text/x-c++',
  cs: 'text/x-csharp',
  php: 'text/x-php',
  rb: 'text/x-ruby',
  swift: 'text/x-swift',
  kt: 'text/x-kotlin',
  sh: 'application/x-sh',
  bash: 'application/x-sh',
  zsh: 'application/x-sh',
  sql: 'application/x-sql',
  dockerfile: 'text/x-dockerfile',
  toml: 'application/x-toml',
  ini: 'text/x-ini',
  conf: 'text/plain',

  // 图片
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  avif: 'image/avif',
  heic: 'image/heic',

  // 视频
  mp4: 'video/mp4',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  mov: 'video/quicktime',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  mkv: 'video/x-matroska',
  m4v: 'video/x-m4v',

  // 音频
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  opus: 'audio/opus',

  // 文档
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',

  // SCloud 自研文档格式（swd/sxl/spt，见 docs/features/office-suite.md）
  swd: 'application/vnd.scloud.swd+json',
  sxl: 'application/vnd.scloud.sxl+json',
  spt: 'application/vnd.scloud.spt+json',

  // 压缩
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  gzip: 'application/gzip',
  bz2: 'application/x-bzip2',
  xz: 'application/x-xz',

  // 其他
  wasm: 'application/wasm',
  bin: 'application/octet-stream',
  exe: 'application/x-msdownload',
  dmg: 'application/x-apple-diskimage',
  iso: 'application/x-iso9660-image',
}

/** 默认 MIME 类型 */
const defaultMime = 'application/octet-stream'

/**
 * 根据扩展名获取 MIME 类型。
 * @param ext 扩展名（不含点，大小写不敏感）
 */
export function getMimeByExt(ext: string): string {
  return mimeMap[ext.toLowerCase()] ?? defaultMime
}

/**
 * 根据文件路径/文件名获取 MIME 类型。
 */
export function getMimeByName(filename: string): string {
  const idx = filename.lastIndexOf('.')
  if (idx <= 0 || idx === filename.length - 1) return defaultMime
  return getMimeByExt(filename.slice(idx + 1))
}

/**
 * 判断 MIME 类型是否属于某一大类。
 */
export function isImage(mime: string): boolean {
  return mime.startsWith('image/')
}

export function isVideo(mime: string): boolean {
  return mime.startsWith('video/')
}

export function isAudio(mime: string): boolean {
  return mime.startsWith('audio/')
}

export function isPdf(mime: string): boolean {
  return mime === 'application/pdf'
}

export function isText(mime: string): boolean {
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript'
  )
}

export function isArchive(mime: string): boolean {
  return (
    mime === 'application/zip' ||
    mime === 'application/vnd.rar' ||
    mime === 'application/x-7z-compressed' ||
    mime === 'application/x-tar' ||
    mime === 'application/gzip' ||
    mime === 'application/x-bzip2' ||
    mime === 'application/x-xz'
  )
}

/**
 * 判断是否为可预览类型（图片/视频/音频/PDF/文本）。
 */
export function isPreviewable(mime: string): boolean {
  return isImage(mime) || isVideo(mime) || isAudio(mime) || isPdf(mime) || isText(mime)
}
