/**
 * build.mjs — 静态博客构建脚本（复刻 AtWill 风格站点结构）
 * 读取 content/posts/*.md（带 frontmatter），生成与原站同构的页面：
 * 首页 feed（分页）、文章页、归档、分类、标签、关于、搜索索引。
 * 无 API 后端：点赞/浏览量显示 0，评论相关 UI 不生成。
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, relative, resolve, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { marked } from '../vendor/marked.esm.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const CONTENT_DIR = join(ROOT, 'content');
const POSTS_DIR = join(CONTENT_DIR, 'posts');
const ASSETS_SRC = join(ROOT, 'static');
const DIST = join(ROOT, 'dist');
const PAGE_SIZE = 10;

// ---------- 配置 ----------
const site = JSON.parse(readFileSync(join(ROOT, 'site.config.json'), 'utf-8')).site;
// 环境变量覆盖：让同一份源码既能发布到 GitHub Pages（base=/Blog），
// 也能发布到自有域名根路径（base=/）。SITE_BASE=__root__ 表示空字符串（根路径）。
if (process.env.SITE_URL) site.url = process.env.SITE_URL;
if (process.env.SITE_BASE !== undefined) {
  site.base = process.env.SITE_BASE === '__root__' ? '' : process.env.SITE_BASE;
}
const SITE_URL = site.url.replace(/\/+$/, '');
const BASE = (site.base || '').replace(/\/+$/, '');
// 历史遗留前缀：早期用 Pages 版 Portal 发帖时，正文里的图片被写成 /Blog/assets/...；
// 迁到自有域名根路径后该前缀会 404，所以解析正文路径时统一剥掉（与当前 BASE 无关）。
const LEGACY_BASE = '/Blog';
const stripBase = (path) => {
  let p = String(path == null ? '' : path);
  if (BASE && p.startsWith(BASE + '/')) p = p.slice(BASE.length);
  else if (p.startsWith(LEGACY_BASE + '/')) p = p.slice(LEGACY_BASE.length);
  return p;
};
const withBase = (path) => {
  if (typeof path !== 'string' || !path.startsWith('/')) return path || '';
  // 已含 base 前缀则不再叠加（幂等），避免 /Blog/Blog/
  if (BASE && path.startsWith(BASE + '/')) return path;
  return BASE + path;
};
// 站点固定按北京时间（Asia/Shanghai）展示日期。
// 构建机可能是 UTC：直接 getFullYear()/getHours() 会整体差 8 小时，
// 出现「创建 2026-10-21 04:00」（应为 12:00）这类偏差，凌晨发布还会把日期算到前一天。
const BJ_TZ = 'Asia/Shanghai';
const bjDayFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: BJ_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const bjFullFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: BJ_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const bjDay = (d) => (d && !isNaN(d.getTime()) ? bjDayFmt.format(d) : '');
const bjFull = (d) => (d && !isNaN(d.getTime()) ? bjFullFmt.format(d) : '');

// 搜索索引文件名带内容哈希：内容一变文件名就变，Service Worker / 浏览器缓存都拿不到旧索引
let EXSEARCH_HASH = 'search-index';
// 构建版本指纹：写入每个页面 meta 和 version.json，PWA 用它检测"有新部署"后自动刷新。
// 用「内容哈希」而不是时间戳：同一份内容重复构建得到同一个版本号，
// 只有正文/配置/脚本真的改了才会变 —— 否则每次部署都会让正在阅读的标签页自动刷新并跳回顶部。
function computeBuildVersion() {
  const hash = createHash('sha1');
  const files = [];
  const collect = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) collect(p);
      else if (/\.(md|json|css|js|mjs)$/i.test(entry.name)) files.push(p);
    }
  };
  collect(CONTENT_DIR);
  collect(join(ASSETS_SRC, 'assets', 'js'));
  for (const extra of ['site.config.json', 'scripts/build.mjs', 'static/assets/main.css', 'static/assets/custom.css']) {
    const p = join(ROOT, extra);
    if (existsSync(p)) files.push(p);
  }
  for (const file of [...new Set(files)].sort()) {
    hash.update(relative(ROOT, file).split('\\').join('/'));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}
const BUILD_VERSION = computeBuildVersion();

// ---------- 资源版本指纹（内容哈希） ----------
// 加在页面 JS/CSS 的 URL 后面（?v=...）。按"文件内容"计算哈希：
// 只有内容变了的文件 URL 才变化 → Service Worker 只失效真的变了的缓存，
// 未变动的资源部署后保持 URL 不变，访客无需重复下载（旧方案是每次部署全站失效）。
function hashContent(content) {
  return createHash('sha1').update(content).digest('hex').slice(0, 8);
}
function hashAssetFile(relPath) {
  // relPath 相对于 static/（如 assets/js/layout.js）；hash 源文件内容，与 dist 一致
  try {
    return 'v' + hashContent(readFileSync(join(ASSETS_SRC, relPath), 'utf-8'));
  } catch (_) {
    return 'v0';
  }
}
// 图片指纹：正文/相册里的图片 URL 带内容哈希（与 JS/CSS 的 ?v= 同一机制）。
// 图片被重新压缩/替换后哈希变化 → URL 变 → SW cache-first 缓存自动换新，旧缓存作废不误用。
// distPath 形如 /Blog/assets/img/gallery/x.jpg（withBase 之后），据此反推 static/ 源文件。
function imgFingerprint(distPath) {
  let rel = String(distPath || '');
  if (BASE && rel.startsWith(BASE + '/')) rel = rel.slice(BASE.length);
  rel = rel.replace(/^\/+/, '');
  const abs = join(ASSETS_SRC, rel);
  try {
    return '?v=' + hashContent(readFileSync(abs)); // 二进制 Buffer 直接哈希
  } catch (_) {
    return '';
  }
}

// 双链图片解析错误收集：全部页面写完后统一报错并中止构建（防止 ![[...]] 原样上线）
const buildErrors = [];
// 非致命告警：单张图解析不了只提示、不中断整站构建（历史上一条坏说说曾让整站发不出去）
const buildWarnings = [];

// 客户端 bug 会写出 ![image](undefined) 这种「字面量 undefined」引用，直接丢弃这张图并提示
const DEGENERATE_IMG_REFS = new Set(['undefined', 'null', 'none', 'nan', 'false', 'true']);

// ---------- 旧地址跳转（改 slug 后保持旧链接可用） ----------
// key = 旧 slug，value = 新 slug；构建会为旧地址生成一个自动跳转页
const REDIRECTS = {
  '2026-10-01 ——《当你沉睡时》': '2026.10.01 ——《当你沉睡时》',
};

// ---------- frontmatter 解析（极简 YAML 子集） ----------
function parseFrontmatter(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: md || '' };
  const data = {};
  let currentKey = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (/^[a-zA-Z_-]+:\s*/.test(line)) {
      const idx = line.indexOf(':');
      currentKey = line.slice(0, idx).trim();
      let val = line.slice(idx + 1).trim();
      if (/^\[.*\]$/.test(val)) {
        val = val.slice(1, -1).split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
      } else {
        val = val.replace(/^['"]|['"]$/g, '');
      }
      data[currentKey] = val;
    } else if (currentKey && Array.isArray(data[currentKey]) && line.trim().startsWith('- ')) {
      data[currentKey].push(line.trim().slice(2).trim());
    } else if (currentKey && typeof data[currentKey] === 'string') {
      const trimmed = line.trim();
      if (trimmed) data[currentKey] += ' ' + trimmed;
    }
  }
  const body = m[0] ? md.slice(m[0].length).replace(/^\r?\n/, '') : '';
  return { data, body };
}

// ---------- Markdown 渲染（图片 → pswp-item 结构，带真实尺寸） ----------
marked.setOptions({ gfm: true, breaks: true }); // 单换行也换行（说说/朋友圈式书写习惯）
const renderer = new marked.Renderer();
// marked v15 的 image 渲染器只接收一个 token 对象（含 href/title/text 字段）
renderer.image = (token) => {
  // 先归一化：正文里可能残留历史 /Blog/ 前缀（见 stripBase），剥掉后交给下游各 helper
  const href = stripBase((token && token.href) || '');
  const text = (token && token.text) || '';
  // Obsidian 尺寸语法：resolveObsidianEmbeds 会把 ![[img|500]] / ![[img|500x300]]
  // 写进 markdown 图片的 title（"sz:500" / "sz:500x300"），这里读出来用于限制宽度。
  const szm = /^sz:(\d+)(?:x(\d+))?$/.exec(String((token && token.title) || '').trim());
  const widthPx = szm ? (parseInt(szm[1], 10) || 0) : 0;
  const heightPx = szm && szm[2] ? (parseInt(szm[2], 10) || 0) : 0;
  const dim = imageSize(href);
  const sizeAttrs = dim
    ? ` data-pswp-width="${dim.width}" data-pswp-height="${dim.height}"`
    : '';
  const flex = dim ? Math.round((dim.width / dim.height) * 10000) / 100 : 50;
  // 真实宽高比放在 <img> 上：width:100% + aspect-ratio → 图片高度确定（宽/比例），
  // photoset 并排时行高由图片比例撑开，横图完整显示、不被 cover 裁剪。
  // 不放 figure 上，避免 flex stretch 与百分比高度的循环解析（浏览器对 sizes=auto 图片的行高怪癖）。
  let imgStyle = dim ? `aspect-ratio: ${dim.width} / ${dim.height}` : '';
  if (widthPx) {
    imgStyle += `; width: ${widthPx}px; max-width: 100%;`;
    imgStyle += heightPx ? ` height: ${heightPx}px;` : ' height: auto;';
  }
  const imgRatioAttr = imgStyle ? ` style="${imgStyle}"` : '';
  // 同时补 width/height 属性：浏览器在图片下载前即可按属性算出占位高度，
  // 慢网下不再出现「先塌成 0 高、图到了再撑开」的整页跳动（CLS）。
  const dimAttrs = dim ? ` width="${dim.width}" height="${dim.height}"` : '';
  // 实况图：图片旁有同名视频 → 标记 live-photo 并内嵌 <video> 盖层（单次播放，不循环）
  const live = liveVideoFor(href);
  const liveClass = live ? ' live-photo' : '';
  const avc = liveVideoAvcFor(href); // 桌面端 H.264 兼容版
  const avcAttr = avc ? ` data-avc-src="${avc}"` : '';
  const videoTag = live
    ? `<video class="live-photo-video" src="${live}" playsinline preload="none" aria-hidden="true"></video>`
    : '';
  // 缩略图（480px）优先加载，原图作为大屏/放大时的候选；灯箱仍用 src（原图）
  const thumb = imageThumbFor(href);
  const fullSrc = withBase(href) + imgFingerprint(withBase(href));
  const srcsetAttr = thumb
    ? ` srcset="${withBase(thumb)} 480w, ${fullSrc} ${dim ? dim.width : 1024}w" sizes="auto"`
    : '';
  const figWidthStyle = widthPx ? `; max-width: ${widthPx}px` : '';
  return `<figure class="pswp-item${liveClass}"${avcAttr} style="flex: ${flex}${figWidthStyle}"${sizeAttrs}><img loading="lazy" decoding="async"${dimAttrs}${imgRatioAttr}${srcsetAttr} referrerpolicy="no-referrer" src="${fullSrc}" alt="${escapeHtml(text)}" />${videoTag}</figure>`;
};

// ---------- 自定义行内标记：((补充说明)) → 灰色小字 ----------
// 语法迁移自 Eyu.at（那边由 Hugo 的 layouts/partials/obsidian/expand.html:95 做同样的替换）：
//   ((补充说明))  →  <small>(补充说明)</small>
// 用途：正文里的旁白、吐槽、名词解释；页面上比正文小一档且颜色更淡，
// 样式见 static/assets/main.css 的「行内小字注释」。
// 规则与 Eyu.at 保持一致：同一行内、内容不能再套 ASCII 圆括号（全角括号可以）。
// 渲染时会把标记两侧的半角空格一起收掉，所以 `正文 ((注释)) 后文` 与 `正文((注释))后文` 效果相同。
const INLINE_MARK_L = '\uE000';
const INLINE_MARK_R = '\uE001';
function resolveInlineMarks(html) {
  if (!html.includes('((') && !html.includes('==')) return html; // 没写这些语法就原样返回，零开销
  // 先整体保护 <pre>/<code>：教程/代码块里演示的 ((…)) 必须原样显示，不能被替换
  const blocks = [];
  let out = html.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>/g, (blk) => {
    const tok = INLINE_MARK_L + blocks.length + INLINE_MARK_R;
    blocks.push(blk);
    return tok;
  });
  // 注释要贴住前文才像注释：连同两侧的半角空格一起吃掉（Eyu.at 的正文也是直接紧贴写的）。
  // 只吃空格/制表符，不吃换行，避免把段落之间、<br> 前后的结构改掉。
  out = out.replace(/[ \t]*\(\(([^()\n]*?)\)\)[ \t]*/g, (whole, inner) => `<small>(${inner.trim()})</small>`);
  // Obsidian 的高亮 ==文字== → <mark>，可以和加粗/斜体/小字注释叠用：**==重点==**
  // 规则同 Obsidian：开标记后不能紧跟空白、闭标记前不能是空白、内容不跨行也不含 =，
  // 这样「这里只有一个 == 开头」和「a == b」都不会被误当成高亮。
  out = out.replace(/==(?=\S)([^=\n]*?\S)==/g, (whole, inner) => `<mark>${inner}</mark>`);
  // 还原被保护的代码区间（用 split/join，避免替换串里的 $ 被当成特殊符号）
  for (let i = 0; i < blocks.length; i++) out = out.split(INLINE_MARK_L + i + INLINE_MARK_R).join(blocks[i]);
  return out;
}

// ---------- Obsidian 提示块 / 折叠块：> [!note] 标题 ----------
// Obsidian 的 callout 语法，marked 不认识，会渲染成普通引用块 + 字面量「[!note]」。
// 这里在交给 marked 之前就换成 <details>：
//   · 默认展开；`> [!note]- 标题` 默认收起（与 Obsidian 一致），`+` 明确展开
//   · 标题省略时用类型名兜底（note → 笔记）；未知类型按 note 处理，绝不吞内容
//   · 内部内容仍走同一套 Markdown 渲染，所以里面可以放引用、图片、iframe、代码块
const CALLOUT_TYPES = {
  note:      { label: '笔记', icon: 'fa-solid fa-pencil',               color: 'var(--accent)' },
  info:      { label: '信息', icon: 'fa-solid fa-circle-info',          color: 'var(--accent)' },
  tip:       { label: '提示', icon: 'fa-solid fa-lightbulb',            color: '#12a594' },
  hint:      { label: '提示', icon: 'fa-solid fa-lightbulb',            color: '#12a594' },
  success:   { label: '成功', icon: 'fa-solid fa-circle-check',         color: '#1a9e5c' },
  check:     { label: '完成', icon: 'fa-solid fa-circle-check',         color: '#1a9e5c' },
  done:      { label: '完成', icon: 'fa-solid fa-circle-check',         color: '#1a9e5c' },
  question:  { label: '疑问', icon: 'fa-solid fa-circle-question',      color: '#8b6cff' },
  help:      { label: '疑问', icon: 'fa-solid fa-circle-question',      color: '#8b6cff' },
  faq:       { label: '疑问', icon: 'fa-solid fa-circle-question',      color: '#8b6cff' },
  warning:   { label: '注意', icon: 'fa-solid fa-triangle-exclamation', color: '#d99400' },
  caution:   { label: '注意', icon: 'fa-solid fa-triangle-exclamation', color: '#d99400' },
  attention: { label: '注意', icon: 'fa-solid fa-triangle-exclamation', color: '#d99400' },
  important: { label: '重点', icon: 'fa-solid fa-circle-exclamation',   color: '#d99400' },
  danger:    { label: '危险', icon: 'fa-solid fa-fire',                 color: '#dc3f3f' },
  error:     { label: '错误', icon: 'fa-solid fa-circle-xmark',         color: '#dc3f3f' },
  failure:   { label: '失败', icon: 'fa-solid fa-xmark',                color: '#dc3f3f' },
  fail:      { label: '失败', icon: 'fa-solid fa-xmark',                color: '#dc3f3f' },
  missing:   { label: '缺失', icon: 'fa-solid fa-xmark',                color: '#dc3f3f' },
  bug:       { label: 'Bug',  icon: 'fa-solid fa-bug',                  color: '#dc3f3f' },
  todo:      { label: '待办', icon: 'fa-solid fa-list-check',           color: 'var(--accent)' },
  quote:     { label: '引用', icon: 'fa-solid fa-quote-left',           color: '#7a7570' },
  cite:      { label: '引用', icon: 'fa-solid fa-quote-left',           color: '#7a7570' },
  abstract:  { label: '摘要', icon: 'fa-solid fa-clipboard-list',       color: 'var(--accent)' },
  summary:   { label: '摘要', icon: 'fa-solid fa-clipboard-list',       color: 'var(--accent)' },
  tldr:      { label: '摘要', icon: 'fa-solid fa-clipboard-list',       color: 'var(--accent)' },
  example:   { label: '示例', icon: 'fa-solid fa-list-ul',              color: '#8b6cff' },
};

function convertCallouts(md, depth) {
  if (!md.includes('[!')) return md; // 没写这个语法就原样返回，零开销
  const lines = md.split('\n');
  const out = [];
  let fence = null; // 记录当前是否在 ``` / ~~~ 代码块里，代码块里不转换
  for (let i = 0; i < lines.length; i++) {
    const fenceMark = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      if (fenceMark && fenceMark[1][0] === fence.ch && fenceMark[1].length >= fence.len) fence = null;
      out.push(lines[i]);
      continue;
    }
    if (fenceMark) {
      fence = { ch: fenceMark[1][0], len: fenceMark[1].length };
      out.push(lines[i]);
      continue;
    }
    const m = /^\s*>\s*\[!([A-Za-z]+)\]([+-]?)[ \t]*(.*)$/.exec(lines[i]);
    if (!m) { out.push(lines[i]); continue; }
    const type = m[1].toLowerCase();
    const fold = m[2];
    const titleRaw = m[3].trim();
    // 收集后续引用行作为正文（与 Obsidian 一致：遇到非 `>` 开头的行就结束）
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (!/^\s*>/.test(lines[j])) break;
      body.push(lines[j].replace(/^\s*>\s?/, ''));
    }
    const info = CALLOUT_TYPES[type] || CALLOUT_TYPES.note;
    const title = titleRaw || info.label;
    const inner = body.join('\n').trim();
    const innerHtml = inner ? renderMarkdown(inner, depth + 1) : '';
    out.push('');
    out.push(
      `<details class="callout callout-${type}" style="--callout-color:${info.color}"${fold === '-' ? '' : ' open'}>` +
      // is-custom：标题是作者自己写的（保留原大小写）；否则是类型名兜底（样式里转成大写，跟主题一致）
      `<summary class="callout-title${titleRaw ? ' is-custom' : ''}"><i class="${info.icon}" aria-hidden="true"></i>` +
      `<span class="callout-title-text">${escapeHtml(title)}</span></summary>` +
      `<div class="callout-content">${innerHtml}</div></details>`
    );
    out.push('');
    i = j - 1;
  }
  return out.join('\n');
}

// ---------- 书影卡片墙：bookwall 代码块 ----------
// 语法（content/posts/*.md 正文里单独一段 fenced code block，围栏语言写 bookwall）：
//   <书名> | <NeoDB 链接> | <封面 URL> | <评分>
// 每行 4 列（半角 | 与全角 ｜ 都认，可用 \｜ 转义字面竖线）：评分可省略，空行忽略。
// 复刻 Eyu.at 年度回顾「书籍 / 影剧」的卡片墙：横向滚动 + 悬停淡入评分。
// 安全：文字一律 escapeHtml；链接 / 封面 URL 只接受 http(s)，其它协议不输出 href / style。
const BOOKWALL_TOKEN_L = '\uE240';
const BOOKWALL_TOKEN_R = '\uE241';

function isHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

