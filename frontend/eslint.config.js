// ESLint 扁平配置（flat config，ESLint v9+ 起为默认格式）。
//
// 选型说明：
//   - 项目是原生 TypeScript + Vite + Lit，无框架，代码集中在 src/ 的纯 DOM 操作上，
//     因此规则重点放在「TS 正确性 + DOM/XSS 卫生」，不引入任何格式化插件
//     （风格交由既有代码约定，避免一次格式化把整个仓库搅动掉）。
//   - 只用 recommended（非 type-checked）档位：type-checked 档位要求
//     parserOptions.project，在 160+ 文件的工程上会显著拖慢 lint，且一次性抛出
//     大量既有告警，反而淹没真正的安全规则。类型正确性由 `pnpm type-check` 负责。
//   - 不引入第三方安全插件：它们普遍依赖额外依赖树，且规则覆盖面与本仓库实际
//     用法错位。这里改用 no-restricted-syntax 精确匹配本项目真实存在的风险形态。
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import globals from 'globals'

// ==========================================================================
// 本地规则：scloud/no-hardcoded-ui-text
// ==========================================================================
// i18n 的最大退化路径不是"语言包缺 key"，而是新代码直接写死中文 ——
// 语言包再全也覆盖不到。这条规则只盯"会出现在界面上的字符串字面量"，
// 不碰日志 / 注释 / 类名，避免噪音淹没真问题。
// 漏网（如拼接后再赋给 textContent）由 scripts/check-i18n.mjs 的
// 静态调用扫描兜底，两者互补。
const CJK = /[一-龥]/

/** 会直接上屏的属性名 */
const UI_PROPERTIES = new Set([
  'textContent',
  'innerText',
  'title',
  'placeholder',
  'ariaLabel',
  'alt',
  'label',
])

/** setAttribute 里等价于上屏文案的属性 */
const UI_ATTRIBUTES = new Set(['aria-label', 'title', 'placeholder', 'alt'])

/** 上屏文案函数的函数名 */
const UI_FUNCTIONS = new Set(['toast', 'confirmDialog', 'inputDialog', 'alert', 'confirm'])

/** 对象字面量里表示文案的键名 */
const UI_KEYS = new Set(['label', 'title', 'placeholder', 'text', 'hint', 'alt', 'ariaLabel'])

const noHardcodedUiText = {
  meta: {
    type: 'suggestion',
    docs: {
      description: '界面文案必须走 t()，禁止硬编码中文字符串字面量',
    },
    messages: {
      hardcoded: '界面文案硬编码了中文 "{{ text }}" —— 请改用 t(\'命名空间.键名\')，并在 zh-CN.json / en-US.json 同时补上。',
    },
    schema: [],
  },
  create(context) {
    const isCjkLiteral = (node) =>
      node && node.type === 'Literal' && typeof node.value === 'string' && CJK.test(node.value)

    const report = (node) =>
      context.report({ node, messageId: 'hardcoded', data: { text: node.value } })

    return {
      // el.textContent = '中文' / el.title = '中文'
      AssignmentExpression(node) {
        const left = node.left
        if (
          left.type === 'MemberExpression' &&
          left.property.type === 'Identifier' &&
          UI_PROPERTIES.has(left.property.name) &&
          isCjkLiteral(node.right)
        ) {
          report(node.right)
        }
      },
      // setAttribute('aria-label', '中文')
      CallExpression(node) {
        const callee = node.callee
        if (callee.type === 'MemberExpression' && callee.property.name === 'setAttribute') {
          const [attr, value] = node.arguments
          if (
            attr?.type === 'Literal' &&
            UI_ATTRIBUTES.has(String(attr.value)) &&
            isCjkLiteral(value)
          ) {
            report(value)
          }
        }
        // toast('中文') / confirmDialog({ message: '中文' }) 之类
        if (callee.type === 'Identifier' && UI_FUNCTIONS.has(callee.name)) {
          for (const arg of node.arguments) {
            if (isCjkLiteral(arg)) report(arg)
            // toast({ message: '中文' })
            if (arg.type === 'ObjectExpression') {
              for (const prop of arg.properties) {
                if (
                  prop.type === 'Property' &&
                  prop.key.type === 'Identifier' &&
                  UI_KEYS.has(prop.key.name) &&
                  isCjkLiteral(prop.value)
                ) {
                  report(prop.value)
                }
              }
            }
          }
        }
      },
      // { label: '中文', placeholder: '中文' }（常量表 / 菜单项定义）
      Property(node) {
        if (
          node.key.type === 'Identifier' &&
          UI_KEYS.has(node.key.name) &&
          isCjkLiteral(node.value)
        ) {
          report(node.value)
        }
      },
    }
  },
}

