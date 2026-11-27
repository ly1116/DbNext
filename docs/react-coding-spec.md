# React 编码规约（DataRoost 项目落地版）

> 来源：阿里巴巴前端规约 `alibaba/f2e-spec` → React 编码规约（docs/coding/react.md）。
> 本项目自 2026-11-19 起，所有 React/TSX 代码**后续一律遵守本规约**，历史代码按强制级（mandatory）优先分批整改。
> 级别：`【强制】` mandatory 必须遵守；`【推荐】` recommended 尽量遵守；`【参考】` referenced 了解即可。
>
> 说明：本项目为 React + TypeScript 函数组件 + Hooks 体系，类组件相关条款（生命周期、this、PureComponent、createReactClass、findDOMNode 等）仅作了解，实际开发不使用类组件。

---

## 1 编码风格

### 1.1 缩进
- **【强制】** JSX 使用 **2 个空格**缩进，不用 4 空格或 tab（对应 JS/HTML 规约一致风格）。

### 1.2 空格
- **【强制】** 自闭合标签斜线前有且仅有一个空格：`<Foo />`，禁止 `<Foo/>`、`<Foo  />`。
- **【强制】** JSX 行内属性之间仅有一个空格：`<App very cozy />`，禁止 `<App too  spacy />`。
- **【强制】** JSX 属性的大括号内部两侧无空格：`<Foo bar={baz} />`，禁止 `<Foo bar={ baz } />`。
- **【强制】** JSX 属性等号两边不加空格：`<Hello name={firstname} />`，禁止 `name = {firstname}`。

### 1.3 引号
- **【强制】** JSX 属性使用**双引号** `<Foo bar="bar" />`；其余 JS 字符串使用单引号（含内联样式对象的字符串值 `style={{ left: '20px' }}`）。

### 1.4 小括号
- **【强制】** 多行 JSX 必须用小括号包裹 `return (...)`；单行 JSX 无需包裹。

### 1.5 标签
- **【强制】** 无子元素的标签写成自闭合：`<Foo variant="stuff" />`。
- **【强制】** 标签属性发生换行时，每个属性独占一行；标签名与属性同行时不超过单行 100 字符。
- **【强制】** 属性有多行时，结束标签 `/>` 另起一行。
- **【强制】** 有子节点的组件/DOM 禁止使用 `dangerouslySetInnerHTML`。
- **【强制】** 空 DOM 元素（`img`/`br`/`hr`/`input` 等）不能有子节点。
- **【推荐】** 尽量不用 `dangerouslySetInnerHTML` 等危险属性。
- **【强制】** JSX 文本节点不要写注释字符串（`//` 或 `/* */`），用 `{/* ... */}`。
- **【强制】** 标签中禁止出现无意义字符 `> " } '`，用实体或表达式（如 `{'>'}`）。

---

## 2 语言特性

### 2.1 基本
- **【强制】** 不使用未声明的组件（先 import 再用，避免拼写错误）。
- **【强制】** 每个文件只包含一个 React 组件（可含多个函数组件辅助函数）。
- **【强制】** 函数组件中不使用 `this`。
- **【推荐】** 无内部状态/refs 的组件用函数组件（本项目一律函数组件）。
- **【强制】** 不使用 `React.createElement`（用 JSX）。

### 2.2 方法
- **【推荐】** 不在 JSX 属性中使用 `.bind()`（用箭头函数或类字段绑定）。
- **【强制】** 组件渲染方法必须有返回值。
- **【强制】** 不使用废弃 API / 废弃生命周期（`componentWillMount`、`componentWillReceiveProps`、`componentWillUpdate` 等）。
- **【强制】** 不使用 `findDOMNode`。
- **【强制】** 不使用 mixins。

### 2.3 Props
- **【强制】** prop 用小驼峰命名：`userName` / `phoneNumber`，禁止 `UserName` / `phone_number`。
- **【强制】** 声明的 prop 必须被使用（TS 类型同理，未用即删）。
- **【参考】** props/state 优先解构赋值：`function Foo({ id }) {...}`。
- **【强制】** prop 值为 `true` 时可省略值：`<Foo hidden />`。
- **【推荐】** prop 应有类型校验（本项目用 TypeScript 类型替代 PropTypes）。
- **【推荐】** 不用模糊类型 `any`/`array`/`object`（本项目用明确 TS 类型）。
- **【推荐】** 不用数组索引作为 map 生成元素的 `key`（用稳定 id；静态、不重排的列表可例外，但需稳定）。
- **【强制】** 禁止把 `children` 作为属性名传递，用标签嵌套。
- **【强制】** 禁止重复的 props 名。
- **【强制】** `style` 属性值必须是对象：`style={{ color: 'red' }}`，禁止 `style="color: red"`。
- **【推荐】** `target="_blank"` 必须搭配 `rel="noopener noreferrer"`。

### 2.4 State
- **【强制】** 更新 state 时不依赖旧的 `this.state`（函数组件用 `setX(prev => ...)`）。
- **【强制】** 声明的 state 必须被使用。

### 2.5 Refs
- **【强制】** 用 `useRef()` / ref 回调，不用字符串 ref。

---

## 3 命名
- **【强制】** 组件文件扩展名用 `.tsx` / `.ts`（本项目统一 `.tsx`）。
- **【强制】** 组件引用名用**大驼峰** `import ReservationCard from ...`；组件实例用小驼峰。

---

## 4 Hooks
- **【强制】** Hooks 只在最顶层调用，不在循环、条件、嵌套函数中调用。
- **【强制】** 自定义 Hook 命名以 `use` 开头、小驼峰：`useCustomHook`。
- **【强制】** Hooks 只在 React 函数组件或自定义 Hook 中调用。
- **【推荐】** `useEffect` 等声明全部依赖（exhaustive-deps）；确需省略时行尾注释 `// eslint-disable-line react-hooks/exhaustive-deps` 并说明原因。

---

## 5 无障碍（推荐级为主）
- **【推荐】** `img` 含 `alt`（装饰性图片用 `alt=""`）；`alt` 不含 "image/photo/picture"。
- **【推荐】** `<a>` 必须有可见内容；`target="_blank"` 搭配 `rel="noreferrer noopener"`。
- **【推荐】** 使用有效 ARIA 属性/role/值；不使用 `accessKey`、`<marquee>`/`<blink>`；`<iframe>` 有唯一 `title`。

---

## 落地约定（本项目）
1. 新增/修改 TSX 一律先对照本规约，尤其强制级。
2. 历史代码整改以强制级为最高优先级，分批进行，每批 `tsc --noEmit` 验证。
3. `noUnusedLocals`/`noUnusedParameters` 由 `tsconfig.json` 保障，对应"声明必须被使用"。
4. 暂不接入 `eslint-config-ali`（不引入新依赖），靠本规约 + 人工遵守；后续如需自动卡口再评估。