// 写进 CSS url("…") 的值：先过 URL 解析，再百分号编码掉引号 / 括号 / 反斜杠 / 空白
function bookwallCssUrl(value) {
  const href = new URL(String(value)).href;
  return encodeURI(href).replace(/["'()\\\s]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

function bookwallItemHtml(line) {
  const cells = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && (line[i + 1] === '|' || line[i + 1] === '｜')) { cur += line[i + 1]; i++; continue; }
    if (ch === '|' || ch === '｜') { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  const name = cells[0] || '';
  if (!name) return '';
  const link = cells[1] || '';
  const cover = cells[2] || '';
  const score = cells[3] || '';
  const safeLink = isHttpUrl(link) ? link : '';
  const safeCover = isHttpUrl(cover) ? cover : '';
  const titleText = escapeHtml(name);
  const anchor = safeLink
    ? '<a href="' + escapeHtml(safeLink) + '" target="_blank" rel="noopener noreferrer" title="' + titleText + '">' + titleText + '</a>'
    : '<span title="' + titleText + '">' + titleText + '</span>';
  const coverStyle = safeCover ? ' style="background-image:url(&quot;' + escapeHtml(bookwallCssUrl(safeCover)) + '&quot;)"' : '';
  const caption = score ? '<figcaption>' + escapeHtml(score) + '</figcaption>' : '';
  return '<div class="bookwall-item"><div class="bookwall-cover"' + coverStyle + '></div>' + caption + '<div class="bookwall-title">' + anchor + '</div></div>';
}

function bookwallHtml(content) {
  const items = content.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean).map(bookwallItemHtml).filter(Boolean);
  if (!items.length) return '';
  return '<div class="bookwall"><div class="bookwall-scroll">' + items.join('') + '</div></div>';
}

// 把 bookwall 围栏代码块换成占位符（marked 会包成 <p>占位符</p>），解析后整段换回卡片墙 HTML。
// 其它代码块里的 bookwall 示例文字不转换（和 convertCallouts 一样跟踪围栏状态）。
function extractBookwalls(md) {
  if (!/bookwall/i.test(md)) return { md, blocks: [] };
  const lines = md.split('\n');
  const out = [];
  const blocks = [];
  let fence = null; // 其它代码块的围栏
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len && !fm[2].trim()) fence = null;
      out.push(line);
      continue;
    }
    if (!fm) { out.push(line); continue; }
    if (fm[2].trim().toLowerCase() !== 'bookwall') {
      fence = { ch: fm[1][0], len: fm[1].length };
      out.push(line);
      continue;
    }
    let j = i + 1;
    for (; j < lines.length; j++) {
      const cm = /^ {0,3}(\x60{3,}|~{3,})[ \t]*$/.exec(lines[j]);
      if (cm && cm[1][0] === fm[1][0] && cm[1].length >= fm[1].length) break;
    }
    const html = bookwallHtml(lines.slice(i + 1, j).join('\n'));
    if (html) {
      blocks.push(html);
      out.push('');
      out.push(BOOKWALL_TOKEN_L + (blocks.length - 1) + BOOKWALL_TOKEN_R);
      out.push('');
    } else {
      // 空块 / 全是无效行：原样保留成普通代码块，不丢内容
      for (let k = i; k <= Math.min(j, lines.length - 1); k++) out.push(lines[k]);
    }
    i = j;
  }
  return { md: out.join('\n'), blocks };
}

// ---------- 行级 <center> 写法 ----------
// 作者习惯写：
//   <center>
//   第一行<center>
//   第二行
//   </center>
// 语义是「块内每一行各自居中，遇到 </center> 结束」。
// 但浏览器把未闭合的 <center> 当块级标签一直嵌套，会让后面所有内容都被居中，
// 所以渲染前把每行规范成独立的 <center>…</center>，遇到 </center> 就闭合。
function normalizeCenterLines(md) {
  if (!/<center\b|<\/center\s*>/i.test(md)) return md; // 没有 center 标签直接返回
  const lines = md.split('\n');
  const out = [];
  let inCenter = false;
  let fence = ''; // 代码围栏标记（``` / ~~~），围栏内原样输出
  const tagRe = /<center\b[^>]*>|<\/center\s*>/gi;
  for (const line of lines) {
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm) {
      if (!fence) fence = fm[1][0];
      else if (fm[1][0] === fence) fence = '';
      out.push(line);
      continue;
    }
    if (fence) { out.push(line); continue; }
    const hasTag = /<center\b|<\/center\s*>/i.test(line);
    if (!inCenter && !hasTag) { out.push(line); continue; }
    if (!line.trim()) { out.push(line); continue; } // 空行保留，不改变状态
    const content = line.replace(/<center\b[^>]*>/gi, '').replace(/<\/center\s*>/gi, '').trim();
    if (content) out.push(`<center>${content}</center>`);
    // 按标签出现顺序更新状态：最后一个标签决定这一行结束后是否仍在居中区
    let m;
    tagRe.lastIndex = 0;
    while ((m = tagRe.exec(line))) inCenter = m[0][1] !== '/';
  }
  return out.join('\n');
}

function renderMarkdown(md, depth = 0) {
  // 书影卡片墙 bookwall 围栏先换成占位符（marked 解析完再换回卡片 HTML）
  const bw = extractBookwalls(md);
  // 先把 Obsidian 的 > [!note] 折叠块换成 <details>，否则 marked 会输出字面量引用块
  let source = depth < 4 ? convertCallouts(bw.md, depth) : bw.md;
  // 「假空行」：只有空格 / Tab 的行，marked 不认作空行，会把作者用空行隔开的多条引用并成一个块
  // （`>甲` / 一个 Tab / `>乙` 会渲染成 <blockquote><p>甲</p><p>乙</p></blockquote>）。
  // 统一清成真空行，引用/段落才按作者写的空行分开；代码块里被清掉也只是空行，无副作用。
  source = source.replace(/^[ \t]+(?=\r?$)/gm, '');
  // 行级 <center> 写法：块内每行各自居中，遇到 </center> 结束（避免未闭合标签一路嵌套）
  source = normalizeCenterLines(source);
  let html = marked.parse(source, { renderer });
  // 音乐卡片：{{music <链接>}} → 官方外链播放器 iframe
  // 先处理独立成段（<p>{{music …}}</p>），再处理行内残余
  html = html.replace(/<p>\{\{\s*music\s+([^}]+?)\s*\}\}<\/p>/gi, (m, url) => musicCardHtml(url.trim()) || m);
  html = html.replace(/\{\{\s*music\s+([^}]+?)\s*\}\}/gi, (m, url) => musicCardHtml(url.trim()) || m);
  // 行内小字注释最后做（此时正文已是 HTML，代码块已被保护）
  html = resolveInlineMarks(html);
  // 把占位符整段换回卡片墙 HTML（连着 <p> 一起换，否则会留下一层非法嵌套）
  if (bw.blocks.length) {
    html = html.replace(new RegExp('<p>\\s*' + BOOKWALL_TOKEN_L + '(\\d+)' + BOOKWALL_TOKEN_R + '\\s*</p>', 'g'), (m, i) => bw.blocks[Number(i)] || m);
  }
  return html;
}

// ---------- 音乐卡片（{{music <链接>}} → 官方外链播放器 iframe + 跳转原平台） ----------
// 网易云：https://music.163.com/#/song?id=xxx 或 https://y.music.163.com/m/song?id=xxx
// QQ音乐：https://i.y.qq.com/v8/playsong.html?songid=xxx（QQ App 分享长链）
// 纯数字也可直接当 QQ songid 用。
// 版权限制说明：非 VIP 歌曲两家都能完整播放；VIP 歌曲 QQ 仅约 60 秒试听、网易云完全不可播。
// 因此卡片附一个「去原平台」链接，访问者可一键跳转完整收听。
function musicCardHtml(link) {
  link = String(link || '').trim();
  let src = '';       // 外链播放器 iframe 地址
  let target = '';    // 原平台歌曲页（试听受限时的兜底出口）
  let platform = '';  // 链接文案里的平台名
  if (/music\.163\.com/.test(link)) {
    const m = /[?&]id=(\d+)/.exec(link);
    if (m) {
      src = `https://music.163.com/outchain/player?type=2&id=${m[1]}&auto=0&height=66`;
      target = `https://music.163.com/#/song?id=${m[1]}`;
      platform = '网易云音乐';
    }
  } else if (/y\.qq\.com/.test(link)) {
    const m = /[?&]songid=(\d+)/.exec(link);
    if (m) {
      src = `https://i.y.qq.com/n2/m/outchain/player/index.html?songid=${m[1]}&songtype=0`;
      target = `https://i.y.qq.com/v8/playsong.html?songid=${m[1]}`;
      platform = 'QQ音乐';
    }
  } else if (/^\d+$/.test(link)) {
    src = `https://i.y.qq.com/n2/m/outchain/player/index.html?songid=${link}&songtype=0`;
    target = `https://i.y.qq.com/v8/playsong.html?songid=${link}`;
    platform = 'QQ音乐';
  }
  if (!src) return '';
  const jump = target
    ? `<a class="music-player__link" href="${escapeHtml(target)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i>在${platform}打开</a>`
    : '';
  return `<div class="music-player"><div class="music-player__embed"><iframe src="${escapeHtml(src)}" title="音乐播放器" loading="lazy" frameborder="0" allow="autoplay"></iframe></div>${jump}</div>`;
}

// 摘要 / meta description 里把行内标记还原成纯文字：((注释)) 去一层括号、==高亮== 去标记
function cleanInlineMarkers(text) {
  return String(text)
    .replace(/[ \t]*\(\(([^()\n]*?)\)\)[ \t]*/g, '($1)')
    .replace(/==(?=\S)([^=\n]*?\S)==/g, '$1')
;
}