export default tseslint.config(
  {
    // dist 为构建产物，public 为静态资源，均不参与检查。
    ignores: ['dist/**', 'public/**', 'node_modules/**'],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  // ==========================================================================
  // 通用规则（src / tests / 构建配置共用）
  // ==========================================================================
  // 必须放在顶层无 files 限定的块里：配置是**按 files 块叠加覆盖**的，不是
  // 全局继承。只在 src 块里配这条规则时，tests 会退回 recommended 的默认档
  // （args: 'after-used' 且无忽略模式），于是 `(url, _init) => …` 里那个
  // 有意忽略的 `_init` 照样报错。
  {
    rules: {
      // tsc 已通过 noUnusedLocals / noUnusedParameters 做同样检查（strict 档），
      // 这里补齐"下划线前缀 = 有意忽略"的惯例，避免误报。
      // args 用 'all' 而非默认的 'after-used'：后者只检查**最后一个已使用参数
      // 之后**的参数，`(_init, used)` 这种前置的忽略参数会被漏掉。
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          args: 'all',
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },

  // ==========================================================================
  // 业务源码
  // ==========================================================================
  {
    files: ['src/**/*.ts'],
    ignores: ['src/i18n/**', 'src/mock/**'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.es2021,
      },
    },
    plugins: {
      scloud: { rules: { 'no-hardcoded-ui-text': noHardcodedUiText } },
    },
    rules: {
      // 原生 TS 项目里的 any 多为渐进迁移产物，先告警不阻断。
      '@typescript-eslint/no-explicit-any': 'warn',
      // 控制台输出是本项目的常规日志手段，不禁止。
      'no-console': 'off',
      // 界面文案不得硬编码中文（规则实现见文件顶部 noHardcodedUiText）。
      // 插件与规则必须在**同一个**配置对象里声明，故写在此处而非顶层块。
      'scloud/no-hardcoded-ui-text': 'warn',

      // ---- 语言包只能由加载器触碰 ----
      // 静态 import 某个 locales/*.json 会把全部语言打进主包，且绕过
      // check-i18n 的对称性校验（新增语言时不会报错，只会静默缺文案）。
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/i18n/locales/*'],
              message: '不要直接 import 语言包 —— 请通过 src/i18n/messages.ts 的 loadMessages(locale) 按需加载。',
            },
          ],
        },
      ],

      // ---- 动态代码执行（一律阻断）----
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',

      // ---- 需要人工确认的风险面（统一告警，作为审计清单）----
      // 之所以是 warn 而非 error：ESLint 无法证明被拼接的值是否受控，
      // 一刀切报错会让 lint 从第一天起就不可用、进而被放弃。
      // 设成 warn 可让风险持续可见，又不阻断日常开发。
      'no-restricted-syntax': [
        'warn',
        {
          // document.write / writeln / insertAdjacentHTML 在 DOM 层没有
          // "清空容器"这类正当用途，出现即是可疑的 HTML 解析面。
          selector: 'CallExpression[callee.property.name="insertAdjacentHTML"]',
          message:
            '禁止 insertAdjacentHTML —— 它会解析 HTML 字符串形成注入面；请改用 DOM API（createElement / textContent / appendChild）。',
        },
        {
          selector:
            'CallExpression[callee.object.name="document"][callee.property.name=/^(write|writeln)$/]',
          message: '禁止 document.write / writeln —— 请改用 DOM API。',
        },
        {
          // innerHTML / outerHTML 的赋值为模板字符串且含插值。
          // 注意 `el.innerHTML = ""`（清空容器）是字面量，不命中 ——
          // 那是本项目的惯用写法且完全安全，必须放行。
          selector:
            'AssignmentExpression[left.property.name=/^(inner|outer)HTML$/][right.type="TemplateLiteral"]',
          message:
            'innerHTML/outerHTML 拼接模板字符串存在 XSS 面：若插值含用户可控数据（文件名、路径、后端返回的文本），必须先转义或改用 textContent / createElement。',
        },
        {
          // querySelector(All) 直接拼模板字符串：id/类名若含引号或方括号，
          // 选择器会抛 SyntaxError，在键盘事件处理器里往往无人捕获。
          // 如需动态匹配，请用 CSS.escape() 或改用 dataset 遍历比较。
          selector:
            'CallExpression[callee.property.name=/^(querySelector|querySelectorAll)$/][arguments.0.type="TemplateLiteral"]',
          message:
            'querySelector 拼接了模板字符串 —— 请对动态部分调用 CSS.escape()，或改用 dataset 遍历比较，避免选择器语法错误。',
        },
        {
          // ---- TS 内联样式：只禁「写死的主题值」，不搞一刀切 ----
          // 背景：规范原本写"TS 一律不写样式"，但实际有数十处内联赋值，其中多数是
          // 运行时数据驱动的（office 单元格底色、天气图标染色、用户选的壁纸），
          // 这类值不可能用 class 表达。一刀切只会让规范失信。
          // 真正有害的是**写死的颜色字面量**：它绕开 CSS 变量，切深浅色/换主色时不生效。
          selector:
            'AssignmentExpression[left.property.name=/^(color|background|backgroundColor|borderColor|borderTopColor|borderBottomColor|borderLeftColor|borderRightColor|fill|stroke|boxShadow|textShadow)$/][right.type="Literal"][right.value=/^(#[0-9a-fA-F]{3,8}$|rgba?\\(|hsla?\\()/]',
          message:
            '内联样式里写死了颜色字面量 —— 请改用 CSS 变量（var(--md-sys-color-*) / var(--scloud-*)）或切换 class，否则主题切换不生效。运行时数据驱动的颜色（用户选择/文档内容）不受此限。',
        },
        {
          // 同一口径：写死的 px 字号/圆角绕开设计令牌，缩放与无障碍调整都跟不上。
          selector:
            'AssignmentExpression[left.property.name=/^(fontSize|lineHeight|letterSpacing|borderRadius)$/][right.type="Literal"][right.value=/^\\d+(\\.\\d+)?px$/]',
          message:
            '内联样式里写死了 px 值 —— 请改用设计令牌（var(--scloud-text-*) / var(--scloud-radius-*)）或切换 class，运行时计算出的尺寸不受此限。',
        },
        {
          // cssText 里的颜色字面量同样绕开主题。只匹配**纯字符串**形态：
          // 模板串（`color:${x}`）里的值来自运行时数据，属于允许的用法。
          selector:
            'AssignmentExpression[left.property.name="cssText"][right.type="Literal"][right.value=/(#[0-9a-fA-F]{3,8})|rgba?\\(|hsla?\\(/]',
          message:
            'cssText 里写死了颜色 —— 请改用 CSS 变量（var(--md-sys-color-*) / var(--scloud-*)）；样式表可能未加载的兜底页可用 var(--token, #fallback) 并加 eslint-disable 说明原因。',
        },
      ],
    },
  },

  // ==========================================================================
  // 测试代码
  // ==========================================================================
  {
    files: ['tests/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
        // vitest 以 globals 模式注入，测试文件里没有显式 import。
        describe: 'readonly',
        it: 'readonly',
        test: 'readonly',
        expect: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        beforeAll: 'readonly',
        afterAll: 'readonly',
        vi: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },

  // ==========================================================================
  // API 级端到端用例（Node 直跑的 .mjs）
  // ==========================================================================
  // 用 .mjs 而非 .ts：这批用例要脱离 vitest 单独跑（需要一套真实栈），
  // 且不能进浏览器环境 —— 所以用 Node globals，不能用上面的 browser globals。
  {
    files: ['tests/e2e/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.es2021,
        // Node 18+ 的 Web 标准全局（globals.node 未全部覆盖）
        fetch: 'readonly',
        FormData: 'readonly',
        Blob: 'readonly',
      },
    },
  },

  // ==========================================================================
  // 构建配置（Node 环境）
  // ==========================================================================
  {
    files: ['*.config.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
)