// 摘要 / 字数统计用：把 bookwall 代码块整段去掉（正文会渲染成卡片，不参与纯文字摘要）
function stripBookwallBlocks(text) {
  return String(text).replace(/^[ \t]{0,3}(?:\x60{3,}|~{3,})[ \t]*bookwall[^\n]*\n[\s\S]*?^[ \t]{0,3}(?:\x60{3,}|~{3,})[ \t]*$/gim, ' ');
}
function excerptFrom(text, len = 120) {
  const plain = stripBookwallBlocks(text)
    // 摘要里的 ((补充说明)) 去掉一层括号、收掉两侧空格，和正文渲染后的样子一致
    .replace(/[ \t]*\(\(([^()\n]*?)\)\)[ \t]*/g, '($1)')
    .replace(/==(?=\S)([^=\n]*?\S)==/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[#>*`~\-\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > len ? plain.slice(0, len) + '…' : plain;
}

// ---------- memo 折叠：正文字数超过阈值时，首页 feed 默认折叠 ----------
// 只统计「正文文字」：图片引用（![[…]] / ![](…)）、链接地址、HTML 标签、Markdown 标记符
// 和空白都不算字数，所以配图再多也不会把一条短说说误判成长文。
const MEMO_FOLD_THRESHOLD = 150;
function memoTextLength(md) {
  const plain = stripBookwallBlocks(md)
    .replace(/!\[\[[^\]]*?\]\]/g, '')                 // 双链图片 ![[图.webp]]
    .replace(/!\[[^\]]*?\]\([^)]*?\)/g, '')           // 标准图片 ![](图.webp)
    .replace(/\[([^\]]*?)\]\([^)]*?\)/g, '$1')        // 链接只算文字，URL 不算
    .replace(/<[^>]*>/g, '')                          // HTML 标签
    .replace(/[`*_~]/g, '')                           // 强调 / 代码标记符
    .replace(/\s+/g, '');                             // 空白、换行
  return Array.from(plain).length;                    // 按字符数计（emoji 记 1）
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------- 图片尺寸读取（PNG/JPEG/GIF/WebP 头解析，用于 pswp flex 计算） ----------
function imageSize(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  let p = relPath.trim();
  if (/^(https?:|data:)/.test(p)) return null;
  if (BASE && p.startsWith(BASE + '/')) p = p.slice(BASE.length); // 去掉 /Blog 前缀
  p = p.replace(/^\/+/, '');
  const candidates = [
    join(ASSETS_SRC, p),                                    // assets/img/<slug>/<file>
    join(ASSETS_SRC, 'assets', 'img', p),                   // 裸文件名
    join(ASSETS_SRC, 'assets', 'img', p.replace(/^assets\/img\//, '')),
  ];
  let buf = null;
  for (const abs of candidates) {
    try { buf = readFileSync(abs); break; } catch (_) { /* 试下一条 */ }
  }
  if (!buf || buf.length < 24) return null;
  try {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) { off++; continue; }
        const marker = buf[off + 1];
        if (marker === 0xd8 || marker === 0xd9) { off += 2; continue; }
        const len = buf.readUInt16BE(off + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5) };
        }
        off += 2 + len;
      }
      return null;
    }
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const fmt = buf.toString('ascii', 12, 16);
      if (fmt === 'VP8X') {
        return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      }
      if (fmt === 'VP8 ' || fmt === 'VP8L') {
        const w = buf.readUInt16LE(26) & 0x3fff;
        const h = buf.readUInt16LE(28) & 0x3fff;
        return { width: w, height: h };
      }
      return null;
    }
  } catch (_) {
    return null;
  }
  return null;
}

// 实况图（Live Photo）：图片旁存在同名视频即视为实况图。
// 优先 .avc.mp4（H.264 兼容版，仓库只提交这一份；原 HEVC 原片不提交，avc 即播放源）
const LIVE_VIDEO_CANDIDATES = ['.avc.mp4', '.mp4', '.webm'];
function liveVideoFor(relPath) {
  if (typeof relPath !== 'string' || !relPath) return '';
  let p = relPath.trim();
  if (/^(https?:|data:)/.test(p)) return '';
  if (BASE && p.startsWith(BASE + '/')) p = p.slice(BASE.length); // 去掉 /Blog 前缀
  p = p.replace(/^\/+/, '');
  const base = p.replace(/\.[a-z0-9]+$/i, ''); // 去掉图片扩展名，留同名前缀
  for (const ext of LIVE_VIDEO_CANDIDATES) {
    const cand = base + ext;
    const abs = join(ASSETS_SRC, cand); // static/assets/img/<slug>/<name>.avc.mp4
    try {
      if (statSync(abs).isFile()) return withBase('/' + cand);
    } catch (_) { /* 无此文件，试下一个扩展名 */ }
  }
  return '';
}

// H.264 兼容版：桌面 Chrome/Firefox 播不了 HEVC，转码一份 .avc.mp4 供灯箱回退
function liveVideoAvcFor(relPath) {
  if (typeof relPath !== 'string' || !relPath) return '';
  let p = relPath.trim();
  if (/^(https?:|data:)/.test(p)) return '';
  if (BASE && p.startsWith(BASE + '/')) p = p.slice(BASE.length);
  p = p.replace(/^\/+/, '');
  const base = p.replace(/\.[a-z0-9]+$/i, '');
  const abs = join(ASSETS_SRC, base + '.avc.mp4');
  try {
    if (statSync(abs).isFile()) return withBase('/' + base + '.avc.mp4');
  } catch (_) {}
  return '';
}

// 缩略图：主页/文章列表里图片显示宽度通常只有几百 px，
// 直接用 4MB 原图会让手机解码卡顿 → 优先加载 480px 缩略图（灯箱仍用原图）
function imageThumbFor(relPath) {
  if (typeof relPath !== 'string' || !relPath) return '';
  let p = relPath.trim();
  if (/^(https?:|data:)/.test(p)) return '';
  if (BASE && p.startsWith(BASE + '/')) p = p.slice(BASE.length);
  p = p.replace(/^\/+/, '');
  const base = p.replace(/\.[a-z0-9]+$/i, '');
  const abs = join(ASSETS_SRC, base + '.thumb.jpg');
  try {
    if (statSync(abs).isFile()) return withBase('/' + base + '.thumb.jpg') + imgFingerprint(withBase('/' + base + '.thumb.jpg'));
  } catch (_) {}
  return '';
}

// 构建时自动转码 H.264 兼容版：对每个实况 .mp4，若缺少 .avc.mp4 且环境有 ffmpeg
// （GitHub Actions 的 Ubuntu 自带），生成一份。桌面 Chrome/Firefox 用它播放。
function tryTranscodeLiveVideos() {
  const galleryDir = join(ASSETS_SRC, 'assets', 'img', 'gallery');
  let files;
  try {
    files = readdirSync(galleryDir);
  } catch (_) {
    return;
  }
  // 只处理「有原片 .mp4 但缺同名 .avc.mp4」的情况。
  // 仓库里原片（存档用）和 avc 版通常同时存在，那种情况无需转码，
  // 所以不能只筛「非 avc 的 mp4」——否则每次都会白探一次 ffmpeg。
  const pending = files.filter(f => {
    if (!/\.mp4$/i.test(f) || /\.avc\.mp4$/i.test(f)) return false;
    return !existsSync(join(galleryDir, f.replace(/\.mp4$/i, '') + '.avc.mp4'));
  });
  if (!pending.length) return;
  const probe = spawnSync('ffmpeg', ['-version'], { timeout: 5000, stdio: 'ignore' });
  if (probe.error) {
    console.log('实况视频：未找到 ffmpeg，跳过 H.264 兼容版转码（本地预览不受影响）');
    return;
  }
  if (probe.status !== 0) return;
  let made = 0;
  for (const name of pending) {
    const base = name.replace(/\.mp4$/i, '');
    const out = join(galleryDir, base + '.avc.mp4');
    if (existsSync(out)) continue; // 已有兼容版
    const r = spawnSync('ffmpeg', [
      '-y', '-i', join(galleryDir, name),
      '-vf', "scale='min(1280,iw)':-2", // 压到 1280px 宽，体积更小、国内网络加载更快
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart',
      out,
    ], { timeout: 180000, stdio: 'ignore' });
    if (r.status === 0) {
      made++;
      console.log(`  ↦ 实况 H.264 兼容版: ${base}.avc.mp4`);
    }
  }
  if (made) console.log(`实况视频：已转码 ${made} 个 H.264 兼容版（桌面端播放用）`);
}

// 构建时生成 480px 缩略图：主页/文章里的图片显示宽度只有几百 px，
// 直接加载 4MB 原图会让手机解码卡顿。生成 .thumb.jpg 供 srcset 优先加载。
function tryMakeThumbnails() {
  const galleryDir = join(ASSETS_SRC, 'assets', 'img', 'gallery');
  let files;
  try {
    files = readdirSync(galleryDir);
  } catch (_) {
    return;
  }
  // 缩略图已随仓库提交：只处理"有图片缺 .thumb.jpg"的情况（CI 兜底用）。
  // 注意：.thumb.jpg 自身必须排除，否则会把已生成的缩略图当成"缺缩略图的图片"再生成一层。
  const pending = files.filter(name => {
    if (/\.thumb\.jpg$/i.test(name)) return false;
    if (!/\.(jpe?g|png|webp)$/i.test(name)) return false;
    const base = name.replace(/\.[a-z0-9]+$/i, '');
    return !existsSync(join(galleryDir, base + '.thumb.jpg'));
  });
  if (!pending.length) return;
  const probe = spawnSync('ffmpeg', ['-version'], { timeout: 5000, stdio: 'ignore' });
  if (probe.error || probe.status !== 0) {
    console.log('缩略图：未找到 ffmpeg，跳过（不影响构建）');
    return;
  }
  let made = 0;
  for (const name of pending) {
    const base = name.replace(/\.[a-z0-9]+$/i, '');
    const out = join(galleryDir, base + '.thumb.jpg');
    if (existsSync(out)) continue; // 已有缩略图
    const r = spawnSync('ffmpeg', [
      '-y', '-i', join(galleryDir, name),
      '-vf', "scale='min(480,iw)':-2",
      '-q:v', '7', '-frames:v', '1',
      out,
    ], { timeout: 60000, stdio: 'ignore' });
    if (r.status === 0) {
      made++;
      console.log(`  ↦ 缩略图: ${base}.thumb.jpg`);
    }
  }
  if (made) console.log(`图片：已生成 ${made} 个缩略图（小屏加载更快、手机不卡）`);
}

// 同一段落里连着写的图片 → 并排相框（Obsidian 里 ![[a]]![[b]]![[c]] 的语义）。
// perRow 控制「每行最多几张」，超过就按组均分成多行（如 5→3+2、6→3+3），避免图片被压得过窄。
//   · 文章页传 4：连写 4 张时整组并排一行（以前固定 3 张/行，第 4 张会换行、底下空一大块，已修正）。
//   · 说说页 / 首页 memo 用默认 3：保持微信式 3 列方图九宫格，不受本次改动影响。
function groupPhotos(figures, perRow = 3) {
  const per = Math.max(1, Math.floor(perRow) || 3);
  const n = figures.length;
  const rows = [];
  const rowCount = Math.max(1, Math.ceil(n / per));
  if (rowCount <= 1) {
    rows.push(figures.slice());
  } else {
    // 均分：各行张数尽量相等（多出来的 1 张给前面的行）
    const base = Math.floor(n / rowCount);
    let extra = n - base * rowCount;
    let idx = 0;
    for (let r = 0; r < rowCount; r++) {
      const take = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra--;
      rows.push(figures.slice(idx, idx + take));
      idx += take;
    }
  }
  // flex 按真实宽高比归一化到 100（横图占更宽、竖图占更窄，整行铺满不裁剪）
  for (const row of rows) {
    let total = 0;
    row.forEach(f => {
      const dim = imageSize(f.src || '');
      f.w = dim ? dim.width : null;
      f.h = dim ? dim.height : null;
      total += f.w && f.h ? (f.w / f.h) * 100 : 100;
    });
    row.forEach(f => {
      const raw = f.w && f.h ? (f.w / f.h) * 100 : 100;
      f.flex = Math.round((raw / total) * 10000) / 100;
    });
  }
  return rows;
}

// ---------- 连续图片（同一段落内只有图片）→ 并排相框（原站 photoset 结构） ----------
function figuresFromHtml(html) {
  return Array.from(html.matchAll(/<figure class="pswp-item[^"]*"[\s\S]*?<\/figure>/g))
    .map(m => {
      const fig = m[0];
      const srcMatch = fig.match(/src="([^"]+)"/);
      return { html: fig, src: srcMatch ? srcMatch[1] : '' };
    });
}

function photosetHtml(figures, perRow = 3) {
  return `<div class="photoset">${groupPhotos(figures, perRow).map(row =>
    `<div class="photos">${row.map(f => f.html.replace(/flex: [\d.]+/, `flex: ${f.flex}`)).join('')}</div>`
  ).join('')}</div>`;
}

// 把「段落里仅有图片」的块一律包成相框（含单张）。
// 为什么单张也要包：不包时单图是 <p><figure>…</figure></p>，figure 自身 margin 20px，
// 两张图各占一段就有 20px 的缝；而相框之间 CSS 只留 4px（.photoset + .photoset）。
// 于是同一篇文章里「并排的图」缝很小、「各占一段的图」缝很大，看起来不统一。
// 统一包成相框后，所有相邻图片的缝都是 4px；单张图在相框里仍占满整幅（flex 撑满一行）。
function wrapFigureRuns(html) {
  // 只合并同一段落内的连续 figure：figure 内容匹配加 (?:(?!</p>|<p>)[\s\S]) 禁止跨越段落边界，
  // 否则 [\s\S]*?</figure> 会回溯穿过文字段落，把前面单图段落整段吸进后面的相框（图位置错乱）。
  return html.replace(
    /<p>(?:\s|<br\s*\/?>)*(?:<figure class="pswp-item[^"]*"(?:(?!<\/p>|<p>)[\s\S])*?<\/figure>(?:\s|<br\s*\/?>)*){1,}<\/p>/g,
    (block) => photosetHtml(figuresFromHtml(block), 4)
  );
}

// 「图在前、文字在后」同处一个段落：作者在图下面直接接一行字（中间没有空行），
// marked 会渲染成 <p><figure>…</figure><br>文字</p>。但 <p> 里不能放 figure，
// 浏览器解析时会把 <p> 提前闭合，得到「空 <p> + figure + <br> + 裸文字 + 空 <p>」，
// 那个 <br> 在裸文字前多撑出一整行（行高 1.8 ≈ 29px），于是图和下面那段话之间
// 凭空多出一大段空白。这里把图拆出来单独成相框、文字包回 <p>，间距回到 16px。
function splitFigureParagraphs(html) {
  const re = /<p>((?:\s|<br\s*\/?>)*(?:<figure class="pswp-item[^"]*"(?:(?!<\/p>)[\s\S])*?<\/figure>(?:\s|<br\s*\/?>)*)+)([\s\S]*?)<\/p>/g;
  return html.replace(re, (block, figs, rest) => {
    const text = String(rest).replace(/^(?:\s|<br\s*\/?>)+/, '').trim();
    if (!text) return block; // 纯图段落交给 wrapFigureRuns
    return photosetHtml(figuresFromHtml(figs), 4) + '<p>' + text + '</p>';
  });
}

// ---------- memo 随机头像池 ----------
// 把头像图放进 static/assets/img/avatars/（命名任意），每条 memo 按 slug 稳定分配一张
let _avatarPool = null;
function avatarPool() {
  if (_avatarPool) return _avatarPool;
  _avatarPool = [];
  const dir = join(ASSETS_SRC, 'assets', 'img', 'avatars');
  try {
    for (const f of readdirSync(dir)) {
      if (/\.(jpe?g|png|webp|gif)$/i.test(f)) _avatarPool.push(withBase(`/assets/img/avatars/${f}`));
    }
  } catch (_) { /* 目录不存在则无随机头像 */ }
  return _avatarPool;
}

// slug 稳定哈希：同一 memo 永远同一头像；头像池变化时会重新洗牌
function memoAvatarHash(post) {
  const pool = avatarPool();
  if (!pool.length) return -1;
  let h = 0;
  for (const ch of post.slug) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % pool.length;
}

// 头像避重：按发布时间从早到晚排，每条 memo 的候选池排除「前两条 memo 实际用过的头像」。
// 为什么按时间顺序算：新发一条 memo 只需知道它前面两条用了什么，已发布的 memo 头像不会变。
// 池子不够时（张数 ≤ 避重数量）自动缩小避重数，保证至少不会和上一条相同。
const MEMO_AVATAR_AVOID = 2;
function assignMemoAvatars(posts) {
  const pool = avatarPool();
  if (!pool.length) return;
  const avoid = Math.min(MEMO_AVATAR_AVOID, Math.max(0, pool.length - 1));
  const recent = []; // 最近用过的头像，recent[0] = 上一条，recent[1] = 上上条
  for (let i = posts.length - 1; i >= 0; i--) { // posts 是新→旧，反向遍历 = 从早到晚
    const post = posts[i];
    if (post.type !== 'memo') continue;
    let used = post.avatar;
    if (!used) {
      const banned = new Set(recent);
      const start = memoAvatarHash(post);
      let pick = '';
      for (let step = 0; step < pool.length; step++) {
        const cand = pool[(start + step) % pool.length];
        if (!banned.has(cand)) { pick = cand; break; }
      }
      used = pick || pool[start];
      post.memoAvatar = used;
    }
    recent.unshift(used);
    if (recent.length > avoid) recent.length = avoid;
  }
}

// 取一条 memo 最终头像：手写 avatar 优先，其次避重分配结果，最后回退站点 logo
function memoAvatar(post) {
  if (post.avatar) return withBase(post.avatar);
  return post.memoAvatar || avatarPool()[0] || withBase(`/logo.png`);
}


// ---------- Obsidian 双链图片：![[name.png]] → 站点图片链接 ----------
// 图片放在 static/assets/img/<slug>/ 下（文件名与双链一致，扩展名可省略）
const IMG_EXTS = ['', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'];
function resolveObsidianEmbeds(body, slug) {
  if (!body.includes('![[')) return body; // 没有双链直接返回（避免为无图文章误报目录缺失）
  // 优先在文章自己的目录 static/assets/img/<slug>/ 找；找不到再回退到 gallery
  // （Portal 上传目录：正文里 ![[名字]] 直接引用 gallery 图是常见用法，两种都支持）
  const slugDir = join(ASSETS_SRC, 'assets', 'img', slug);
  const galleryDir = join(ASSETS_SRC, 'assets', 'img', 'gallery');
  let slugFiles = null;
  let galleryFiles = null;
  try { slugFiles = new Set(readdirSync(slugDir)); } catch (_) { /* 目录不存在：走 gallery 回退 */ }
  try { galleryFiles = new Set(readdirSync(galleryDir)); } catch (_) { /* gallery 也没有 */ }
  if (!slugFiles && !galleryFiles) {
    buildErrors.push(`双链图片目录不存在：static/assets/img/${slug}/（文章 slug=${slug}，正文里的 ![[...]] 会原样显示成文本）`);
    return body;
  }
  return body.replace(/!\[\[([^\]]+)\]\]/g, function (whole, name) {
    // Obsidian 双链尺寸语法：![[img|500]] 宽 500（高按比例）；![[img|500x300]] 宽高各 500/300；
    // 管道后若不是数字则当作 alt 文本。
    const rawName = name.trim();
    const bar = rawName.indexOf('|');
    const base = (bar >= 0 ? rawName.slice(0, bar) : rawName).trim();
    const sizeRaw = bar >= 0 ? rawName.slice(bar + 1).trim() : '';
    const szm = /^(\d+)(?:x(\d+))?$/.exec(sizeRaw);
    const altRaw = (!szm && sizeRaw) ? sizeRaw.replace(/[\[\]]/g, '') : '';
    const titlePart = szm ? ` "sz:${szm[1]}${szm[2] ? 'x' + szm[2] : ''}"` : '';
    const mdImg = (href) => `![${altRaw}](<${href}>${titlePart})`;
    const stem = base.replace(/\.[a-z0-9]+$/i, ''); // 双链带扩展名但文件被转成其他格式时，尝试替换扩展名
    const candidates = [base];
    for (const ext of IMG_EXTS) {
      candidates.push(base + ext, stem + ext);
    }
    for (const cand of candidates) {
      if (slugFiles && slugFiles.has(cand)) {
        // 路径含空格，用尖括号包裹（Markdown 标准的含空格目标写法）
        // 不在这里拼 ?v= 指纹：renderer.image 会对所有图片统一加指纹并读取尺寸/缩略图/实况视频，
        // 提前拼上指纹会导致后三者读取失败（URL 带查询串找不到文件）
        const href = withBase('/assets/img/' + slug + '/') + cand;
        return mdImg(href);
      }
    }
    for (const cand of candidates) {
      if (galleryFiles && galleryFiles.has(cand)) {
        const href = withBase('/assets/img/gallery/') + cand;
        return mdImg(href);
      }
    }
    buildErrors.push(`双链图片未找到：static/assets/img/${slug}/${name}（gallery 目录里也没有）`);
    return whole;
  });
}

// ---------- 正文裸文件名图片：![](名字.webp) → 在 static/assets/img/<slug>/ 中查找并补全路径 ----------
// （Obsidian 里把封面等图直接 ![[名字]] 改写成 markdown 后的常见形态）
function resolveBareImages(body, slug) {
  let files = null;    // 惰性读取：只有真遇到裸文件名引用才读目录
  let dirMissing = false;
  return body.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, function (whole, alt, ref) {
    if (DEGENERATE_IMG_REFS.has(ref.toLowerCase())) {
      buildWarnings.push(`${slug}：正文里有坏图片引用 ![${alt}](${ref})，已丢弃这张图`);
      return '';
    }
    if (ref.indexOf('/') >= 0 || ref.indexOf('http') === 0 || ref.indexOf('data:') === 0) return whole; // 已是路径/外链
    if (files === null && !dirMissing) {
      try {
        files = new Set(readdirSync(join(ASSETS_SRC, 'assets', 'img', slug)));
      } catch (_) {
        dirMissing = true;
        buildWarnings.push(`裸文件名图片目录不存在：static/assets/img/${slug}/（正文里的裸文件名图片无法补全路径，原样保留）`);
      }
    }
    if (files === null) return whole; // 目录不可用，保持原样（错误已记录）
    const stem = ref.replace(/\.[a-z0-9]+$/i, ''); // 扩展名不匹配时尝试替换（文件可能转过格式）
    const candidates = [ref];
    for (const ext of IMG_EXTS) {
      candidates.push(ref + ext, stem + ext);
    }
    for (const cand of candidates) {
      if (files.has(cand)) {
        // 同 resolveObsidianEmbeds：不提前拼指纹，交给 renderer.image 统一处理
        const href = withBase('/assets/img/' + slug + '/') + cand;
        return `![${alt}](<${href}>)`;
      }
    }
    buildWarnings.push(`裸文件名图片未找到：static/assets/img/${slug}/${ref}（原样保留，页面会显示裂图）`);
    return whole; // 目录里没有就保持原样
  });
}

// 「最后更新于」：优先 frontmatter 的 updated，其次 git 里该文件最后一次提交时间。
//   CI 浅克隆（fetch-depth:1）时 git 时间就等于部署时刻，会把所有文章都标成「今天更新」，
//   所以检测到浅克隆就直接跳过，只认 frontmatter。
function gitUpdatedDates() {
  const map = new Map();
  try {
    const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf-8' });
    if (top.status !== 0) return map;
    const repo = top.stdout.trim();
    const shallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: repo, encoding: 'utf-8' });
    if (shallow.status === 0 && shallow.stdout.trim() === 'true') return map;
    // --numstat：只有真正增删了行（正文 diff 非空）的提交才算「更新」；
    // 纯重命名/挪文件在 numstat 里是 0 0，正好排除掉，不会把改名时间当成最后更新时间。
    const log = spawnSync('git', ['log', '--format=@@%cI', '--numstat', '--', 'content/posts'], {
      cwd: repo, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024,
    });
    if (log.status !== 0) return map;
    // 先按提交分组：批量导入/搬家那种一次改几十个文件的提交不算「更新」
    const commits = [];
    let cur = null;
    for (const line of String(log.stdout).split('\n')) {
      const t = line.trim();
      if (t.startsWith('@@')) { cur = { date: t.slice(2), files: [] }; commits.push(cur); continue; }
      if (!t || !cur) continue;
      const parts = t.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0], deleted = parts[1], file = parts[2];
      if (file.indexOf(' => ') !== -1) continue;      // 重命名
      if (added === '-' || deleted === '-') continue; // 二进制
      if (Number(added) + Number(deleted) <= 0) continue;
      cur.files.push(file);
    }
    for (const commit of commits) {
      if (commit.files.length > 20) continue; // 批量提交，跳过
      for (const file of commit.files) {
        // git log 默认新→旧，第一次遇到的有效提交就是最后「真正改过」的时间
        if (!map.has(file)) map.set(file, commit.date);
      }
    }
  } catch (e) {
    if (typeof buildWarnings !== 'undefined') buildWarnings.push(`读取 git 更新时间失败：${e.message}`);
  }
  return map;
}

// 「最后更新于」第三兜底：content/updated.json 快照。
//   部署环境是浅克隆（历史只有 1 条），gitUpdatedDates() 会主动返回空表，
//   于是全站文章都退化成只显示创建时间。把时间提前算好落成 JSON 一起提交，
//   没有 git 历史的构建环境也能显示真实的最后修改时间。
//   重新生成：node scripts/gen-updated.mjs（改过文章后跑一次并一起提交）
function readUpdatedSnapshot() {
  const file = join(ROOT, 'content', 'updated.json');
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) {
    if (typeof buildWarnings !== 'undefined') buildWarnings.push(`读取 content/updated.json 失败：${e.message}`);
    return {};
  }
}

// ---------- 读取文章 ----------
function loadPosts() {
  const posts = [];
  const updatedMap = gitUpdatedDates();
  const updatedSnap = readUpdatedSnapshot();
  // 删光所有文章后 GitHub 会把空的 content/posts/ 目录一并删除，此时按无文章构建
  if (!existsSync(POSTS_DIR)) return posts;
  for (const file of readdirSync(POSTS_DIR)) {
    if (!file.endsWith('.md')) continue;
    // Windows 编辑器存成 CRLF 时，行首正则（如 Obsidian callout 的 > [!note]）会因行尾 \r 匹配失败，
    // 结果原样吐出「[!note]」字面量。读入即归一化成 LF，后续所有行级处理都安全。
    const md = readFileSync(join(POSTS_DIR, file), 'utf-8').replace(/\r\n?/g, '\n');
    const { data, body } = parseFrontmatter(md);
    const draft = String(data.draft ?? '').trim().toLowerCase();
    if (draft === 'true' || draft === '1' || draft === 'yes') continue;
    const slug = data.slug || file.replace(/\.md$/, '');
    const rawDate = String(data.date || '').trim();
    const date = new Date(rawDate.replace(' ', 'T'));
    const tags = Array.isArray(data.tags) ? data.tags : String(data.tags || '').split(',').filter(Boolean);
    const type = data.type === 'memo' ? 'memo' : 'post';
    const updatedRaw = String(data.updated || '').trim();
    const updatedKey = 'content/posts/' + file;
    const updatedRawValue = updatedMap.has(updatedKey) ? updatedMap.get(updatedKey) : (updatedSnap[updatedKey] || '');
    const updated = updatedRaw
      ? new Date(updatedRaw.replace(' ', 'T'))
      : (updatedRawValue ? new Date(String(updatedRawValue).replace(' ', 'T')) : null);
    const resolvedBody = resolveBareImages(resolveObsidianEmbeds(body, slug), slug);
    posts.push({
      slug,
      title: data.title || slug,
      date,
      // 显示用日期（按原文+08:00 截取，避免 toISOString 的 UTC 偏移）：文章到日，说说带时分
      dateText: rawDate ? rawDate.replace('T', ' ').slice(0, type === 'memo' ? 16 : 10) : '',
      type,
      updated,
      avatar: data.avatar || '',
      location: data.location || '',
      category: data.category || '未分类',
      tags,
      // 手写摘要同样把小字注释还原成单层括号，并收掉两侧空格（与正文观感一致）
      excerpt: data.excerpt
        ? cleanInlineMarkers(String(data.excerpt))
        : excerptFrom(resolvedBody),
      banner: data.banner || '',
      // 首页卡片封面裁切取景位置（object-position），如 "50% 15%"；
      // 竖版/复合封面用它在 21:9 框里对准人脸或某一半，留空则默认居中。
      bannerPosition: data.banner_position || '',
      body: resolvedBody,
    });
  }
  posts.sort((a, b) => b.date - a.date);
  return posts;
}

// ---------- 页面骨架 ----------
function headHtml(title, { bodyData = '', extraHead = '', pageType = '', pagePath = '', pageDescription = '', localOnly = false, ogImage = '', jsonLd = '' } = {}) {
  const keywords = site.keywords || `${site.name},${site.author}`;
  const absPath = pagePath || '/';
  // 分享链接含空格与中文，必须编码：未编码时 Twitter/Facebook 抓取 og:url 会失败
  const fullUrl = encodeURI(SITE_URL + absPath);
  // 文章页优先用 banner 作 og:image，没有才退回站点 logo
  const shareImage = ogImage ? encodeURI(SITE_URL + ogImage) : `${SITE_URL}/logo.png`;
  const description = pageDescription || site.description;
  const ogType = pageType === 'post' ? 'article' : 'website';
  // 字体与统计分开：字体是排版的一部分（portal 页也要，否则标题字体会和其他页不一致），
  // localOnly 只用于屏蔽第三方统计脚本。
  const fontAssets = `
  <link rel="preconnect" href="https://registry.npmmirror.com">
  <link rel="preconnect" href="https://registry.npmmirror.com" crossorigin>
  <!-- 字体 CSS 异步加载：不阻塞首屏渲染；preload 优先拉取，就绪后切换为 stylesheet -->
  <link rel="preload" as="style" href="https://registry.npmmirror.com/lxgw-wenkai-screen-webfont/1.7.0/files/lxgwwenkaiscreen.css" onload="this.onload=null;this.rel='stylesheet'">
  <noscript><link rel="stylesheet" href="https://registry.npmmirror.com/lxgw-wenkai-screen-webfont/1.7.0/files/lxgwwenkaiscreen.css"></noscript>`;
  const remoteAssets = fontAssets;
  return `<!DOCTYPE html>
<html lang="${site.lang}" data-exsearch-api="${withBase(`/${EXSEARCH_HASH}.json`)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <!-- 不向第三方发 Referer：微信公众平台图（mmbiz.qpic.cn）按 Referer 防盗链，带了就返回「此图片来自微信公众平台」占位图 -->
  <meta name="referrer" content="no-referrer">
  <meta name="theme-color" content="#000000">
  <!-- 主题：首帧前解析 localStorage/系统偏好并写 data-theme，避免亮暗切换时闪白 -->
  <script>
    (function () {
      var root = document.documentElement;
      var pref = 'auto';
      try { pref = localStorage.getItem('theme') || 'auto'; } catch (e) {}
      if (pref !== 'light' && pref !== 'dark') pref = 'auto';
      var light = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
      root.setAttribute('data-theme-pref', pref);
      root.setAttribute('data-theme', pref === 'auto' ? (light ? 'light' : 'dark') : pref);
    })();
  </script>
  <!-- 季节：首帧前按北京时间月份写 data-season（3-5 春 / 6-8 夏 / 9-11 秋 / 12-2 冬）；?season=spring|summer|autumn|winter 可强制预览 -->
  <script>
    (function () {
      var root = document.documentElement;
      var s = '';
      try { s = new URLSearchParams(location.search).get('season') || ''; } catch (e) {}
      if (['spring', 'summer', 'autumn', 'winter'].indexOf(s) < 0) s = '';
      if (!s) {
        var m = 0;
        try { m = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', month: 'numeric' }).format(new Date())); } catch (e) {}
        if (!m) m = new Date().getMonth() + 1;
        s = m >= 3 && m <= 5 ? 'spring' : m >= 6 && m <= 8 ? 'summer' : m >= 9 && m <= 11 ? 'autumn' : 'winter';
      }
      root.setAttribute('data-season', s);
    })();
  </script>
  <meta name="keywords" content="${keywords}">
  ${remoteAssets}
  <link rel="stylesheet" href="${withBase(`/assets/main.css?v=${hashAssetFile('assets/main.css')}`)}">
  <link rel="stylesheet" href="${withBase(`/assets/custom.css?v=${hashAssetFile('assets/custom.css')}`)}">
  <link rel="stylesheet" href="${withBase(`/assets/fontawesome/all.min.css`)}">
  <script>
    window.ExSearchConfig = {
      root: '',
      api: (document.documentElement && document.documentElement.dataset
        ? document.documentElement.dataset.exsearchApi || ''
        : ''),
    };
  </script>
  <meta http-equiv="x-dns-prefetch-control" content="on">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black">
  <link rel="icon" type="image/jpeg" href="${withBase(`/favicon.jpg`)}?v=2" />
  <link rel="shortcut icon" href="${withBase(`/favicon.jpg`)}?v=2" />
  <link rel="apple-touch-icon" sizes="180x180" href="${withBase(`/apple-touch-icon.png`)}" />
  <meta name="apple-mobile-web-app-title" content="${site.name}" />
  <link rel="manifest" href="${withBase(`/site.webmanifest`)}" />
  <link rel="canonical" href="${fullUrl}">
  <meta name="application-name" content="${site.name}">
  <meta name="build-version" content="${BUILD_VERSION}">
  <meta name="apple-mobile-web-app-title" content="${site.name}">
  <link rel="alternate" type="application/rss+xml" title="${site.name} - ${site.subtitle}" href="${withBase('/rss.xml')}">
  ${extraHead}
  <title>${title}</title>
  <meta name="author" content="${site.author}">
  <meta name="description" content="${description}">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:site_name" content="${site.name}">
  <meta property="og:type" content="${ogType}">
  <meta property="og:url" content="${fullUrl}">
  <meta property="og:image" content="${shareImage}">
  <meta name="twitter:title" content="${title}">
  <meta name="twitter:description" content="${description}">
  <meta name="twitter:card" content="${ogImage ? 'summary_large_image' : 'summary'}">
  <meta name="twitter:image" content="${shareImage}">
  ${jsonLd ? `<script type="application/ld+json">${jsonLd}</script>` : ''}
</head>
<body data-about-url="${withBase(`/about/`)}"${bodyData}>`;
}

function shellStart() {
  return `
<a class="skip-link" href="#main-content">跳到正文</a>
<div id="page-progress" aria-hidden="true"><span></span></div>
<div class="app-shell js-app-shell">
  <div class="app-layout">
    <section class="app-main-column">
      <header class="mobile-header">
        <a class="mobile-brand" href="${withBase('/')}" target="_self" data-home-link>
          <img class="avatar" src="${withBase(`/logo.png`)}" alt="${site.name}" width="40" height="40" decoding="async">
          <span class="mobile-brand-copy">
            <strong>${site.name}</strong>
            <em>${site.subtitle}</em>
          </span>
        </a>
        <div class="mobile-header-actions">
          <button class="site-nav-link js-random-post" type="button" aria-label="随便看看" title="随便看看 · 随机读一篇" data-archives-url="${withBase('/archives/')}">
            <i class="fa-solid fa-shuffle" aria-hidden="true"></i>
            <span class="sr-only">随便看看</span>
          </button>
          <button class="site-nav-link js-theme-toggle" type="button" aria-label="主题：跟随系统（点击切换）" title="主题：跟随系统（点击切换）">
            <span class="theme-icon theme-icon-auto" aria-hidden="true"><svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M7.5 2c-1.79 1.15-3 3.18-3 5.5s1.21 4.35 3.03 5.5C4.46 13 2 10.54 2 7.5A5.5 5.5 0 0 1 7.5 2m11.57 1.5l1.43 1.43L4.93 20.5L3.5 19.07zm-6.18 2.43L11.41 5L9.97 6l.42-1.7L9 3.24l1.75-.12l.58-1.65L12 3.1l1.73.03l-1.35 1.13zm-3.3 3.61l-1.16-.73l-1.12.78l.34-1.32l-1.09-.83l1.36-.09l.45-1.29l.51 1.27l1.36.03l-1.05.87zM19 13.5a5.5 5.5 0 0 1-5.5 5.5c-1.22 0-2.35-.4-3.26-1.07l7.69-7.69c.67.91 1.07 2.04 1.07 3.26m-4.4 6.58l2.77-1.15l-.24 3.35zm4.33-2.7l1.15-2.77l2.2 2.54zm1.15-4.96l-1.14-2.78l3.34.24zM9.63 18.93l2.77 1.15l-2.53 2.19z"/></svg></span>
            <span class="theme-icon theme-icon-light" aria-hidden="true"><svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="m3.55 19.09l1.41 1.41l1.8-1.79l-1.42-1.42M12 6c-3.31 0-6 2.69-6 6s2.69 6 6 6s6-2.69 6-6c0-3.32-2.69-6-6-6m8 7h3v-2h-3m-2.76 7.71l1.8 1.79l1.41-1.41l-1.79-1.8M20.45 5l-1.41-1.4l-1.8 1.79l1.42 1.42M13 1h-2v3h2M6.76 5.39L4.96 3.6L3.55 5l1.79 1.81zM1 13h3v-2H1m12 9h-2v3h2"/></svg></span>
            <span class="theme-icon theme-icon-dark" aria-hidden="true"><svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="m17.75 4.09l-2.53 1.94l.91 3.06l-2.63-1.81l-2.63 1.81l.91-3.06l-2.53-1.94L12.44 4l1.06-3l1.06 3zm3.5 6.91l-1.64 1.25l.59 1.98l-1.7-1.17l-1.7 1.17l.59-1.98L15.75 11l2.06-.05L18.5 9l.69 1.95zm-2.28 4.95c.83-.08 1.72 1.1 1.19 1.85c-.32.45-.66.87-1.08 1.27C15.17 23 8.84 23 4.94 19.07c-3.91-3.9-3.91-10.24 0-14.14c.4-.4.82-.76 1.27-1.08c.75-.53 1.93.36 1.85 1.19c-.27 2.86.69 5.83 2.89 8.02a9.96 9.96 0 0 0 8.02 2.89m-1.64 2.02a12.08 12.08 0 0 1-7.8-3.47c-2.17-2.19-3.33-5-3.49-7.82c-2.81 3.14-2.7 7.96.31 10.98c3.02 3.01 7.84 3.12 10.98.31"/></svg></span>
            <span class="sr-only">theme</span>
          </button>
          <a href="#" target="_self" class="site-nav-link search-form-input ga-highlight" aria-label="搜索" title="搜索">
            <i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i>
            <span class="sr-only">搜索</span>
          </a>
          <button class="mobile-menu-toggle js-menu-toggle" type="button" aria-expanded="false" aria-controls="mobile-menu-panel" aria-label="打开侧边菜单">
            <i class="fa-solid fa-bars" aria-hidden="true"></i>
            <span class="sr-only">菜单</span>
          </button>
        </div>
        <div class="reading-progress js-reading-progress" aria-hidden="true"><span></span></div>
      </header>
      <div class="container">
        <main class="layout-main" id="main-content" tabindex="-1">`;
}

function sideInSite() {
  return `<section class="side-panel side-in-site">
    <h2><i class="fa-solid fa-compass panel-icon" aria-hidden="true"></i>In Site</h2>
    <nav class="in-site-links" aria-label="In site navigation">
      <a class="in-site-link js-route-nav-link" data-nav-kind="index" href="${withBase('/')}" target="_self" data-home-link><i class="fa-solid fa-house in-site-link-icon" aria-hidden="true"></i><span>Home</span></a>
      <a class="in-site-link js-route-nav-link" data-nav-kind="archives" href="${withBase(`/archives/`)}" target="_self"><i class="fa-solid fa-box-archive in-site-link-icon" aria-hidden="true"></i><span>Archives</span></a>
      <a class="in-site-link js-route-nav-link" data-nav-kind="about" href="${withBase(`/about/`)}" target="_self"><i class="fa-solid fa-circle-info in-site-link-icon" aria-hidden="true"></i><span>About</span></a>
      <a class="in-site-link js-route-nav-link js-fcircle-nav-link" data-nav-kind="fcircle" href="${withBase(`/fcircle/`)}" target="_self" aria-hidden="true" style="display:none"><svg class="in-site-link-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.8"><circle cx="15.1" cy="8.9" r="6.1"/><circle cx="8.9" cy="15.1" r="6.1"/></svg><span>FCIRCLE</span></a>
      <a href="${withBase(`/portal.html`)}" target="_self" class="in-site-link js-route-nav-link js-portal-nav-link" data-nav-kind="portal" aria-hidden="true" style="display:none"><i class="fa-solid fa-pen-to-square in-site-link-icon" aria-hidden="true"></i><span>Portal</span></a>
    </nav>
  </section>`;
}

function sideCategories() {
  const cats = categoriesWithCount();
  const items = cats.map(c => `
      <a href="${withBase(`/category/${encodeURIComponent(c.name)}/`)}" target="_self">
        ${escapeHtml(c.name)}<sup class="taxonomy-count">${c.count}</sup>
      </a>`).join('');
  return `<section class="side-panel">
    <h2><i class="fa-solid fa-folder-open panel-icon" aria-hidden="true"></i>Categories</h2>
    <div class="taxonomy-list">${items}</div>
  </section>`;
}

function sideTags() {
  const tags = tagsWithCount();
  const items = tags.map(t => `
      <a href="${withBase(`/tag/${encodeURIComponent(t.name)}/`)}" target="_self">
        #${escapeHtml(t.name)}<sup class="taxonomy-count">${t.count}</sup>
      </a>`).join('');
  return `<section class="side-panel">
    <h2><i class="fa-solid fa-hashtag panel-icon" aria-hidden="true"></i>Tags</h2>
    <div class="taxonomy-list">${items}</div>
  </section>`;
}

// ---------- 文章页右侧「本页目录」 ----------
// 只给 post 页用：把正文里的 <h2>/<h3> 补上 id，再生成侧栏目录。
// 目录挂在侧栏最后（tags 下面），点击跳到对应标题，滚动时高亮当前小节（post.js）。
function headingSlug(html) {
  const plain = html
    .replace(/<[^>]*>/g, '')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .trim()
    .toLowerCase();
  const slug = plain
    .replace(/[^\p{Letter}\p{Number}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'section';
}

function withHeadingAnchors(html) {
  const toc = [];
  const used = new Map();
  const out = html.replace(/<h([2-3])([^>]*)>([\s\S]*?)<\/h\1>/g, function (whole, level, attrs, inner) {
    if (/\sid=/.test(attrs)) return whole;
    let id = headingSlug(inner);
    const seen = (used.get(id) || 0) + 1;
    used.set(id, seen);
    if (seen > 1) id = id + '-' + seen;
    const text = inner
      .replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
    toc.push({ level: Number(level), id: id, text: text });
    return '<h' + level + attrs + ' id="' + id + '">' + inner + '</h' + level + '>';
  });
  return { html: out, toc: toc };
}

function sideToc(toc) {
  if (!toc || !toc.length) return '';
  const items = toc
    .map(function (h) {
      return `<a class="toc-link toc-level-${h.level}" href="#${h.id}" data-toc-target="${h.id}">${escapeHtml(h.text)}</a>`;
    })
    .join('');
  return `<section class="side-panel side-toc">
    <h2><i class="fa-solid fa-list-ul panel-icon" aria-hidden="true"></i>On This Page</h2>
    <div class="toc-meta">
      <span class="toc-current" id="toc-current" title="当前章节">正文</span>
      <span class="toc-percent" id="toc-percent">0%</span>
    </div>
    <div class="toc-progress" id="toc-progress" role="progressbar" aria-label="阅读进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="toc-progress-bar" id="toc-progress-bar"></span></div>
    <nav class="toc-list" aria-label="Table of contents">
          ${items}
    </nav>
  </section>`;
}

function shellEnd(extraScripts = '', includeSearch = true, extraSide = '') {
  // 搜索（jQuery + ExSearch）改为按需懒加载：首次点击搜索按钮/按 / 时才注入，
  // 见 layout.js 的 initSearchLazyLoad —— 不再在每个页面预载 87KB 的 jQuery。
  // 备案信息：site.config.json 里填了 icp / police 才会渲染（未备案时保持原样）。
  const icp = site.icp
    ? `\n          <span><a href="https://beian.miit.gov.cn/" target="_blank" rel="noreferrer">${escapeHtml(site.icp)}</a></span>`
    : '';
  const police = site.police
    ? `\n          <span><a href="https://beian.mps.gov.cn/" target="_blank" rel="noreferrer">${escapeHtml(site.police)}</a></span>`
    : '';
  return `</main>
        <footer class="site-footer">
          <span class="site-footer-left"><a href="https://creativecommons.org/licenses/by-nc-nd/4.0/" target="_blank" rel="noreferrer">CC BY-NC-ND 4.0</a><a class="site-footer-rss" href="${withBase(`/rss.xml`)}" type="application/rss+xml" aria-label="RSS 订阅"><i class="fa-solid fa-rss" aria-hidden="true"></i>RSS</a>${icp}${police}</span>
        </footer>
        </div>
        <button class="back-to-top-float js-back-to-top is-hidden" type="button" aria-label="回到顶部" title="回到顶部" aria-hidden="true" tabindex="-1">
          <i class="fa-solid fa-arrow-up-long" aria-hidden="true"></i>
        </button>
    </section>

    <div class="app-side-column">
      <aside class="mobile-menu-panel js-menu-panel" id="mobile-menu-panel" aria-hidden="true">
        <div class="mobile-menu-head">
          <span>Menu</span>
          <button class="mobile-menu-close js-menu-close" type="button" aria-label="Close side menu">
            <i class="fa-solid fa-xmark" aria-hidden="true"></i>
            <span class="sr-only">close</span>
          </button>
        </div>
        <div class="mobile-menu-body">
          ${sideInSite()}
          ${sideCategories()}
          ${sideTags()}
          ${extraSide}
        </div>
      </aside>
    </div>
  </div>
  <div class="mobile-menu-scrim js-menu-scrim" aria-hidden="true"></div>
</div>

${extraScripts}
<script defer src="${withBase(`/assets/js/lunar.js?v=${hashAssetFile('assets/js/lunar.js')}`)}"></script>
<script defer src="${withBase(`/assets/js/festival.js?v=${hashAssetFile('assets/js/festival.js')}`)}"></script>
<script type="module" src="${withBase(`/assets/js/layout.js?v=${hashAssetFile('assets/js/layout.js')}`)}"></script>
</body>
</html>`;
}

// ---------- feed 条目 ----------
function entryArticle(post) {
  // 仅允许安全的 object-position 取值（数字/百分比/关键词），防止注入到 style 属性
  const bpRaw = String(post.bannerPosition || '').trim();
  const bp = /^[0-9a-zA-Z%. ]+$/.test(bpRaw) ? bpRaw : '';
  const bpStyle = bp ? ` style="object-position:${bp}"` : '';
  const banner = post.banner
    ? `<a class="article-banner" href="${withBase(`/archives/${post.slug}/`)}">
      <img src="${withBase(post.banner)}" alt="${post.title}" loading="eager" fetchpriority="high" decoding="async" referrerpolicy="no-referrer"${bpStyle}>
      <span class="article-banner-shade" aria-hidden="true"></span>
      <h2 class="article-title article-title-overlay">${post.title}</h2>
    </a>`
    : `<h2 class="article-title"><a href="${withBase(`/archives/${post.slug}/`)}">${post.title}</a></h2>`;
  return `<div class="entry-article">
    <div class="article-tag">
      <a href="${withBase(`/category/${post.category}/`)}">${escapeHtml(post.category)}</a>
    </div>
    ${banner}
    <p class="article-excerpt">${post.excerpt}</p>
    <div class="article-meta">
      <span>${post.dateText}</span>
    </div>
  </div>`;
}

function entryMemo(post) {
  const rendered = renderMarkdown(post.body);
  const figures = figuresFromHtml(rendered);
  const contentHtml = rendered
    .replace(/<figure class="pswp-item[^"]*"[\s\S]*?<\/figure>/g, '')
    // 图片剥离后会留下空 <p>（内部只剩换行），造成文字与图片间随图片数增长的巨大间距
    .replace(/<p>(?:\s|<br\s*\/?>)*<\/p>/gi, '')
    .trim();
  const photosHtml = figures.length ? photosetHtml(figures) : '';
  // 正文字数超过阈值的 memo 在首页默认折叠：先渲染完整 HTML，再套一层裁剪容器，
  // 展开/收起由 index.js 切换 .is-collapsed（详情页 /articles 不受影响，始终完整显示）。
  const memoText = memoTextLength(post.body);
  const foldable = memoText > MEMO_FOLD_THRESHOLD;
  const bodyHtml = `<div class="memo-content">${contentHtml}</div>`;
  const contentBlock = foldable
    ? `<div class="memo-fold is-collapsed" data-memo-fold data-memo-length="${memoText}">
    <div class="memo-fold-clip">${bodyHtml}</div>
    <button type="button" class="memo-fold-btn" data-memo-fold-toggle aria-expanded="false">
      <span class="memo-fold-label">展开</span>
      <i class="fa-solid fa-angle-down" aria-hidden="true"></i>
    </button>
  </div>`
    : bodyHtml;
  return `<div class="entry-memo pswp-gallery">
    <div class="memo-head">
      <img class="memo-avatar" src="${memoAvatar(post)}" alt="${escapeHtml(site.author)}">
      <div class="memo-author">
        <strong>${escapeHtml(site.author)}</strong>
        <span>${post.dateText}</span>
      </div>
    </div>
    ${contentBlock}
    ${post.location ? `<div class="memo-location"><i class="fa-solid fa-location-dot" aria-hidden="true"></i>${escapeHtml(post.location)}</div>` : ''}
    ${photosHtml}
  </div>`;
}

// ---------- 分类/标签统计 ----------
let _posts = [];
let _categories = null;
let _tags = null;

function categoriesWithCount() {
  if (_categories) return _categories;
  const map = {};
  _posts.forEach(p => { map[p.category] = (map[p.category] || 0) + 1; });
  _categories = Object.entries(map).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  return _categories;
}

function tagsWithCount() {
  if (_tags) return _tags;
  const map = {};
  _posts.forEach(p => p.tags.forEach(t => { map[t] = (map[t] || 0) + 1; }));
  _tags = Object.entries(map).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  return _tags;
}

// ---------- 页面生成 ----------
function buildIndexPage(posts, pageIndex, totalPages) {
  const entries = posts.map(p => (p.type === 'memo' ? entryMemo(p) : entryArticle(p))).join('');
  const statusText = pageIndex >= totalPages ? 'That is all' : 'Scroll down for older';
  // 原站所有分页页的 index-root 都是 '/'（index.js 按 '/page/N/' 拼接），保持 '/'
  const siteJsonLd = pageIndex === 1 ? JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Blog',
    name: `${site.name} - ${site.subtitle}`,
    description: site.description,
    url: `${SITE_URL}/`,
    inLanguage: site.lang,
    author: { '@type': 'Person', name: site.author },
    publisher: { '@type': 'Organization', name: site.name, logo: { '@type': 'ImageObject', url: `${SITE_URL}/logo.png` } },
  }).replace(/</g, '\\u003c') : '';
  const html = headHtml(`${site.name} - ${site.subtitle}`, {
    pagePath: pageIndex === 1 ? '/' : `/page/${pageIndex}/`,
    jsonLd: siteJsonLd,
  }) + shellStart() + `
<main class="feed" data-index-root="${withBase(`/`)}" data-total-pages="${totalPages}">
  <h1 class="sr-only">${escapeHtml(site.name)} · ${escapeHtml(site.subtitle)}</h1>
  ${entries}
</main>
<div class="stream-status stream-status-bottom" id="stream-status-bottom" data-state="${pageIndex >= totalPages ? 'end' : 'idle'}" aria-live="polite">${statusText}</div>
` + shellEnd(`<script type="module" src="${withBase(`/assets/js/index.js?v=${hashAssetFile('assets/js/index.js')}`)}"></script>`);
  return html;
}

function katexHead() {
  // 只留 preload + noscript 兜底：原来第三行又直接引了一次，同一张 CSS 被请求两遍
  return `<link rel="preload" as="style" href="${withBase(`/assets/katex/katex.min.css`)}" onload="this.onload=null;this.rel='stylesheet'">
<noscript><link rel="stylesheet" href="${withBase(`/assets/katex/katex.min.css`)}"></noscript>`;
}

function navTitle(post) {
  // memo 与原站一致：显示「作者: 摘要」而非标题
  if (post.type === 'memo') {
    return `${site.author}: ${memoDisplayTitle(post)}`;
  }
  return post.title;
}

function postNav(prev, next) {
  const prevHtml = prev
    ? `<a class="nav-item" href="${withBase(`/archives/${prev.slug}/`)}">
    <div class="nav-label">prev</div>
    <div class="nav-title">${escapeHtml(navTitle(prev))}</div>
  </a>`
    : `<span class="nav-item"></span>`;
  const nextHtml = next
    ? `<a class="nav-item" href="${withBase(`/archives/${next.slug}/`)}">
    <div class="nav-label">next</div>
    <div class="nav-title">${escapeHtml(navTitle(next))}</div>
  </a>`
    : `<span class="nav-item"></span>`;
  return `<nav class="post-nav">
  ${prevHtml}
  ${nextHtml}
</nav>`;
}

// 相关阅读：同标签 +2、同分类 +1，取分数最高的 3 篇正式文章（memo 不参与）
function relatedPosts(post, limit = 3) {
  const tagSet = new Set(post.tags || []);
  return _posts
    .filter(p => p !== post && p.type === 'post' && p.title)
    .map(p => {
      let score = 0;
      for (const t of p.tags || []) if (tagSet.has(t)) score += 2;
      if (post.category && p.category === post.category) score += 1;
      return { p, score };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || (b.p.date && a.p.date ? b.p.date - a.p.date : 0))
    .slice(0, limit)
    .map(x => x.p);
}

function relatedHtml(post) {
  const list = relatedPosts(post);
  if (!list.length) return '';
  const items = list.map(p => `      <li><a href="${withBase(`/archives/${p.slug}/`)}"><span class="related-title">${escapeHtml(p.title)}</span><time>${p.dateText}</time></a></li>`).join('\n');
  return `<section class="related-posts" aria-labelledby="related-heading">
  <h2 id="related-heading">芳时拾页</h2>
  <ul>
${items}
  </ul>
</section>`;
}

// 点赞按钮：iine 的「いいね」思路，但自己写 50 行（同一个公开 Supabase RPC），
// 不引第三方脚本、不依赖 CDN（jsdelivr 在国内经常打不开）。
// 点赞快照：content/likes.json 由 scripts/fetch-likes.mjs 生成（一次请求拿到全部文章的点赞数）。
// 数字直接写进静态 HTML，读者不用等海外 Supabase 返回就能看到点赞量。
let _likes = null;
function likesMap() {
  if (_likes) return _likes;
  const file = join(CONTENT_DIR, 'likes.json');
  try {
    _likes = existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')).likes || {} : {};
  } catch {
    _likes = {};
  }
  return _likes;
}

function likeButton(slug) {
  const pageSlug = '/archives/' + slug + '/';
  const n = Number(likesMap()[pageSlug]) || 0;
  return `<button class="index-metric-btn index-metric-like js-like" type="button" data-slug="${escapeHtml(pageSlug)}" aria-pressed="false" aria-label="喜欢这篇文章"><i class="fa-regular fa-heart" aria-hidden="true"></i><span class="like-count">${n}</span></button>`;
}

function buildPostPage(post, prev, next) {
  const categoryTag = post.category
    ? `<div class="tag"><a href="${withBase(`/category/${post.category}/`)}">${escapeHtml(post.category)}</a></div>`
    : '';
  // 同一段落里连着的多张图片 → 并排相框（Obsidian 里 ![[a]]![[b]]![[c]] 的语义）
  const withToc = withHeadingAnchors(splitFigureParagraphs(wrapFigureRuns(renderMarkdown(post.body))));
  const bodyHtml = withToc.html;
  // 阅读时长：中文约 400 字/分钟，至少 1 分钟
  const charCount = memoTextLength(post.body);
  const readMinutes = Math.max(1, Math.round(charCount / 400));
  // 字数按百位取整，避免「约 2417 字」这种假精确
  const charCountText = charCount >= 1000
    ? `${(Math.round(charCount / 100) / 10).toFixed(1).replace(/\.0$/, '')}k 字`
    : `${Math.max(10, Math.round(charCount / 10) * 10)} 字`;
  // 更新时间与创建时间同一天就不显示，避免「2026-10-21 · 2026-10-21」这种废话
  const ymd = bjDay;   // 一律按北京时间格式化，见文件顶部 BJ_TZ 注释
  const createdText = ymd(post.date);
  const updatedText = ymd(post.updated);
  const showUpdated = updatedText && createdText && updatedText !== createdText;
  const hhmm = bjFull;
  const createdFull = post.date ? hhmm(post.date) : '';
  const updatedFull = post.updated ? hhmm(post.updated) : '';
  const postUrl = encodeURI(SITE_URL + `/archives/${post.slug}/`);
  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: post.title,
    description: post.excerpt,
    inLanguage: site.lang,
    url: postUrl,
    mainEntityOfPage: { '@type': 'WebPage', '@id': postUrl },
    ...(post.date ? { datePublished: post.date.toISOString(), dateModified: post.date.toISOString() } : {}),
    author: { '@type': 'Person', name: site.author },
    publisher: {
      '@type': 'Organization',
      name: site.name,
      logo: { '@type': 'ImageObject', url: `${SITE_URL}/logo.png` },
    },
    image: [post.banner ? encodeURI(SITE_URL + post.banner) : `${SITE_URL}/logo.png`],
  }).replace(/</g, '\\u003c');
  const scripts = `<script defer src="${withBase(`/assets/katex/katex.min.js`)}"></script>
<script defer src="${withBase(`/assets/katex/auto-render.min.js`)}"></script>
<script type="module" src="${withBase(`/assets/js/post.js?v=${hashAssetFile('assets/js/post.js')}`)}"></script>`;
  const html = headHtml(`${post.title} - ${site.name}`, {
    pageType: 'post',
    pagePath: `/archives/${post.slug}/`,
    pageDescription: post.excerpt,
    ogImage: post.banner || '',
    jsonLd,
    bodyData: ' data-reading-progress="1"',
    extraHead: katexHead() + (post.date ? `<meta property="article:published_time" content="${post.date.toISOString()}">` : ''),
  }) + shellStart() + `
<header class="article-header">
  ${categoryTag}
  <h1>${escapeHtml(post.title)}</h1>
  <div class="meta">
    <span class="article-dates" tabindex="0" aria-label="发布时间">
      <i class="fa-regular fa-calendar" aria-hidden="true"></i>
      <time datetime="${post.date ? post.date.toISOString() : ''}">${createdText || post.dateText}</time>
      <span class="date-tip" role="tooltip">
        ${createdFull ? `<span class="date-tip-row"><span>创建</span><b>${createdFull}</b></span>` : ''}
        ${showUpdated && updatedFull ? `<span class="date-tip-row"><span>修改</span><b>${updatedFull}</b></span>` : ''}
      </span>
    </span>
    <span class="author">${escapeHtml(site.author)}</span>
    <span class="reading-time"><span class="char-count">${charCountText}</span><span class="meta-dot" aria-hidden="true">·</span>${readMinutes} 分钟</span>
    <span class="article-meta-spacer"></span>
    <a class="index-metric-btn js-auth-edit" href="${withBase(`/portal.html?tab=edit&slug=${post.slug}`)}" target="_self" style="display:none"><i class="fa-regular fa-pen-to-square" aria-hidden="true"></i></a>
  </div>
</header>
<article class="article-body pswp-gallery">
${bodyHtml}
</article>
${postNav(prev, next)}
${relatedHtml(post)}
` + shellEnd(scripts, true, sideToc(withToc.toc));
  return html;
}

function buildMemoPage(post, prev, next) {
  const rendered = renderMarkdown(post.body);
  const figures = figuresFromHtml(rendered);
  const contentHtml = rendered
    .replace(/<figure class="pswp-item[^"]*"[\s\S]*?<\/figure>/g, '')
    // 图片剥离后会留下空 <p>（内部只剩换行），造成文字与图片间随图片数增长的巨大间距
    .replace(/<p>(?:\s|<br\s*\/?>)*<\/p>/gi, '')
    .trim();
  const photosHtml = figures.length ? photosetHtml(figures) : '';
  const scripts = `<script type="module" src="${withBase(`/assets/js/post.js?v=${hashAssetFile('assets/js/post.js')}`)}"></script>`;
  // 标题：memo 的 post.title 常是占位符（如 "memo"），直接拼会出现「memo - Haelcy」这种标签页标题
  const pageTitle = post.title && post.title !== 'memo'
    ? `${post.title} - ${site.name}`
    : `${site.author} 的碎念 · ${post.dateText} - ${site.name}`;
  const html = headHtml(pageTitle, {
    pageType: 'post',
    pagePath: `/archives/${post.slug}/`,
    pageDescription: post.excerpt,
    extraHead: katexHead() + (post.date ? `<meta property="article:published_time" content="${post.date.toISOString()}">` : ''),
  }) + shellStart() + `
<h1 class="sr-only">${escapeHtml(`${site.author} 的碎念 · ${post.dateText}`)}</h1>
<div class="memo-page pswp-gallery">
  <div class="memo-byline">
    <img class="memo-byline-avatar" src="${withBase('/logo.png')}" alt="" width="28" height="28" loading="lazy" decoding="async">
    <span class="memo-byline-author">${escapeHtml(site.author)}</span>
    ${post.category ? `<a class="memo-byline-cat" href="${withBase(`/category/${post.category}/`)}">${escapeHtml(post.category)}</a>` : ''}
  </div>
  <div class="memo-content">${contentHtml}</div>
  ${post.location ? `<div class="memo-location"><i class="fa-solid fa-location-dot" aria-hidden="true"></i>${escapeHtml(post.location)}</div>` : ''}
  ${photosHtml}
  <div class="memo-meta">
    <span>${post.dateText}</span>
    <span class="memo-meta-spacer"></span>
    <a class="index-metric-btn js-auth-edit" href="${withBase(`/portal.html?tab=edit&slug=${post.slug}`)}" target="_self" style="display:none"><i class="fa-regular fa-pen-to-square" aria-hidden="true"></i></a>
  </div>
</div>
${postNav(prev, next)}
${post.category ? `<a class="memo-more" href="${withBase(`/category/${post.category}/`)}">查看全部${escapeHtml(post.category)}<i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>` : ''}
` + shellEnd(scripts);
  return html;
}

// ---------- 归档页导语：月相 + 一句话 + 统计 ----------
// 形式借自 Eyu.at 的日记归档页（一行月相 + 一句话 + 一行统计），
// 文案与配色按本站改过；数字全部用真实数据在构建时算，不手填：
//   字数：所有文章正文的纯文字字符数（算法同 memoTextLength——图片、链接地址、HTML 标签、
//         Markdown 标记符和空白都不算），满一万按「X.XX 万字」显示；
//   篇数：参与构建的文章总数；
//   地球日：从建站日 site.since 到今天的天数。构建时先写一个值，页面加载后由内联脚本按
//           当天日期校准——静态站很久不部署时这个数字也不会停在旧的一天。
const ARCHIVE_INTRO = '只要天上还有云，风还在吹，树叶还在风中沙沙作响...';
const ARCHIVE_MOONS = '🌑🌒🌓🌔🌕🌖🌗🌘🌑';
const ARCHIVE_SUMMARY_CSS = '<style>' +
  '.archive-title { margin-bottom: 8px; line-height: 1.25; }' +
  '.archive-summary { padding-bottom: 14px; }' +
  '.archive-summary-line { margin: 0 0 4px; color: var(--text-2); font-size: 14px; line-height: 1.8; }' +
  '.archive-summary-moons { margin-right: 8px; font-size: 15px; }' +
  '.archive-summary-stats { margin: 0; font-family: var(--mono); font-size: 12.5px; line-height: 1.8; color: var(--text-3); }' +
  '@media (max-width: 640px) { .archive-summary-line { font-size: 13px; } .archive-summary-stats { font-size: 12px; } }' +
  '</style>';
const ARCHIVE_CONFETTI_CSS = `
<style>
  .archive-confetti {
    position: fixed;
    inset: 0;
    z-index: 10;
    overflow: hidden;
    pointer-events: none;
    opacity: .8;
  }
  .archive-confetti-piece {
    position: absolute;
    top: 0;
    width: 10px;
    height: 20px;
    opacity: 0;
    animation-name: archiveConfettiFall;
    animation-timing-function: linear;
    animation-iteration-count: infinite;
  }
  .archive-confetti-piece:nth-child(3n) {
    width: 15px;
    height: 15px;
    border-radius: 50%;
  }
  .archive-confetti-piece:nth-child(5n) {
    width: 20px;
    height: 8px;
    border-radius: 4px;
  }
  @keyframes archiveConfettiFall {
    from {
      transform: translate3d(0, -10vh, 0) rotate(0deg);
      opacity: 1;
    }
    to {
      transform: translate3d(var(--archive-confetti-x), 110vh, 0) rotate(var(--archive-confetti-rotation));
      opacity: 0;
    }
  }
  @media (max-width: 640px) {
    .archive-confetti { opacity: .5; }
    .archive-confetti-piece:nth-child(even) { display: none; }
  }

</style>`;

const ARCHIVE_SUMMARY_SCRIPT = '<script>(function(){var el=document.querySelector(".js-archive-days");if(!el||!el.dataset.since)return;var s=new Date(el.dataset.since.replace(/-/g,"/")+" 00:00:00");if(isNaN(s.getTime()))return;el.textContent=Math.max(0,Math.floor((Date.now()-s.getTime())/86400000));})();</script>';

// 全站正文字数（算法同归档页：纯文字字符，不含图片、链接地址、Markdown 标记与空白）
function siteTextLength() {
  return _posts.reduce((sum, p) => sum + memoTextLength(p.body), 0);
}

// 关于页 Words 卡片用：满一万显示「1.55w」，小于一万显示「1234 字」。
function aboutWordsParts() {
  const total = siteTextLength();
  return total >= 10000
    ? { value: `${(total / 10000).toFixed(2)}`, unit: 'w' }
    : { value: String(total), unit: '字' };
}

function archiveWordText() {
  const total = siteTextLength();
  return total >= 10000 ? (total / 10000).toFixed(2) + ' 万字' : total + ' 字';
}

function archiveDaysSince() {
  const since = String(site.since || '').slice(0, 10).replace(/-/g, '/');
  const start = new Date(since + ' 00:00:00');
  if (Number.isNaN(start.getTime())) return 0;
  return Math.max(0, Math.floor((Date.now() - start.getTime()) / 86400000));
}

function monthlyData() {
  // 以「北京时间的今天」为基准倒推 12 个月，避免 UTC 构建机在月初/月末算错月份
  const [bjY, bjM] = bjDay(new Date()).split('-').map(Number);
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(bjY, bjM - 1 - i, 1);
    months.push({
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
      label: `${d.getMonth() + 1}月`,
      count: 0,
    });
  }
  const slotOf = new Map(months.map((m, i) => [m.key, i]));
  for (const p of _posts) {
    if (!p.date || Number.isNaN(p.date.getTime())) continue;
    const key = bjDay(p.date).slice(0, 7);
    const i = slotOf.get(key);
    if (i !== undefined) months[i].count++;
  }
  return { months, total: months.reduce((s, m) => s + m.count, 0) };
}

function buildArchiveSummary() {
  const since = String(site.since || '').slice(0, 10);
  const { total } = monthlyData();
  return '  <div class="archive-summary">\n' +
    '    <p class="archive-summary-line"><span class="archive-summary-moons" aria-hidden="true">' + ARCHIVE_MOONS + '</span>' + ARCHIVE_INTRO + '</p>\n' +
    '    <p class="archive-summary-stats">共糊弄了 ' + archiveWordText() + ' × ' + _posts.length + ' 篇日记 × <span class="js-archive-days" data-since="' + escapeHtml(since) + '">' + archiveDaysSince() + '</span> 个地球日<span class="archive-summary-recent"> · 近 12 个月写了 ' + total + ' 篇</span></p>\n' +
    '  </div>\n';
}

function buildArchiveConfetti() {
  const colors = ['#FFC0CB', '#FFD700', '#87CEEB', '#98FB98', '#DDA0DD', '#F0E68C', '#FFA07A', '#20B2AA', '#FF69B4', '#00CED1', '#BA55D3', '#7FFFD4', '#FF6347', '#40E0D0', '#EE82EE'];
  const positions = [10, 25, 40, 55, 70, 85, 15, 30, 45, 60, 75, 90, 5, 50, 80];
  const drifts = [100, -50, 50, -100, 75, -75, 25, -25, 125, -125, 60, -60, 40, -40, 0];
  const pieces = colors.map((color, index) => {
    const duration = 10 + (index % 5) * 3;
    const delay = -Number((index * 1.35).toFixed(2));
    const rotation = 360 + (index % 4) * 180;
    return `<div class="archive-confetti-piece" style="left:${positions[index]}%;background-color:${color};animation-duration:${duration}s;animation-delay:${delay}s;--archive-confetti-x:${drifts[index]}px;--archive-confetti-rotation:${rotation}deg"></div>`;
  }).join('');
  return `<div class="archive-confetti" aria-hidden="true">${pieces}</div>`;
}

function memoDisplayTitle(post, limit = 60) {
  const text = excerptFrom(post.body.replace(/!\[[^\]]*\]\([^)]*\)/g, ''), limit);
  return text || `图片动态 · ${post.dateText}`;
}

// 近 12 个月发文柱状图：构建时算好、输出纯 SVG，不带任何 JS 依赖
function buildMonthlyChart() {
  const { months } = monthlyData();
  const max = Math.max(1, ...months.map(m => m.count));
  const VBW = 640;
  const VBH = 132;
  const chartH = 84;
  const baseY = VBH - 26;
  const slot = VBW / months.length;
  const barW = Math.min(30, slot * 0.5);
  const bars = months.map((m, i) => {
    const h = m.count ? Math.max(4, Math.round((m.count / max) * chartH)) : 0;
    const x = (slot * i + (slot - barW) / 2).toFixed(1);
    const cx = (Number(x) + barW / 2).toFixed(1);
    const y = (baseY - h).toFixed(1);
    const rect = h
      ? `<rect class="arch-bar" x="${x}" y="${y}" width="${barW.toFixed(1)}" height="${h}" rx="3"><title>${m.key}：${m.count} 篇</title></rect>`
      : `<rect class="arch-bar is-empty" x="${x}" y="${baseY - 2}" width="${barW.toFixed(1)}" height="2" rx="1"><title>${m.key}：0 篇</title></rect>`;
    const num = m.count ? `<text class="arch-bar-num" x="${cx}" y="${(baseY - h - 6).toFixed(1)}" text-anchor="middle">${m.count}</text>` : '';
    return rect + num + `<text class="arch-bar-label" x="${cx}" y="${VBH - 8}" text-anchor="middle">${m.label}</text>`;
  }).join('');
  return `<figure class="arch-chart">
  <svg viewBox="0 0 ${VBW} ${VBH}" role="img" aria-label="近 12 个月（${months[0].key} 至 ${months[months.length - 1].key}）每月发文数量柱状图">${bars}</svg>
</figure>`;
}

function buildArchivesPage() {
  // 按年分组：56 条里 memo 占大多数，平铺列表很难定位；同时给正式文章加分类徽标，和 memo 区分开
  const byYear = new Map();
  for (const p of _posts) {
    const year = p.date && !isNaN(p.date.getTime()) ? bjDay(p.date).slice(0, 4) : '更早';
    if (!byYear.has(year)) byYear.set(year, []);
    byYear.get(year).push(p);
  }
  const groups = [...byYear.entries()].map(([year, list]) => {
    const items = list.map(p => {
      const isMemo = p.type === 'memo';
      const title = isMemo ? `${site.author}: ${memoDisplayTitle(p)}` : p.title;
      const kind = isMemo || !p.category ? '' : `<span class="archive-kind">${escapeHtml(p.category)}</span>`;
      return `
  <a href="${withBase(`/archives/${p.slug}/`)}" class="archive-item${isMemo ? ' is-memo' : ''}">${kind}
    <span class="post-title">${escapeHtml(title)}</span>
    <span class="time">${p.dateText}</span>
  </a>`;
    }).join('');
    return `
<section class="archive-year" aria-labelledby="year-${year}">
  <h2 class="archive-year-label" id="year-${year}">
    <button class="archive-year-toggle" type="button" aria-expanded="true" aria-controls="year-${year}-list">
      <span class="archive-year-name">${year}</span><span>${list.length} 篇</span><i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
    </button>
  </h2>
  <div class="archive-year-collapse">
    <div class="archive-year-list" id="year-${year}-list">${items}
    </div>
  </div>
</section>`;
  }).join('');
  const html = headHtml(`Archives - ${site.name}`, { pagePath: '/archives/', extraHead: ARCHIVE_SUMMARY_CSS + ARCHIVE_CONFETTI_CSS }) + buildArchiveConfetti() + shellStart() + `
<h1 class="archive-title">Archives</h1>
${buildArchiveSummary()}${buildMonthlyChart()}<div class="archives-container">${groups}
</div>
` + shellEnd(ARCHIVE_SUMMARY_SCRIPT);
  return html;
}

function buildTaxonomyPage(kind, name, posts) {
  const items = posts.map(p => `
  <a href="${withBase(`/archives/${p.slug}/`)}" class="archive-item">
    <span class="post-title">${escapeHtml(p.type === 'memo' ? `${site.author}: ${memoDisplayTitle(p, 60)}` : p.title)}</span>
    <span class="time">${p.dateText}</span>
  </a>`).join('');
  const label = kind === 'category' ? `Category: ${name}` : `Tag: ${name}`;
  const path = kind === 'category'
    ? `/category/${encodeURIComponent(name)}/`
    : `/tag/${encodeURIComponent(name)}/`;
  const html = headHtml(`${label} - ${site.name}`, { pagePath: path, extraHead: ARCHIVE_CONFETTI_CSS }) + buildArchiveConfetti() + shellStart() + `
<h1 class="archive-title">${escapeHtml(label)}<span class="archive-count">${posts.length} 篇</span></h1>
<div class="archives-container">${items}
</div>
` + shellEnd();
  return html;
}

// ---------- 关于页「编年史」时间线 ----------
// 数据见 content/chronicle.json：date 可留空（留空则该条不显示时间），tag 可选。
const CHRONICLE_CSS = `<style>
    /* 导语与 About Me 正文同字号同缩进（.article-body / .about-intro 的 16px） */
    .about-chronicle-intro {
      margin: 0; padding: 18px 16px 0;
      color: var(--text-2); font-size: 1rem; line-height: 1.8;
    }
    .about-timeline { list-style: none; margin: 0; padding: 6px 16px 10px; }
    .about-timeline-item { display: flex; align-items: flex-start; }
    /* 时间列宽度取 ISO 日期的 10 字符（ch 随字体自适应），右对齐让日期紧贴左内边距；
       留空的日期仍占位，保证竖线与圆点对齐 */
    .about-timeline-time {
      flex: 0 0 10ch; width: 10ch; margin-right: 8px; padding-top: 3px;
      font-family: var(--mono); font-size: 12.5px; line-height: 1.6;
      color: var(--text-3); text-align: right; white-space: nowrap;
    }
    /* align-self: stretch 必须保留：flex 行默认 flex-start 会让这个空 span 高度塌成 0，
       ::before 的 top:0/bottom:0 竖线就整条消失（grid 布局时是默认拉伸的） */
    .about-timeline-mark {
      flex: 0 0 18px; width: 18px; align-self: stretch; margin-right: 10px; position: relative;
    }
    .about-timeline-mark::before {
      content: ''; position: absolute; left: 50%; top: 0; bottom: 0;
      width: 2px; margin-left: -1px; background: var(--rule);
    }
    .about-timeline-mark::after {
      content: ''; position: absolute; left: 50%; top: 6px;
      width: 9px; height: 9px; margin-left: -4.5px; border-radius: 50%;
      background: var(--accent); box-shadow: 0 0 0 3px var(--bg);
    }
    .about-timeline-item:first-child .about-timeline-mark::before { top: 12px; }
    .about-timeline-item:last-child .about-timeline-mark::before { bottom: auto; height: 11px; }
    .about-timeline-body { flex: 1 1 auto; min-width: 0; padding-bottom: 14px; }
    .about-timeline-item:last-child .about-timeline-body { padding-bottom: 0; }
    .about-timeline-head { margin: 0 0 2px; display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; }
    .about-timeline-title { font-weight: 600; color: var(--text); }
    .about-timeline-tag {
      padding: 1px 7px; border: 1px solid var(--rule); border-radius: 999px;
      font-size: 11.5px; line-height: 1.6; color: var(--text-3); white-space: nowrap;
    }
    .about-timeline-tag.is-fix { border-color: rgba(217,119,87,.5); color: #d97757; }
    .about-timeline-desc { margin: 0; color: var(--text-2); font-size: 1rem; line-height: 1.8; }
    @media (max-width: 640px) {
      .about-timeline-item {
        display: grid;
        grid-template-columns: 18px minmax(0, 1fr);
        grid-template-areas: "mark time" "mark body";
        column-gap: 10px; row-gap: 2px;
      }
      .about-timeline-mark { grid-area: mark; margin-right: 0; }
      .about-timeline-time {
        grid-area: time; flex: none; width: auto; margin: 0;
        text-align: left; padding-top: 0;
      }
      .about-timeline-body { grid-area: body; }
    }
  </style>`;

const CHRONICLE_TABS_CSS = `<style>
    /* Chronicle 的两个视图：建站历史 / 观影记录 */
    .about-chronicle .about-section-head { padding-top: 8px; padding-bottom: 8px; }
    .chronicle-tabs {
      display: flex; flex-wrap: wrap; gap: 8px;
      padding: 6px 16px 2px;
    }
    .chronicle-tab {
      appearance: none; cursor: pointer; font: inherit;
      padding: 5px 14px; border: 1px solid var(--rule); border-radius: 999px;
      background: transparent; color: var(--text-2); font-size: 13.5px; line-height: 1.7;
      transition: color .15s ease, border-color .15s ease, background-color .15s ease;
    }
    .chronicle-tab:hover { color: var(--text); border-color: var(--text-3); }
    .chronicle-tab.is-active {
      color: var(--text); border-color: rgba(217,119,87,.55); background: rgba(217,119,87,.10);
    }
    .chronicle-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .chronicle-panel[hidden] { display: none; }

    /* 观影记录：按年分组；年份标题本身是 <summary>，点击即可折叠/展开该年，默认全部展开 */
    .theatre-year-group { display: block; }
    .theatre-year {
      display: flex; align-items: baseline; gap: 8px;
      margin: 12px 16px 0; padding: 7px 0 5px;
      border-bottom: 1px solid var(--rule);
      font-size: 1.02rem; font-weight: 600; color: var(--text);
      cursor: pointer; list-style: none; user-select: none;
    }
    .theatre-year::-webkit-details-marker { display: none; }
    .theatre-year:hover { color: var(--accent); }
    .theatre-year:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
    .theatre-year-label { flex: 0 0 auto; }
    .theatre-year-count {
      flex: 1 1 auto;
      font-family: var(--mono); font-size: 11.5px; font-weight: 400; color: var(--text-3);
    }
    .theatre-year-chevron {
      flex: 0 0 auto; width: 7px; height: 7px; margin: 0 3px 2px 0;
      border-right: 1.5px solid var(--text-2); border-bottom: 1.5px solid var(--text-2);
      transform: rotate(45deg); transition: transform .18s ease;
    }
    .theatre-year-group:not([open]) .theatre-year-chevron { transform: rotate(-45deg); }
    .theatre-timeline { padding-top: 3px; }
    .theatre-entry { display: flex; align-items: flex-start; gap: 12px; }
    .theatre-poster {
      flex: 0 0 46px; width: 46px; height: 66px;
      display: flex; align-items: center; justify-content: center;
      border: 1px solid var(--rule); border-radius: 4px; overflow: hidden;
      background: var(--surface);
    }
    .theatre-poster img { display: block; width: 100%; height: 100%; object-fit: cover; }
    /* 封面取不到时（外链失效 / 镜像站没有图片代理）用书名首字占位，不留空洞 */
    .theatre-poster.is-fallback::after,
    .theatre-poster:not(:has(img))::after {
      content: attr(data-initial); font-size: 18px; font-weight: 600; color: var(--text-3);
    }
    .theatre-info { flex: 1 1 auto; min-width: 0; }
    .theatre-head {
      display: flex; align-items: baseline; flex-wrap: nowrap; gap: 4px 8px;
      margin: 0 0 3px;
    }
    /* 分类 / 片名 / 评分固定同一行：片名占据剩余宽度，过长时末尾省略，不再缩小字号 */
    .theatre-title {
      flex: 1 1 auto; min-width: 0;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-weight: 600; color: var(--text); text-decoration: none;
    }
    .theatre-title:hover { color: var(--accent); }
    .theatre-cat {
      flex: 0 0 auto;
      padding: 1px 7px; border: 1px solid var(--rule); border-radius: 999px;
      font-size: 11.5px; line-height: 1.6; color: var(--text-3); white-space: nowrap;
    }
    .theatre-cat.is-movie { border-color: rgba(217,119,87,.45); color: #d97757; }
    .theatre-cat.is-anime { border-color: rgba(106,153,208,.45); color: #6a99d0; }
    .theatre-cat.is-series { border-color: rgba(126,178,126,.45); color: #7eb27e; }
    .theatre-score {
      flex: 0 0 auto;
      font-family: var(--mono); font-size: 12.5px; color: #d97757; white-space: nowrap;
    }
    .theatre-meta { margin: 0; font-size: 0.86rem; line-height: 1.7; color: var(--text-3); }
    @media (max-width: 640px) {
      .about-chronicle .about-section-head { padding: 8px 12px; }
      .chronicle-tabs { padding: 6px 4px 2px; }
      .theatre-year { margin: 12px 4px 2px; }
      .theatre-year-group .about-timeline { padding-left: 4px; padding-right: 4px; }
      .theatre-entry { gap: 10px; }
      .theatre-poster { flex-basis: 40px; width: 40px; height: 58px; }
    }
  </style>`;

function renderChronicleItems(entries) {
  return entries.map((entry) => {
    const date = String(entry.date || '').trim();
    const tag = String(entry.tag || '').trim();
    const title = escapeHtml(String(entry.title || '').trim());
    const desc = String(entry.desc || '').trim();
    const timeHtml = `<span class="about-timeline-time">${date ? escapeHtml(date) : ''}</span>`;
    const tagHtml = tag
      ? `<span class="about-timeline-tag${tag === '修复' ? ' is-fix' : ''}">${escapeHtml(tag)}</span>`
      : '';
    const descHtml = desc ? `        <p class="about-timeline-desc">${escapeHtml(desc)}</p>\n` : '';
    return `    <li class="about-timeline-item">
      ${timeHtml}
      <span class="about-timeline-mark" aria-hidden="true"></span>
      <div class="about-timeline-body">
        <p class="about-timeline-head">${tagHtml}<span class="about-timeline-title">${title}</span></p>
${descHtml}      </div>
    </li>`;
  }).join('\n');
}

function buildChronicleSection() {
  const dataPath = join(CONTENT_DIR, 'chronicle.json');
  if (!existsSync(dataPath)) return '';
  let data;
  try {
    data = JSON.parse(readFileSync(dataPath, 'utf-8'));
  } catch (error) {
    console.warn(`[chronicle] content/chronicle.json 解析失败，已跳过编年史：${error.message}`);
    return '';
  }
  const entries = (Array.isArray(data.entries) ? data.entries : []).filter(e => e && (e.title || e.desc));
  if (!entries.length) return '';
  // 默认最新在上（desc）：数据文件按时间正序追加即可，渲染时倒序；order 填 "asc" 可改回旧在上。
  const order = String(data.order || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  const ordered = order === 'asc' ? entries : entries.slice().reverse();
  const intro = String(data.intro || '').trim();
  const introHtml = intro ? `  <p class="about-chronicle-intro">${escapeHtml(intro)}</p>\n` : '';
  const chroniclePanel = `${introHtml}  <ol class="about-timeline">
${renderChronicleItems(ordered)}
  </ol>
`;
  const theatrePanel = buildTheatrePanel();
  const title = escapeHtml(String(data.title || 'Chronicle'));
  if (!theatrePanel) {
    return `<section class="about-section about-chronicle">
  <div class="about-section-head">
    <h2>${title}</h2>
  </div>
${chroniclePanel}</section>
`;
  }
  return `<section class="about-section about-chronicle">
  <div class="about-section-head">
    <h2>${title}</h2>
  </div>
  <div class="chronicle-tabs" role="tablist" aria-label="Chronicle 视图">
    <button type="button" class="chronicle-tab is-active" role="tab" id="chrtab-site" aria-selected="true" aria-controls="chrpanel-site">建站历史</button>
    <button type="button" class="chronicle-tab" role="tab" id="chrtab-theatre" aria-selected="false" aria-controls="chrpanel-theatre" tabindex="-1">观影记录</button>
  </div>
  <div class="chronicle-panel" id="chrpanel-site" role="tabpanel" aria-labelledby="chrtab-site">
${chroniclePanel}  </div>
  <div class="chronicle-panel" id="chrpanel-theatre" role="tabpanel" aria-labelledby="chrtab-theatre" hidden>
${theatrePanel}  </div>
</section>
`;
}

// 观影记录：数据来自 content/theatre.json（scripts/fetch-theatre.mjs 从 Workspace 仓库抓取的精简快照）。
// 图片一律走外链，不下载到本地；时间线按观看日期（currentDate）倒序、按年分组。
const THEATRE_SOURCE = 'https://anthony-hcy.github.io/Workspace/';
function theatreImageUrl(image) {
  const src = String(image || '').trim();
  if (!src) return '';
  if (/^https?:\/\//i.test(src)) {
    // 豆瓣图床有防盗链（无 Referer/外来 Referer 都 418/403），走自己站点上的 /api/now-cover 代理；
    // GitHub Pages 镜像没有该接口，请求失败时由前端的首字占位兜底。
    if (/^https?:\/\/[^/]*douban(io)?\.com\//i.test(src)) {
      return withBase('/api/now-cover?u=' + encodeURIComponent(src));
    }
    return src;
  }
  return THEATRE_SOURCE + src.replace(/^\/+/, '');
}
function readTheatreItems() {
  const file = join(CONTENT_DIR, 'theatre.json');
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    const items = Array.isArray(raw) ? raw : (raw.items || []);
    return items
      .filter(it => it && it.title && (it.date || it.currentDate))
      .map(it => ({
        title: String(it.title).trim(),
        category: String(it.category || '').trim(),
        score: Number(it.score) || 0,
        year: Number(it.year) || 0,
        date: String(it.date || it.currentDate || '').slice(0, 10),
        image: theatreImageUrl(it.image),
        url: String(it.url || it.doubanUrl || '').trim(),
        director: (Array.isArray(it.director) ? it.director : []).filter(Boolean).slice(0, 2),
        tags: (Array.isArray(it.tags) ? it.tags : []).filter(Boolean).slice(0, 3),
        runtime: String(it.runtime || '').trim(),
        episodes: String(it.episodes || '').trim(),
      }))
      .filter(it => it.date)
      .sort((a, b) => b.date.localeCompare(a.date));
  } catch (e) {
    buildWarnings.push(`content/theatre.json 解析失败：${e.message}`);
    return [];
  }
}
function renderTheatreItem(it) {
  const catClass = it.category === '电影' ? 'is-movie'
    : it.category === '动画' ? 'is-anime'
    : it.category === '剧集' ? 'is-series' : '';
  const metaParts = [];
  if (it.director.length) metaParts.push(it.director.join(' / '));
  if (it.year) metaParts.push(String(it.year));
  if (it.episodes) metaParts.push(`${it.episodes} 集`);
  else if (it.runtime) metaParts.push(it.runtime);
  if (it.tags.length) metaParts.push(it.tags.join(' · '));
  const titleText = escapeHtml(it.title);
  const titleHtml = it.url
    ? `<a class="theatre-title" href="${escapeHtml(it.url)}" target="_blank" rel="noopener noreferrer" title="${titleText}">${titleText}</a>`
    : `<span class="theatre-title" title="${titleText}">${titleText}</span>`;
  const poster = it.image
    ? `<a class="theatre-poster" href="${escapeHtml(it.url || it.image)}" target="_blank" rel="noopener noreferrer" tabindex="-1" aria-hidden="true" data-initial="${escapeHtml(it.title.slice(0, 1))}"><img src="${escapeHtml(it.image)}" alt="" width="46" height="66" loading="lazy" decoding="async" referrerpolicy="same-origin" onerror="this.style.display='none';this.parentElement.classList.add('is-fallback')"></a>`
    : `<span class="theatre-poster" aria-hidden="true" data-initial="${escapeHtml(it.title.slice(0, 1))}"></span>`;
  return `    <li class="about-timeline-item theatre-item">
      <span class="about-timeline-time">${escapeHtml(it.date.slice(5))}</span>
      <span class="about-timeline-mark" aria-hidden="true"></span>
      <div class="about-timeline-body">
        <div class="theatre-entry">
          ${poster}
          <div class="theatre-info">
            <p class="theatre-head">${it.category ? `<span class="theatre-cat ${catClass}">${escapeHtml(it.category)}</span>` : ''}${titleHtml}${it.score ? `<span class="theatre-score">★ ${it.score.toFixed(1)}</span>` : ''}</p>
            ${metaParts.length ? `<p class="theatre-meta">${escapeHtml(metaParts.join(' · '))}</p>` : ''}
          </div>
        </div>
      </div>
    </li>`;
}
function buildTheatrePanel() {
  const items = readTheatreItems();
  if (!items.length) return '';
  const groups = [];
  for (const it of items) {
    const y = (it.date || '').slice(0, 4) || '未知';
    let g = groups[groups.length - 1];
    if (!g || g.year !== y) { g = { year: y, items: [] }; groups.push(g); }
    g.items.push(it);
  }
  const body = groups.map(g => `  <details class="theatre-year-group" open>
    <summary class="theatre-year">
      <span class="theatre-year-label">${escapeHtml(g.year)}</span>
      <span class="theatre-year-count">${g.items.length} 部</span>
      <span class="theatre-year-chevron" aria-hidden="true"></span>
    </summary>
    <ol class="about-timeline theatre-timeline">
${g.items.map(renderTheatreItem).join('\n')}
    </ol>
  </details>`).join('\n');
  return `${body}
`;
}

// 关于页「Now」：数据来自 content/now.json（手动维护；没有该文件就整块不渲染）
//   一条 = { kind: 'book'|'movie', label, title, sub, cover, rating, votes, url, source }
function readNowItems() {
  const file = join(CONTENT_DIR, 'now.json');
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    const items = Array.isArray(raw) ? raw : (raw.items || []);
    return items.filter(it => it && it.title && it.url);
  } catch (e) {
    buildWarnings.push(`content/now.json 解析失败：${e.message}`);
    return [];
  }
}

// 豆瓣 10 分制 → 5 颗星，用宽度裁切做半星
function nowStars(rating) {
  const pct = Math.max(0, Math.min(100, Math.round((Number(rating) / 10) * 100)));
  return `<span class="now-stars" aria-hidden="true"><span class="now-stars-base">★★★★★</span><span class="now-stars-fill" style="width:${pct}%">★★★★★</span></span>`;
}

// 首页卡片 / 文章页的浏览量：不蒜子按页面 URL 分桶，接口没法批量查，
// 所以用 scripts/fetch-views.mjs 抓一份快照存到 content/views.json，构建时直接读。
const VIEWS_FILE = join(CONTENT_DIR, 'views.json');
let _views = null;
function viewsMap() {
  if (_views) return _views;
  try { _views = JSON.parse(readFileSync(VIEWS_FILE, 'utf-8')).views || {}; } catch (e) { _views = {}; }
  return _views;
}
// 1.2k / 3.4万 这类缩写
function formatCount(n) {
  n = Number(n) || 0;
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(n);
}
// 首页卡片固定显示「浏览量」：没有快照的文章显示 –（整块消失会让两张卡的行内对齐不一致）
function viewsBadge(slug) {
  const n = viewsMap()[slug];
  const text = n ? formatCount(n) : '–';
  const title = n ? `${n} 次浏览` : '暂无浏览量数据';
  return `<span class="index-metric-btn index-metric-static card-views" title="${title}" aria-label="浏览量"><i class="fa-regular fa-eye" aria-hidden="true"></i><span class="card-metric-num">${text}</span></span>`;
}

function buildNowSection() {
  const items = readNowItems();
  if (!items.length) return '';
  const rows = items.map(it => {
    const isBook = it.kind === 'book';
    const label = isBook ? 'Reading' : 'Watching';
    const labelCn = it.label || (isBook ? '在读' : '在看');
    const rating = Number(it.rating) || 0;
    const votes = Number(it.votes) || 0;
    const votesText = votes >= 10000 ? `${(votes / 10000).toFixed(1)} 万` : String(votes);
    return `
    <a class="now-row" href="${escapeHtml(it.url)}" target="_blank" rel="noopener noreferrer">
      <span class="now-cover" data-initial="${escapeHtml(String(it.title || '·').slice(0, 1))}"><img src="${withBase(it.cover || '/logo.png')}" alt="${escapeHtml(labelCn)}${escapeHtml(it.title)}" width="200" height="278" loading="lazy" decoding="async" onerror="this.style.display='none';this.parentElement.classList.add('no-img')"></span>
      <span class="now-main">
        <span class="now-line"><span class="now-kind ${isBook ? 'is-reading' : 'is-watching'}">${label}</span><span class="now-title">${escapeHtml(it.title)}</span></span>
        ${it.sub ? `<span class="now-sub">${escapeHtml(it.sub)}</span>` : ''}
      </span>
      ${rating ? `<span class="now-rating">${nowStars(rating)}<b>${rating.toFixed(1)}</b>${votes ? `<span class="now-votes">${votesText} 人评价</span>` : ''}</span>` : '<span></span>'}
    </a>`;
  }).join('');
  return `<section class="about-section about-now-section">
  <div class="about-section-head">
    <h2>Now</h2>
  </div>
  <div class="now-list">${rows}
  </div>
</section>`;
}

// 写作热力图已按用户要求撤回（保留函数便于以后找回，当前不调用）
function buildHeatmapUnused() {
  const counts = Object.create(null);
  let total = 0;
  _posts.forEach(p => {
    if (!p.date) return;
    const d = new Date(p.date);
    const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    counts[key] = (counts[key] || 0) + 1;
    total++;
  });
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const start = new Date(today);
  start.setDate(start.getDate() - 364);
  start.setDate(start.getDate() - start.getDay()); // 从周日开始
  const cells = [];
  let maxDay = 0;
  let cur = new Date(start);
  let guard = 0;
  while (cur <= today && guard++ < 400) {
    const key = cur.getFullYear() + '-' + String(cur.getMonth() + 1).padStart(2, '0') + '-' + String(cur.getDate()).padStart(2, '0');
    const n = counts[key] || 0;
    if (n > maxDay) maxDay = n;
    const level = n === 0 ? 0 : n === 1 ? 1 : n === 2 ? 2 : n <= 4 ? 3 : 4;
    cells.push(`<span class="heat-cell" data-level="${level}" data-date="${key}" title="${key} · ${n ? n + ' 篇' : '没有更新'}"></span>`);
    cur.setDate(cur.getDate() + 1);
  }
  // 只在月初的第一格上方标注月份
  return `<section class="about-section about-heatmap-section">
  <div class="about-section-head">
    <h2>Writing Activity</h2>
    <span class="about-section-sub">过去一年 · ${total} 篇</span>
  </div>
  <div class="heatmap">
    <div class="heat-grid">${cells.join('')}</div>
    <div class="heat-legend"><span>少</span>${[0, 1, 2, 3, 4].map(l => `<span class="heat-cell" data-level="${l}"></span>`).join('')}<span>多</span></div>
  </div>
</section>`;
}

function buildAboutPage() {
  const mdPath = join(CONTENT_DIR, 'pages', 'about.md');
  const md = existsSync(mdPath) ? readFileSync(mdPath, 'utf-8').replace(/\r\n?/g, '\n') : '# About\n\n（还没有写关于页。）';
  const { body } = parseFrontmatter(md);
  const bodyHtml = renderMarkdown(body);
  const trackedUrls = _posts.map(p => `/archives/${p.slug}/`);
  const chronicleSection = buildChronicleSection();
  const scripts = `<script defer src="${withBase(`/assets/katex/katex.min.js`)}"></script>
<script defer src="${withBase(`/assets/katex/auto-render.min.js`)}"></script>
<script type="module" src="${withBase(`/assets/js/about.js?v=${hashAssetFile('assets/js/about.js')}`)}"></script>
<script defer src="${withBase(`/assets/js/like.js?v=${hashAssetFile('assets/js/like.js')}`)}"></script>`;
  const html = headHtml(`About - ${site.name}`, { pagePath: '/about/', extraHead: katexHead() + (chronicleSection ? CHRONICLE_CSS + CHRONICLE_TABS_CSS : '') + ARCHIVE_CONFETTI_CSS }) + buildArchiveConfetti() + shellStart() + `
<div class="about-page">
<div class="about-flower" aria-hidden="true">
  <span class="about-flower-text">日安!</span>
  <span class="about-flower-text">晚安~</span>
  <div class="about-flower-image"></div>
</div>
<section class="about-section">
  <div class="about-section-head">
    <h1>About Me</h1>
  </div>
  <article class="about-intro article-body pswp-gallery">
    ${bodyHtml}
  </article>
  <div class="article-like-row about-like-row">${likeButton('about')}</div>
</section>
<section class="about-section js-about-stats" data-running-since="${site.since}" data-tracked-urls='${JSON.stringify(trackedUrls)}'>
  <div class="about-section-head">
    <h2>Site Stats</h2>
  </div>
  <div class="about-stats-grid">
    <article class="about-stat-card">
      <p class="about-stat-label">Running Time</p>
      <p class="about-stat-value"><span class="js-about-runtime-value">--</span><small>days</small></p>
      <p class="about-stat-meta js-about-runtime-meta">--</p>
    </article>
    <article class="about-stat-card">
      <p class="about-stat-label">Posts</p>
      <p class="about-stat-value">${_posts.filter(p => p.type === 'post').length}</p>
      <p class="about-stat-meta">Long-form writings</p>
    </article>
    <article class="about-stat-card">
      <p class="about-stat-label">Memos</p>
      <p class="about-stat-value">${_posts.filter(p => p.type === 'memo').length}</p>
      <p class="about-stat-meta">Short updates</p>
    </article>
    <article class="about-stat-card">
      <p class="about-stat-label">Words</p>
      <p class="about-stat-value">${aboutWordsParts().value}<small>${aboutWordsParts().unit}</small></p>
      <p class="about-stat-meta">Posts &amp; memos</p>
    </article>
  </div>
</section>
${buildNowSection('b')}
${chronicleSection}
</div>` + shellEnd(scripts);
  return html;
}

// AI 日报：scripts/fetch-aihot.mjs 抓到的日报落到 content/aihot-daily.json；
// 构建时把它并进 dist/fcircle-data.json，让它像普通友链一样按日期排在朋友圈里
// （一天一期，不单独开版块，也不特别标注）。文件不存在就跳过。
function readAihotDaily() {
  const file = join(CONTENT_DIR, 'aihot-daily.json');
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    const items = (Array.isArray(raw.items) ? raw.items : [])
      .filter(it => it && it.url && it.title && it.date)
      .slice(0, 10);
    return items.length ? { updated: raw.updated || '', items } : null;
  } catch (e) {
    buildWarnings.push(`content/aihot-daily.json 解析失败：${e.message}`);
    return null;
  }
}

// 并进朋友圈数据：AIHOT 作为一位「订阅」出现在列表里，条目就是每天的日报。
function mergeAihotIntoFcircle() {
  const daily = readAihotDaily();
  if (!daily) return;
  const file = join(DIST, 'fcircle-data.json');
  if (!existsSync(file)) {
    buildWarnings.push('dist/fcircle-data.json 不存在，跳过 AI 日报合并');
    return;
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (e) {
    buildWarnings.push(`dist/fcircle-data.json 解析失败：${e.message}`);
    return;
  }
  const articles = Array.isArray(data.article_data) ? data.article_data : [];
  const seen = new Set(articles.map(a => String(a.link || '')));
  let added = 0;
  for (const it of daily.items) {
    if (seen.has(it.url)) continue;
    articles.push({
      floor: 0,
      title: it.title,
      created: it.date,
      updated: it.date,
      link: it.url,
      author: 'AIHOT 日报',
      avatar: '/assets/images/aihot.png',
    });
    added++;
  }
  if (!added) return;
  data.article_data = articles;
  if (data.statistical_data) {
    data.statistical_data.article_num = Number(data.statistical_data.article_num || 0) + added;
    data.statistical_data.friends_num = Number(data.statistical_data.friends_num || 0) + 1;
    data.statistical_data.active_num = Number(data.statistical_data.active_num || 0) + 1;
  }
  writeFileSync(file, JSON.stringify(data, null, 0) + '\n');
}

// 朋友圈页：memo 风格渲染友链聚合数据（data 由 fcircle-data.yml 采集生成，见 site-root/fcircle-data.json）
function buildFcirclePage() {
  const extraHead = `<style>
    .fcircle-head h2 { margin-bottom: 8px; }
    .fcircle-stats { display: flex; flex-wrap: wrap; gap: 8px 18px; margin: 8px 0 20px; font-size: 13px; color: var(--meta); }
    .fcircle-stat b { color: var(--text); font-weight: 600; }
    .fcircle-errors {
      margin: 0 0 20px; padding: 10px 14px;
      border: 1px solid var(--rule); border-left: 3px solid #d97757;
      background: rgba(217,119,87,.08); border-radius: 6px;
      font-size: 13px; color: var(--text-2); line-height: 1.7;
    }
    .fcircle-errors b { color: var(--text); font-weight: 600; }
    .fcircle-errors a { color: var(--text-2); text-decoration: underline; text-underline-offset: 2px; }
    .fcircle-errors a:hover { color: var(--accent); }
    .fcircle-empty { color: var(--meta); padding: 40px 0; text-align: center; }
    .fcircle-empty a { color: var(--accent); }
    .fcircle-block { margin-bottom: 30px; }
    .fcircle-block-head { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
    .fcircle-block-avatar {
      width: 40px; height: 40px; border-radius: 50%; object-fit: cover;
      flex-shrink: 0; border: 1px solid var(--rule);
    }
    .fcircle-block-author strong { font-size: 1.05rem; font-weight: 600; color: var(--text); }
    .fcircle-block-items {
      border-left: 3px solid var(--rule-light);
      padding-left: 14px;
      display: flex; flex-direction: column; gap: 10px;
    }
    .fcircle-item { display: flex; align-items: baseline; gap: 12px; line-height: 1.55; }
    .fcircle-item-date {
      font-size: 0.85rem; font-family: var(--mono); color: var(--text-3);
      flex-shrink: 0; min-width: 74px;
    }
    .fcircle-item-title { color: var(--text); }
    .fcircle-item-title:hover { color: var(--accent); }
    .fcircle-more {
      display: block; margin: 28px auto 0; padding: 8px 28px;
      border: 1px solid var(--rule); border-radius: 999px;
      background: transparent; color: var(--meta);
      font-family: inherit; font-size: 13px; letter-spacing: 0.18em; cursor: pointer;
      transition: all .18s ease;
    }
    .fcircle-more:hover { border-color: var(--accent); color: var(--accent); }
    .fcircle-end {
      margin-top: 28px; text-align: center;
      color: var(--text-3); font-size: 13px; letter-spacing: 0.18em;
    }
    .memo-avatar-letter {
      display: flex; align-items: center; justify-content: center;
      font-size: 17px; font-weight: 600;
      color: var(--accent-contrast, #fff); background: var(--accent);
    }
  </style>`;
  const scripts = `<script type="module" src="${withBase(`/assets/js/fcircle.js?v=${hashAssetFile('assets/js/fcircle.js')}`)}"></script>`;
  const html = headHtml(`Fcircle - ${site.name}`, { pagePath: '/fcircle/', extraHead: extraHead + ARCHIVE_CONFETTI_CSS }) + buildArchiveConfetti() + shellStart() + `
<section class="fcircle-section">
  <h1 class="sr-only">Fcircle · 朋友动态</h1>
  <div class="fcircle-head">
    <h2>Fcircle</h2>
  </div>
  <div class="fcircle-stats" id="fcircle-stats"></div>
  <div class="fcircle-errors" id="fcircle-errors" hidden></div>
  <div class="fcircle-list" id="fcircle-root"></div>
</section>
` + shellEnd(scripts);
  return html;
}

// ---------- ExSearch 索引（对齐原站格式：顶层仅 posts/pages，tags/categories 为对象数组） ----------
function buildSearchIndex() {
  const posts = _posts.map(p => ({
    // memo 标题与归档/分类/上下篇一致走 memoDisplayTitle：纯图片碎念不再显示成空白
    title: p.type === 'memo'
      ? `${site.author}: ${memoDisplayTitle(p, 60)}`
      : p.title,
    date: p.type === 'memo' ? p.dateText + ':00+08:00' : p.dateText + ' 10:00:00+08:00',
    path: withBase(`/archives/${p.slug}/`),
    // 索引正文去掉图片语法与 HTML 标签，否则结果摘要里会冒出 ![](/assets/…) 和 <span> 噪声
    text: excerptFrom(p.body.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/<[^>]+>/g, ' '), 4000)
      // 纯图片碎念正文为空，给个兜底摘要，搜索结果下面不至于一片空
      || (p.type === 'memo' ? memoDisplayTitle(p, 120) : (p.excerpt || '')),
    tags: p.tags.map(t => ({ name: t, slug: t, permalink: withBase(`/tag/${encodeURIComponent(t)}/`) })),
    categories: p.category ? [{ name: p.category, slug: p.category, permalink: withBase(`/category/${encodeURIComponent(p.category)}/`) }] : [],
  }));
  let aboutText = '';
  const aboutPath = join(CONTENT_DIR, 'pages', 'about.md');
  if (existsSync(aboutPath)) {
    const { body } = parseFrontmatter(readFileSync(aboutPath, 'utf-8'));
    aboutText = excerptFrom(body, 400);
  }
  const pages = [{ title: 'About', date: site.since + ' 10:00:00+08:00', path: withBase(`/about/`), text: aboutText, tags: [], categories: [] }];
  return JSON.stringify({ posts, pages });
}

// ---------- sitemap.xml / robots.txt ----------
function escapeXml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildSitemap() {
  const urls = new Set();
  urls.add(SITE_URL + '/');
  for (let page = 2; page <= totalPages; page++) urls.add(SITE_URL + `/page/${page}/`);
  urls.add(SITE_URL + '/archives/');
  urls.add(SITE_URL + '/about/');
  _posts.forEach(p => urls.add(SITE_URL + `/archives/${p.slug}/`));
  categoriesWithCount().forEach(c => urls.add(SITE_URL + `/category/${encodeURIComponent(c.name)}/`));
  tagsWithCount().forEach(t => urls.add(SITE_URL + `/tag/${encodeURIComponent(t.name)}/`));
  const now = new Date().toISOString();
  const items = [...urls].map(u =>
    `  <url><loc>${escapeXml(u)}</loc><lastmod>${now}</lastmod></url>`
  ).join('\n');
  return `<?xml version='1.0' encoding='UTF-8'?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</urlset>\n`;
}

function buildRobots() {
  return `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`;
}

// ---------- RSS 2.0 ----------
// README/使用指南一直写「RSS 暂未提供」；这里补最小实现：最近 20 条，含 memo。
function buildFeed() {
  const items = _posts.slice(0, 20).map(post => {
    const url = encodeURI(SITE_URL + `/archives/${post.slug}/`);
    // memo 没有标题：用「作者: 摘要」，纯图片 memo 摘要为空 → 退回日期，避免 RSS 里出现空标题
    const memoText = post.type === 'memo' ? excerptFrom(post.body.replace(/!\[[^\]]*\]\([^)]*\)/g, ''), 60) : '';
    const title = post.type === 'memo'
      ? (memoText ? `${site.author}: ${memoText}` : `${site.author} 的碎念 · ${post.dateText}`)
      : post.title;
    const description = post.excerpt || memoText || `图片动态（${post.dateText}）`;
    const pubDate = post.date ? new Date(post.date).toUTCString() : new Date().toUTCString();
    return `    <item>
      <title>${escapeXml(title)}</title>
      <link>${escapeXml(url)}</link>
      <guid isPermaLink="true">${escapeXml(url)}</guid>
      <pubDate>${pubDate}</pubDate>
      <category>${escapeXml(post.category || '未分类')}</category>
      <description>${escapeXml(description)}</description>
    </item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(site.name + ' - ' + site.subtitle)}</title>
    <link>${SITE_URL}/</link>
    <description>${escapeXml(site.description || site.subtitle)}</description>
    <language>${site.lang}</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <atom:link href="${SITE_URL}/rss.xml" rel="self" type="application/rss+xml"/>
${items}
  </channel>
</rss>
`;
}

// ---------- 404 ----------
function build404() {
  const recent = _posts.filter(p => p.type === 'post' && p.title).slice(0, 5);
  const recentList = recent.map(p => `    <li><a href="${withBase(`/archives/${p.slug}/`)}"><span class="not-found-title">${escapeHtml(p.title)}</span><time>${p.dateText}</time></a></li>`).join('\n');
  const html = headHtml(`页面不存在 - ${site.name}`, { pagePath: '/404.html', pageDescription: '这个地址没有对应的页面。', extraHead: ARCHIVE_CONFETTI_CSS }) + buildArchiveConfetti() + shellStart() + `
<h1 class="archive-title">404</h1>
<div class="not-found">
  <p class="not-found-lead">这个地址没有对应的页面，可能链接写错了，或者文章已经改名。</p>
  <p class="not-found-actions">
    <a class="not-found-btn" href="${withBase('/')}"><i class="fa-solid fa-house" aria-hidden="true"></i>回到首页</a>
    <a class="not-found-btn" href="${withBase('/archives/')}"><i class="fa-regular fa-folder-open" aria-hidden="true"></i>全部归档</a>
    <a class="not-found-btn" href="${withBase('/about/')}"><i class="fa-regular fa-circle-user" aria-hidden="true"></i>关于我</a>
  </p>
  ${recent.length ? `<h2 class="not-found-sub">最近更新</h2>
  <ul class="not-found-list">
${recentList}
  </ul>` : ''}
</div>
` + shellEnd();
  return html;
}

// ---------- 旧地址跳转页（无脚本，靠页面刷新指令 + 可见链接兜底） ----------
function buildRedirectPage(from, to) {
  const target = withBase(`/archives/${to}/`);
  return `<!DOCTYPE html>
<html lang="${site.lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="0; url=${target}">
  <link rel="canonical" href="${SITE_URL}${stripBase(target)}">
  <title>正在跳转 - ${site.name}</title>
  <style>body{font-family:'Times New Roman','LXGW WenKai Screen',serif;margin:3rem auto;max-width:560px;padding:0 1rem;line-height:1.8;color:#333}code{background:#f2f2f2;padding:2px 6px;border-radius:4px}</style>
</head>
<body>
  <p>这篇文章的地址已更新，正在为你跳转到新地址…</p>
  <p>原地址：<code>/archives/${from}/</code></p>
  <p><a href="${target}">如果页面没有自动跳转，点这里继续</a></p>
</body>
</html>`;
}

// Portal 管理页：与 about/archives 相同的博客框架（头部/侧边栏/页脚），主内容区挂载管理界面

const SF_DEMO_CSS = "<style>\n.sf-demo { max-width: 960px; }\n.sf-lead { color: var(--text-2); margin: 0 0 18px; line-height: 1.7; }\n.sf-h2 { margin: 26px 0 12px; font-size: 20px; }\n.sf-hint { font-weight: normal; font-size: 13px; color: var(--text-3); margin-left: 8px; }\n.sf-seasons { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }\n.sf-season { text-align: left; border: 1px solid var(--rule); background: var(--surface); color: var(--text); border-radius: 12px; padding: 12px; cursor: pointer; }\n.sf-season:hover { border-color: var(--accent); background: rgba(var(--accent-rgb), .08); }\n.sf-season.is-current { border-color: var(--accent); outline: 2px solid var(--accent); background: rgba(var(--accent-rgb), .16); }\n.sf-season.is-current strong { color: var(--accent); }\n.sf-season .sf-sw { display: block; height: 34px; border-radius: 8px; margin-bottom: 8px; }\n.sf-season strong { display: block; font-size: 15px; }\n.sf-season small { display: block; color: var(--text-3); font-size: 12px; margin-top: 3px; line-height: 1.4; }\n.sf-note { color: var(--text-3); font-size: 13px; line-height: 1.7; margin: 8px 0 0; }\n.sf-linkbtn { border: 1px solid var(--rule); border-radius: 999px; background: var(--surface); color: var(--text-2); cursor: pointer; padding: 2px 10px; font-size: 12px; }\n.sf-linkbtn:hover { border-color: var(--accent); color: var(--accent); }\n.sf-filter { margin: 10px 0 8px; font-size: 13px; color: var(--text-2); }\n.sf-filter select { border: 1px solid var(--rule); background: var(--surface); color: var(--text); border-radius: 6px; padding: 3px 6px; }\n.sf-tablewrap { overflow-x: auto; }\n.sf-ftable { width: 100%; border-collapse: collapse; font-size: 12px; }\n.sf-ftable th, .sf-ftable td { border-bottom: 1px solid var(--rule-light); padding: 6px 7px; text-align: left; vertical-align: top; }\n.sf-ftable th { color: var(--text-2); font-weight: 600; white-space: nowrap; }\n.sf-ftable .sf-msg { color: var(--text-3); font-size: 11px; white-space: pre-line; max-width: 260px; }\n.sf-ftable .sf-num { color: var(--text-3); width: 24px; }\n.sf-type { border: 1px solid var(--rule); border-radius: 999px; padding: 1px 6px; font-size: 11px; white-space: nowrap; }\n.sf-preview { white-space: nowrap; border: 1px solid var(--accent); border-radius: 999px; background: transparent; color: var(--accent); cursor: pointer; padding: 2px 10px; font-size: 12px; }\n.sf-preview:hover { background: var(--accent); color: var(--bg); }\n@media (max-width: 640px) { .sf-seasons { grid-template-columns: repeat(2, minmax(0, 1fr)); } .sf-ftable .sf-msg { display: none; } }\n</style>";

function buildSeasonFestivalPage() {
  const html = headHtml('四季 & 节日预览 - ' + site.name, {
    pagePath: '/season-festival-preview/',
    pageDescription: '本地预览页：四季换色与节日提醒卡片。',
    extraHead: '<meta name="robots" content="noindex">' + SF_DEMO_CSS,
  }) + shellStart() + `
<h1 class="archive-title">四季 &amp; 节日预览</h1>
<div class="sf-demo">
  <p class="sf-lead">本地预览页（noindex）。点上面的季节按钮，整页 CSS 变量会立刻换色；点节日的「预览」，左上角弹通知卡，带烟花的节日还会放烟花。</p>
  <h2 class="sf-h2">一、四季换色 <span class="sf-hint">当前：<b id="sf-season-now">…</b></span></h2>
  <div class="sf-seasons" id="sf-seasons">
    <button type="button" class="sf-season" data-season-btn="spring"><span class="sf-sw" style="background:#79b36a"></span><strong>春 · 新芽</strong><small>3-5 月 · 暗 #79b36a / 亮 #3f7a4a</small></button>
    <button type="button" class="sf-season" data-season-btn="summer"><span class="sf-sw" style="background:#58a6d8"></span><strong>夏 · 海风</strong><small>6-8 月 · 暗 #58a6d8 / 亮 #2a6c8e</small></button>
    <button type="button" class="sf-season" data-season-btn="autumn"><span class="sf-sw" style="background:#e07850"></span><strong>秋 · 暖枫</strong><small>9-11 月 · 暗 #e07850 / 亮 #b04e2d</small></button>
    <button type="button" class="sf-season" data-season-btn="winter"><span class="sf-sw" style="background:#8db4d6"></span><strong>冬 · 雾凇</strong><small>12-2 月 · 暗 #8db4d6 / 亮 #3f6d8f</small></button>
  </div>
  <p class="sf-note">也可以直接在 URL 加 <code>?season=spring</code>（或 summer / autumn / winter）固定；去掉就一直按北京月份自动（3-5 春、6-8 夏、9-11 秋、12-2 冬）。<button type="button" class="sf-linkbtn" id="sf-season-auto">回到自动</button></p>

  <h2 class="sf-h2">二、节日一览 <span class="sf-hint">共 <b id="sf-count">—</b> 条，其中 <b id="sf-fw-count">—</b> 条带全屏烟花 · 今天 <b id="sf-today">—</b></span></h2>
  <p class="sf-note">点「预览」= 左上角通知卡（10 秒自动消失）+（有烟花的）全屏烟花（暗色主题下更明显）；平时不用点，节日当天打开任意页面会自动弹。</p>
  <div class="sf-filter"><label>筛选：<select id="sf-filter"><option value="all">全部</option><option value="firework">只看有烟花</option><option value="none">只看无烟花</option></select></label></div>
  <div class="sf-tablewrap">
  <table class="sf-ftable" id="sf-ftable">
    <thead><tr><th>#</th><th>节日</th><th>日期</th><th>类型</th><th>烟花</th><th>预览</th></tr></thead>
    <tbody></tbody>
  </table>
  </div>
</div>
` + shellEnd("<script>\n(function () {\n  var META = { spring: ['春 · 新芽', '3-5 月'], summer: ['夏 · 海风', '6-8 月'], autumn: ['秋 · 暖枫', '9-11 月'], winter: ['冬 · 雾凇', '12-2 月'] };\n  function esc(x) { return String(x == null ? '' : x).replace(/[&<>\"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]; }); }\n  function syncSeason() {\n    var s = document.documentElement.getAttribute('data-season') || '';\n    var el = document.getElementById('sf-season-now');\n    if (el) el.textContent = (META[s] ? META[s][0] + '（' + META[s][1] + '）' : s) + (new URLSearchParams(location.search).get('season') ? ' · 手动' : ' · 按月份自动');\n    var btns = document.querySelectorAll('[data-season-btn]');\n    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('is-current', btns[i].getAttribute('data-season-btn') === s);\n  }\n  function init() {\n    var btns = document.querySelectorAll('[data-season-btn]');\n    for (var i = 0; i < btns.length; i++) btns[i].addEventListener('click', function () {\n      var id = this.getAttribute('data-season-btn');\n      document.documentElement.setAttribute('data-season', id);\n      try { var u = new URL(location.href); u.searchParams.set('season', id); history.replaceState(null, '', u); } catch (e) {}\n      syncSeason();\n    });\n    var auto = document.getElementById('sf-season-auto');\n    if (auto) auto.addEventListener('click', function () { try { var u = new URL(location.href); u.searchParams.delete('season'); location.href = u.toString(); } catch (e) {} });\n    syncSeason();\n\n    var hf = window.haelcyFestival;\n    var list = (hf && hf.list) || [];\n    var tb = document.querySelector('#sf-ftable tbody');\n    var count = document.getElementById('sf-count');\n    var fwcount = document.getElementById('sf-fw-count');\n    var todayEl = document.getElementById('sf-today');\n    if (count) count.textContent = String(list.length);\n    if (fwcount) fwcount.textContent = String(list.filter(function (f) { return f.celebrate; }).length);\n    if (todayEl) { var t = hf && hf.today ? hf.today() : null; todayEl.textContent = t ? (t.y + '-' + (t.m < 10 ? '0' : '') + t.m + '-' + (t.d < 10 ? '0' : '') + t.d) : ''; }\n    if (!tb || !hf) return;\n    list.forEach(function (f, i) {\n      var tr = document.createElement('tr');\n      tr.innerHTML = '<td class=\"sf-num\">' + (i + 1) + '</td>' +\n        '<td><strong>' + esc(f.title) + '</strong><div class=\"sf-msg\">' + esc(f.message || '').replace(/\\n/g, ' ') + '</div></td>' +\n        '<td>' + esc(hf.describe(f)) + '</td>' +\n        '<td><span class=\"sf-type\">' + esc(f.type || 'success') + '</span></td>' +\n        '<td>' + (f.celebrate ? '🎆' : '—') + '</td>' +\n        '<td><button type=\"button\" class=\"sf-preview\">预览</button></td>';\n      tr.querySelector('.sf-preview').addEventListener('click', function () { hf.preview(f.id); });\n      tr.dataset.celebrate = f.celebrate ? '1' : '0';\n      tb.appendChild(tr);\n    });\n    var sel = document.getElementById('sf-filter');\n    if (sel) sel.addEventListener('change', function () {\n      var v = sel.value;\n      var rows = tb.querySelectorAll('tr');\n      for (var k = 0; k < rows.length; k++) rows[k].style.display = (v === 'all' || (v === 'firework') === (rows[k].dataset.celebrate === '1')) ? '' : 'none';\n    });\n  }\n  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();\n})();\n</script>");
  return html;
}

function buildPortalPage() {
  // Portal 页被内容自动刷新排除（防止丢草稿），因此它的 css/js 必须带内容哈希指纹，
  // 否则部署后首次打开会命中 SW stale-while-revalidate 的旧缓存，一直跑旧代码。
  const v = '?v=' + hashAssetFile('assets/js/portal-view.js');
  // portal.css 实际发布的是 site-root/assets/portal.css（构建时 site-root 覆盖 static/assets 里的旧同名副本），
  // 所以哈希必须按真正发布的那份算，否则改了样式而 URL 不变 → 首次打开命中 SW 的旧缓存。
  const portalCssSrc = join(ROOT, 'site-root', 'assets', 'portal.css');
  const vcss = '?v=v' + hashContent(readFileSync(existsSync(portalCssSrc) ? portalCssSrc : join(ASSETS_SRC, 'assets', 'portal.css'), 'utf-8'));
  const extraHead = `<link rel="stylesheet" href="${withBase(`/assets/portal.css${vcss}`)}">
<meta name="theme-color" content="#f5f5f7">`;
  const scripts = `<script type="module" src="${withBase(`/assets/js/portal-view.js${v}`)}"></script>`;
  const html = headHtml(`Blog Portal - ${site.name}`, {
    pagePath: '/portal.html',
    bodyData: ' class="page-portal"',
    extraHead: extraHead,
    localOnly: true,
  }) + shellStart() + `
<div id="portal-root"></div>
` + shellEnd(scripts, false);
  return html;
}

// ---------- 写文件 ----------
// 站外链接统一补 rel="noopener noreferrer" + target="_blank" + class="ext-link"（CSS 加 ↗ 图标）
const EXTERNAL_HOST_RE = /^(?:https?:)?\/\/(?:[\w-]+\.)*(?:haelcy\.cn|anthony-hcy\.github\.io)(?::\d+)?(?:\/|$)/i;
function enhanceExternalLinks(html) {
  return html.replace(/<a\b[^>]*>/gi, tag => {
    const hrefMatch = /href="([^"]*)"/i.exec(tag);
    if (!hrefMatch) return tag;
    const href = hrefMatch[1];
    if (!/^https?:\/\//i.test(href) && !/^\/\//.test(href)) return tag;
    if (EXTERNAL_HOST_RE.test(href)) return tag;
    let out = tag;
    if (/\brel="/i.test(out)) {
      out = out.replace(/\brel="([^"]*)"/i, (m, v) => {
        const parts = v.split(/\s+/).filter(Boolean);
        if (!parts.includes('noopener')) parts.push('noopener');
        if (!parts.includes('noreferrer')) parts.push('noreferrer');
        return 'rel="' + parts.join(' ') + '"';
      });
    } else {
      out = out.replace(/>$/, ' rel="noopener noreferrer">');
    }
    if (!/\btarget="/i.test(out)) out = out.replace(/>$/, ' target="_blank">');
    if (/\bclass="/i.test(out)) out = out.replace(/\bclass="([^"]*)"/i, (m, v) => v.split(/\s+/).includes('ext-link') ? m : 'class="' + v + ' ext-link"');
    else out = out.replace(/>$/, ' class="ext-link">');
    return out;
  });
}

function writePage(relPath, content) {
  const abs = join(DIST, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  const isHtml = relPath.endsWith('.html');
  writeFileSync(abs, isHtml ? enhanceExternalLinks(content) : content, 'utf-8');
}

function copyDir(src, dest) {
  for (const name of readdirSync(src)) {
    const s = join(src, name);
    const d = join(dest, name);
    if (statSync(s).isDirectory()) {
      copyDir(s, d);
    } else {
      mkdirSync(dirname(d), { recursive: true });
      copyFileSync(s, d);
    }
  }
}

// 给 dist 里所有 JS 的相对模块导入（./xxx.js）加 ?v=<该文件内容哈希>：
// 被导入文件内容变了 → 导入方 URL 变化 → SW 缓存失效拿到新代码；没变 → URL 不变不重下
function versionAssetImports(dir) {
  for (const name of readdirSync(dir)) {
    const s = join(dir, name);
    if (statSync(s).isDirectory()) { versionAssetImports(s); continue; }
    if (!name.endsWith('.js')) continue;
    let src = readFileSync(s, 'utf-8');
    const out = src.replace(/(from\s+['"])(\.[^'"]+\.js)(['"])/g, (m, p1, p2, p3) => {
      if (p2.includes('?')) return m;
      // 导入路径相对 dist/assets/js/ 下的当前文件，映射回 static/assets/js/ 源文件算哈希
      const srcRel = 'assets/js/' + normalize(join(dirname(name), p2)).replace(/\\/g, '/');
      return `${p1}${p2}?v=${hashAssetFile(srcRel)}${p3}`;
    });
    if (out !== src) writeFileSync(s, out, 'utf-8');
  }
}

// 构建前置：把浅克隆补成完整历史。
// 「修改时间」由 git 提交历史算出（gitUpdatedDates()），而 Vercel / GitHub Actions 默认浅克隆，
// 历史不全时脚本会整站跳过 → 线上只剩创建时间。这一步自动 `git fetch --unshallow`，
// 所以「改完直接 push」「手机 Portal 改文章」都不需要任何手工操作。
// 失败也不阻断：build.mjs 会退回 content/updated.json 快照。
function ensureFullGitHistory() {
  if (process.env.SKIP_UNSHALLOW === '1') return;
  if (!existsSync('.git')) {
    console.log('[git] 无 .git（源码包构建），修改时间改用 content/updated.json 快照');
    return;
  }
  const q = spawnSync('git', ['rev-parse', '--is-shallow-repository'], { encoding: 'utf8', timeout: 30000 });
  if (q.status !== 0 || String(q.stdout).trim() !== 'true') return;
  console.log('[git] 检测到浅克隆，补全历史中（git fetch --unshallow）…');
  const f = spawnSync('git', ['fetch', '--unshallow', '--tags', '--quiet'], { encoding: 'utf8', timeout: 240000 });
  if (f.status === 0) console.log('[git] 历史补全完成，修改时间按 git 历史精确计算');
  else console.log('[git] 补全失败，改用 updated.json 快照兜底：' + String(f.stderr || '').trim().split('\n').slice(-1)[0]);
}

// ---------- 主流程 ----------
ensureFullGitHistory();
// 实况视频 H.264 兼容版（桌面端播放）：在页面渲染前转码，页面据此输出 data-avc-src
tryTranscodeLiveVideos();
// 480px 缩略图（手机小屏加载不卡）：渲染前生成，页面据此输出 srcset
tryMakeThumbnails();

_posts = loadPosts();
assignMemoAvatars(_posts);
// 搜索索引按内容取哈希文件名，避免任何层级的缓存发出旧索引
EXSEARCH_HASH = 'search-index-' + createHash('sha1').update(buildSearchIndex()).digest('hex').slice(0, 8);
const totalPages = Math.max(1, Math.ceil(_posts.length / PAGE_SIZE));

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

// 首页 + 分页
for (let page = 1; page <= totalPages; page++) {
  const slice = _posts.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const html = buildIndexPage(slice, page, totalPages);
  if (page === 1) writePage('index.html', html);
  else writePage(`page/${page}/index.html`, html);
}

// 文章页（memo 用 memo-page 结构，含上一篇/下一篇导航）
for (let i = 0; i < _posts.length; i++) {
  const post = _posts[i];
  const prev = i + 1 < _posts.length ? _posts[i + 1] : null;
  const next = i - 1 >= 0 ? _posts[i - 1] : null;
  const html = post.type === 'memo'
    ? buildMemoPage(post, prev, next)
    : buildPostPage(post, prev, next);
  writePage(`archives/${post.slug}/index.html`, html);
}

// 旧地址跳转页（改 slug 后保持旧链接可用）
for (const [from, to] of Object.entries(REDIRECTS)) {
  writePage(`archives/${from}/index.html`, buildRedirectPage(from, to));
}

// 归档
writePage('archives/index.html', buildArchivesPage());

// 分类页
for (const cat of categoriesWithCount()) {
  const posts = _posts.filter(p => p.category === cat.name);
  writePage(`category/${cat.name}/index.html`, buildTaxonomyPage('category', cat.name, posts));
}

// 标签页
for (const tag of tagsWithCount()) {
  const posts = _posts.filter(p => p.tags.includes(tag.name));
  writePage(`tag/${tag.name}/index.html`, buildTaxonomyPage('tag', tag.name, posts));
}

// 关于页
writePage('about/index.html', buildAboutPage());

// 朋友圈页
writePage('fcircle/index.html', buildFcirclePage());

// 其他
writePage('404.html', build404());
writePage('season-festival-preview/index.html', buildSeasonFestivalPage());
writePage('portal.html', buildPortalPage());
writePage(`${EXSEARCH_HASH}.json`, buildSearchIndex());
writePage('version.json', JSON.stringify({ v: BUILD_VERSION }));
writePage('sitemap.xml', buildSitemap());
writePage('robots.txt', buildRobots());
writePage('rss.xml', buildFeed());

// 静态资源（static/assets 内容 → dist/assets，site-root 内容 → dist/）
copyDir(join(ASSETS_SRC, 'assets'), join(DIST, 'assets'));
versionAssetImports(join(DIST, 'assets/js'));
copyDir(join(ROOT, 'site-root'), DIST);
// site-root 是逐字节拷贝的，其中的绝对路径必须按当前部署前缀改写，
// 否则迁到根路径后 PWA manifest 会指向 /Blog/icons/*.png（404）、start_url 也错。
rewriteSiteRootAbsolutePaths();
// AI 日报并进朋友圈数据（须在 site-root 拷贝与路径改写之后）
mergeAihotIntoFcircle();

// 把 site-root 拷进来的文本文件里形如 "/Blog/xxx" 的绝对路径换成当前部署前缀。
// （.js 不在此列：site-root 下的 JS 只用相对路径，避免误改已做内容哈希的资源）
function rewriteSiteRootAbsolutePaths() {
  const exts = ['.webmanifest', '.json', '.txt', '.html'];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) { visit(abs); continue; }
      if (!exts.some(ext => entry.name.endsWith(ext))) continue;
      const raw = readFileSync(abs, 'utf-8');
      if (!raw.includes('"/Blog/')) continue;
      const patched = raw.replace(/"(\/Blog\/[^"]*)"/g, (m, q) => `"${withBase(stripBase(q))}"`);
      if (patched !== raw) writeFileSync(abs, patched);
    }
  };
  visit(DIST);
}

// 双链图片解析错误：全部页面写完后统一报错并中止（防止 ![[...]] 原样上线）
if (buildErrors.length) {
  console.error('\n构建中止：正文引用的双链/裸文件名图片无法解析，会把 ![[...]] 原样输出到页面。');
  buildErrors.forEach(e => console.error('  ✗ ' + e));
  process.exit(1);
}

// 非致命告警：不影响构建结果
if (buildWarnings.length) {
  console.warn(`\n⚠ 有 ${buildWarnings.length} 条图片告警（不影响构建）：`);
  buildWarnings.forEach(w => console.warn('  · ' + w));
}

console.log(`Build complete: ${_posts.length} posts, ${totalPages} pages -> dist/`);
