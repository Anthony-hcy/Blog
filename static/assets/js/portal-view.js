/* Blog Portal — 站内管理视图（随笔式编辑器）
   通过 #/portal hash 在博客任意页面挂载管理界面，保留侧边栏/顶栏 */
(function () {
  'use strict';

  // ---------- 基础常量 ----------
  var LS = {
    token: 'portal_auth_token',
    email: 'portal_auth_email',
    repo: 'portal_repo',
    author: 'portal_author',
    post_cache: 'portal_posts_cache_v1',
  };
  var API = 'https://api.github.com';
  var POSTS_DIR = 'content/posts';
  var IMG_DIR = 'static/assets/img';
  var WORKFLOW = 'deploy.yml';
  var IMG_EXT = /\.(png|jpe?g|gif|webp|svg|avif)$/i;

  // 站点基础路径（/Blog/ 或 /），用于图片 URL 与 marked 动态加载
  // 以脚本自身 src 反推站点根（portal.html 位于站点根，两种部署都正确）
  var BASE = siteBaseFromScript();
  if (!BASE) {
    BASE = (location.pathname.match(/^(\/[^/]+)?\//) || ['', '/'])[1] || '/';
  }
  if (BASE.charAt(BASE.length - 1) !== '/') BASE += '/';
  function siteBaseFromScript() {
    try {
      var scripts = document.getElementsByTagName('script');
      for (var i = 0; i < scripts.length; i++) {
        var src = scripts[i].getAttribute('src') || '';
        if (src.indexOf('/assets/js/') < 0) continue;
        var path = new URL(src, location.href).pathname;
        var k = path.indexOf('/assets/js/');
        if (k >= 0) return path.slice(0, k + 1);
      }
    } catch (e) { /* 取不到就退回下面的兜底 */ }
    return '';
  }
  var ASSET_PREFIX = BASE + 'assets/img/';
  var PORTAL_HASH = '#/portal';

  // ---------- 状态 ----------
  var state = { token: '', repo: '', author: '' };
  var currentTab = 'posts';
  var editingSlug = null;
  var editingDate = '';   // 正在编辑的文章原时间（编辑 memo 时保留原时间）
  var editingType = '';   // 正在编辑的文章原类型（memo|post），防止跨模式误覆盖
  var editMode = 'post'; // post | memo
  var allPosts = [];
  var allImages = [];
  var imagePage = 1;
  var IMAGE_PAGE_SIZE = 8;
  var pendingEditorImages = [];
  var localDeleted = {}; // 已删除图片的墓碑：GitHub 目录缓存会让已删图片在列表刷新时短暂复活，用它挡住
  var editorView = 'edit'; // 编辑 | 预览
  var memoPhotos = []; // 说说模式的图片列表 [{url, name}]

  // 位置由作者手动输入，无自动定位（高德服务已整体移除）
  var portalRoot = null;
  var cssLoaded = false;
  var markedLib = null;

  // ---------- 工具 ----------
  function $(id) { return document.getElementById(id); }

  function toast(msg, isError) {
    var t = document.querySelector('#portal-root .portal-toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.toggle('is-error', !!isError);
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.hidden = true; }, 3200);
  }

  function readLS(key) { try { return localStorage.getItem(key) || ''; } catch (_) { return ''; } }
  function writeLS(key, val) { try { localStorage.setItem(key, val); } catch (_) {} }
  function clearLS(key) { try { localStorage.removeItem(key); } catch (_) {} }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function safeSlug(s) {
    return String(s || '').trim().replace(/[^a-zA-Z0-9\-_]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  // 时间框：未选值时用自绘「yy/mm/dd --:--」盖住系统占位（原生控件空态格式由系统渲染，改不了）
  function syncDatePlaceholder() {
    var input = portalRoot.querySelector('#edit-date');
    var ph = portalRoot.querySelector('#edit-date-ph');
    if (!input || !ph) return;
    var empty = !input.value;
    input.classList.toggle('is-empty', empty);
    ph.classList.toggle('is-visible', empty);
  }

  function imgUrl(repoPath) {
    return ASSET_PREFIX + repoPath.replace(IMG_DIR + '/', '');
  }

  // GitHub raw 直链（上传后立即可显示；正文 Markdown 仍用站点路径）
  function rawImgUrl(repoPath) {
    return 'https://raw.githubusercontent.com/' + state.repo + '/main/' + encodeRepoPath(repoPath);
  }

  function cdnImgUrl(repoPath) {
    return 'https://cdn.jsdelivr.net/gh/' + state.repo + '@main/' + encodeRepoPath(repoPath);
  }

  function encodeRepoPath(repoPath) {
    return String(repoPath || '').split('/').map(encodeURIComponent).join('/');
  }

  // 日期序号命名：2026.09.04-01、-02……（同批次连续递增）
  var _datedSeq = { prefix: '', next: 1 };
  function datedName(ext) {
    var d = new Date();
    var pad = function (n) { return n < 10 ? '0' + n : String(n); };
    var prefix = d.getFullYear() + '.' + pad(d.getMonth() + 1) + '.' + pad(d.getDate());
    if (_datedSeq.prefix !== prefix) {
      var max = 0;
      allImages.forEach(function (img) {
        var m = img.name.match(new RegExp('^' + prefix.replace(/\./g, '\\.') + '-(\\d+)\\.'));
        if (m) max = Math.max(max, parseInt(m[1], 10));
      });
      _datedSeq.prefix = prefix;
      _datedSeq.next = max + 1;
    }
    var safeExt = (ext || 'png').toLowerCase().replace(/[^a-z0-9]/g, '');
    return prefix + '-' + pad(_datedSeq.next++) + '.' + safeExt;
  }

  // ---------- GitHub API ----------
  function gh(path, options) {
    options = options || {};
    var method = options.method || 'GET';
    var maxAttempts = method === 'GET' ? 3 : 1;
    var requestBody = options.body;
    var headers = {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + state.token,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (requestBody && typeof requestBody !== 'string') {
      headers['Content-Type'] = 'application/json';
      requestBody = JSON.stringify(requestBody);
    }

    function attempt(attemptNo) {
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      // 大文件（实况视频等）上传慢，放宽请求超时
      var bodySize = typeof requestBody === 'string' ? requestBody.length : 0;
      var timeoutMs = bodySize > 1500000 ? 60000 : 15000;
      var timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs) : null;
      return fetch(API + path, {
        method: method,
        headers: headers,
        body: requestBody,
        cache: method === 'GET' ? 'no-store' : 'default',
        signal: controller ? controller.signal : undefined,
      }).then(function (res) {
        if (timer) clearTimeout(timer);
        if (res.status === 204) return {};
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) {
            var msg = (data && data.message) || ('HTTP ' + res.status);
            var err = new Error(msg);
            err.status = res.status;
            throw err;
          }
          return data;
        });
      }).catch(function (err) {
        if (timer) clearTimeout(timer);
        var retryable = !err.status || err.status === 408 || err.status === 429 || err.status >= 500;
        if (retryable && attemptNo < maxAttempts) {
          return new Promise(function (resolve) {
            setTimeout(resolve, 600 * attemptNo);
          }).then(function () { return attempt(attemptNo + 1); });
        }
        if (!err.status) {
          throw new Error('连接 GitHub 超时，请检查网络后重试');
        }
        throw err;
      });
    }

    return attempt(1);
  }

  function listDir(path) { return gh('/repos/' + state.repo + '/contents/' + path); }
  function getFile(path) { return gh('/repos/' + state.repo + '/contents/' + path); }

  function deleteFile(path, message, sha) {
    return gh('/repos/' + state.repo + '/contents/' + path, {
      method: 'DELETE',
      body: { message: message, sha: sha },
    });
  }

  function dataUrlBase64(dataUrl) {
    return String(dataUrl || '').split(',')[1] || '';
  }

  function commitRepoFiles(files, message) {
    var repoRoot = '/repos/' + state.repo;
    var headSha = '';
    var baseTreeSha = '';
    return gh(repoRoot + '/git/ref/heads/main').then(function (ref) {
      headSha = ref.object && ref.object.sha;
      if (!headSha) throw new Error('无法读取 main 分支');
      return gh(repoRoot + '/git/commits/' + headSha);
    }).then(function (commit) {
      baseTreeSha = commit.tree && commit.tree.sha;
      if (!baseTreeSha) throw new Error('无法读取仓库目录');
      return Promise.all(files.map(function (file) {
        var body = file.dataUrl
          ? { content: dataUrlBase64(file.dataUrl), encoding: 'base64' }
          : { content: String(file.content || ''), encoding: 'utf-8' };
        return gh(repoRoot + '/git/blobs', { method: 'POST', body: body }).then(function (blob) {
          return { path: file.path, mode: '100644', type: 'blob', sha: blob.sha };
        });
      }));
    }).then(function (entries) {
      return gh(repoRoot + '/git/trees', {
        method: 'POST',
        body: { base_tree: baseTreeSha, tree: entries },
      });
    }).then(function (tree) {
      return gh(repoRoot + '/git/commits', {
        method: 'POST',
        body: { message: message, tree: tree.sha, parents: [headSha] },
      });
    }).then(function (commit) {
      return gh(repoRoot + '/git/refs/heads/main', {
        method: 'PATCH',
        body: { sha: commit.sha, force: false },
      }).then(function () { return commit; });
    });
  }

  function mapLimit(items, limit, mapper) {
    var results = new Array(items.length);
    var nextIndex = 0;
    function worker() {
      var index = nextIndex++;
      if (index >= items.length) return Promise.resolve();
      return Promise.resolve(mapper(items[index], index)).then(function (value) {
        results[index] = value;
        return worker();
      });
    }
    var workers = [];
    for (var i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
    return Promise.all(workers).then(function () { return results; });
  }

  // ---------- frontmatter ----------
  function buildPostMarkdown(data) {
    var lines = ['---'];
    lines.push('title: ' + data.title);
    lines.push('date: ' + data.date);
    lines.push('slug: ' + data.slug);
    lines.push('type: ' + data.type);
    if (data.category) lines.push('category: ' + data.category);
    if (data.tags && data.tags.length) lines.push('tags: [' + data.tags.join(', ') + ']');
    if (data.excerpt) lines.push('excerpt: ' + data.excerpt);
    if (data.banner) lines.push('banner: ' + data.banner);
    if (data.location) lines.push('location: ' + data.location);
    lines.push('draft: false');
    lines.push('---');
    lines.push('');
    lines.push(data.body || '');
    return lines.join('\n');
  }

  function parseFrontmatter(raw) {
    var data = {};
    var body = raw;
    var fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (fm) {
      fm[1].split(/\r?\n/).forEach(function (line) {
        var idx = line.indexOf(':');
        if (idx < 0) return;
        var key = line.slice(0, idx).trim();
        var val = line.slice(idx + 1).trim();
        if (/^\[.*\]$/.test(val)) {
          val = val.slice(1, -1).split(',').map(function (s) { return s.trim().replace(/^['"]|['"]$/g, ''); }).filter(Boolean);
        } else {
          val = val.replace(/^['"]|['"]$/g, '');
        }
        data[key] = val;
      });
      body = raw.slice(fm[0].length);
    }
    return { data: data, body: body.replace(/^\r?\n/, '') };
  }

  // ---------- 动态加载 marked ----------
  function loadMarked() {
    if (markedLib) return Promise.resolve(markedLib);
    return import(BASE + 'assets/marked.esm.js').then(function (m) {
      markedLib = m.marked;
      if (markedLib.setOptions) markedLib.setOptions({ gfm: true, breaks: true }); // 与博客构建渲染一致：单换行换行
      return markedLib;
    }).catch(function () {
      return null;
    });
  }

  // ---------- 注入样式 ----------
  function ensureCss() {
    if (cssLoaded) return;
    cssLoaded = true;
    // 页面本身已用「带内容哈希」的 URL 引过 portal.css（见 build.mjs 的 buildPortalPage），
    // 这里直接复用，避免再插一份不带哈希的副本被浏览器缓存数小时导致样式改动不生效。
    if (!document.querySelector('link[href*="assets/portal.css"]')) {
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = BASE + 'assets/portal.css';
      document.head.appendChild(link);
    }
    var style = document.createElement('style');
    style.textContent = [
      '#portal-root { --p-bg:#f5f5f7; --p-card:#fff; --p-text:#1c1c1e; --p-text-2:#6e6e73; --p-text-3:#aeaeb2; --p-accent:#0a84ff; --p-danger:#ff3b30; --p-border:#e5e5ea; --p-btn-bg:#f2f2f7; --p-radius:12px; }',
      // 后台工具页是独立浅色布局：在暗色站壳里也保持一块浅色、可读的卡片，避免标题和正文继承站点浅色文字。
      '#portal-root { background: var(--p-bg); border-radius: 16px; padding: 16px; color: var(--p-text); box-shadow: 0 8px 30px rgba(0,0,0,.25); }',
      // 后台工具页也遵守全站统一字体：中文霞鹜、英文数字 Times New Roman。
      '#portal-root { font-family: var(--font-main); }',
      '#portal-root .portal-view { display:none; }',
      '#portal-root .portal-view.is-active { display:block; }',
      '#portal-root [hidden] { display:none !important; }',
      '#portal-root .editor-view-row { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px; }',
      '#portal-root .view-switch { display:flex; border:1px solid var(--p-border); border-radius:9px; overflow:hidden; }',
      '#portal-root .view-btn { min-width:64px; padding:8px 12px; text-align:center; border:0; background:var(--p-btn-bg); cursor:pointer; font-size:14px; color:var(--p-text-2); }',
      '#portal-root .view-switch .view-btn.is-active { background:var(--p-card); color:var(--p-accent); font-weight:600; }',
      '#portal-root .view-switch .view-btn + .view-btn { border-left:1px solid var(--p-border); }',
      '#portal-root .editor-view-row > .view-btn { min-width:44px; border:1px solid var(--p-border); border-radius:9px; background:var(--p-btn-bg); color:var(--p-text); font-size:15px; }',
      '#portal-root .editor-view-row > .view-btn:hover { border-color:var(--p-accent); color:var(--p-accent); }',
      '#portal-root .edit-body { width:100%; min-height:320px; border:1px solid var(--p-border); border-radius:10px; padding:14px 16px; background:var(--p-card); color:var(--p-text); font-family:var(--font-main); font-size:14px; line-height:1.7; outline:none; resize:vertical; }',
      '#portal-root .edit-body:focus { border-color:var(--p-accent); }',
      '#portal-root .editor-preview-md { border:1px solid var(--p-border); border-radius:10px; padding:14px 16px; min-height:320px; background:var(--p-card); font-size:15px; line-height:1.8; color:var(--p-text); word-break:break-word; overflow-wrap:anywhere; }',
      '#portal-root .editor-preview-md img { max-width:100%; border-radius:8px; margin:0.4em 0; }',
      '#portal-root .editor-preview-md pre { background:var(--p-bg); border:1px solid var(--p-border); border-radius:8px; padding:12px; overflow-x:auto; margin:0.8em 0; }',
      '#portal-root .editor-preview-md code { font-family:var(--font-main); font-size:13px; }',
      '#portal-root .editor-preview-md pre code { background:none; padding:0; }',
      '#portal-root .editor-preview-md blockquote { border-left:3px solid var(--p-accent); margin:0.8em 0; padding:4px 14px; color:var(--p-text-2); background:var(--p-bg); border-radius:0 8px 8px 0; }',
      '#portal-root .editor-preview-md table { border-collapse:collapse; margin:0.8em 0; }',
      '#portal-root .editor-preview-md th, #portal-root .editor-preview-md td { border:1px solid var(--p-border); padding:6px 10px; }',
      '#portal-root .edit-card { padding:20px 18px 18px; }',
      '#portal-root .memo-composer { background:var(--p-card); border:1px solid var(--p-border); border-radius:var(--p-radius); padding:8px 12px 16px; margin-bottom:14px; box-shadow:0 1px 3px rgba(0,0,0,.04); }',
      '#portal-root .memo-topbar { display:flex; justify-content:space-between; align-items:center; margin:0 -8px 6px; }',
      '#portal-root .memo-topbar-btn { background:none; border:0; padding:6px 2px; font-size:16px; color:var(--p-text); cursor:pointer; }',
      '#portal-root .memo-publish-btn { background:#07c160; border:0; color:#fff; font-size:15px; font-weight:600; padding:9px 26px; border-radius:9px; cursor:pointer; }',
      '#portal-root .memo-publish-btn:disabled { opacity:.45; cursor:default; }',
      '#portal-root .memo-textarea { width:100%; min-height:150px; border:0; outline:none; resize:vertical; background:transparent; color:var(--p-text); font-family:inherit; font-size:17px; line-height:1.7; resize:none; }',
      '#portal-root .memo-photos { display:grid; grid-template-columns:repeat(3,1fr); gap:6px; margin-top:6px; }',
      '#portal-root .memo-photos .memo-photo { position:relative; }',
      '#portal-root .memo-photos .memo-photo img { width:100%; aspect-ratio:1/1; object-fit:cover; border-radius:6px; display:block; }',
      '#portal-root .memo-photos .memo-photo-rm { position:absolute; top:-6px; right:-6px; width:22px; height:22px; border-radius:50%; border:0; background:var(--p-danger); color:#fff; cursor:pointer; font-size:12px; line-height:1; }',
      '#portal-root .memo-photo-add { aspect-ratio:1/1; background:var(--p-btn-bg); border-radius:6px; display:flex; align-items:center; justify-content:center; cursor:pointer; font-size:26px; color:var(--p-text-3); }',
      '#portal-root .memo-photo-add:hover { color:var(--p-accent); }',
      '#portal-root .memo-loc-row { display:flex; align-items:center; gap:10px; margin-top:14px; padding-top:12px; border-top:1px solid var(--p-border); color:var(--p-text-3); }',
      '#portal-root .memo-tag-row { margin-top:8px; padding-top:0; border-top:0; }',
      '#portal-root .memo-dir-row { margin-top:8px; padding-top:0; border-top:0; }',
      '#portal-root .memo-dir-label { flex:0 0 auto; color:var(--p-text-3); font-size:14px; }',
      '#portal-root .memo-dir-select { flex:0 0 auto; min-width:100px; padding:4px 6px; border:1px solid var(--p-border); border-radius:6px; background:var(--p-btn-bg); color:var(--p-text); font-size:14px; font-family:inherit; cursor:pointer; }',
      '#portal-root .memo-loc-input { flex:1; border:0; outline:none; background:transparent; font-size:15px; color:var(--p-text); }',
      '#portal-root .memo-loc-input::placeholder { color:var(--p-text-3); }',
      '#portal-root .memo-loc-btn { background:none; border:0; padding:4px 6px; color:var(--p-accent); cursor:pointer; font-size:15px; }',
      '#portal-root .memo-loc-btn:disabled { opacity:.5; cursor:default; }',
      '#portal-root #btn-upload { min-width:44px; border:1px solid var(--p-border); border-radius:9px; background:var(--p-btn-bg); color:var(--p-text); font-size:15px; }',
      '#portal-root #btn-upload:hover { border-color:var(--p-accent); color:var(--p-accent); }',
      '#portal-root .build-chip { display:inline-flex; align-items:center; margin:0 0 12px; padding:5px 12px; border-radius:999px; font-size:12px; background:var(--p-btn-bg); color:var(--p-text-2); width:fit-content; }',
      '#portal-root .build-chip.is-building { color:var(--p-accent); }',
      '#portal-root .build-chip.is-ok { color:#1a9e4b; background:#e9f8ef; }',
      '#portal-root .build-chip.is-fail { color:var(--p-danger); background:#fdecec; }',
      '#portal-root, #portal-root * { -webkit-tap-highlight-color: transparent; }',
      '#portal-root button, #portal-root .memo-photo-add, #portal-root .picker-item { touch-action: manipulation; }',
      '#portal-root .memo-photo-add:active, #portal-root .picker-item:active, #portal-root .view-btn:active, #portal-root .portal-btn:active { transform: scale(0.96); }',
      '#portal-root .portal-picker-overlay { animation: portalFade .15s ease-out; }',
      '#portal-root .portal-picker { animation: portalPop .18s ease-out; }',
      '@keyframes portalFade { from { opacity: 0; } to { opacity: 1; } }',
      '@keyframes portalPop { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: scale(1); } }',
      '#portal-root .portal-stat-value.is-waiting { color:var(--p-accent); }',
      '#portal-root .portal-stat-value.is-ok { color:#1a9e4b; }',
      '#portal-root .portal-stat-value.is-fail { color:var(--p-danger); }',

      '#portal-root .portal-btn-lg { min-height:44px; padding:10px 22px; font-size:15px; border-radius:10px; }',
      '#portal-root .portal-edit-actions { display:flex; gap:10px; margin-top:14px; }',
      '#portal-root .portal-edit-actions .portal-btn { flex:1; }',
      '#portal-root .mode-switch { display:flex; gap:8px; margin-bottom:14px; }',
      '#portal-root .mode-btn { flex:1; padding:9px 0; text-align:center; border:1px solid var(--p-border); border-radius:9px; background:var(--p-card); cursor:pointer; font-size:14px; color:var(--p-text-2); }',
      '#portal-root .mode-btn.is-active { border-color:var(--p-accent); color:var(--p-accent); font-weight:600; background:#eef6ff; }',
      '#portal-root .date-wrap { position:relative; display:block; }',
      '#portal-root .date-wrap .date-ph { position:absolute; left:13px; top:50%; transform:translateY(-50%); color:var(--p-text-3); font-size:15px; pointer-events:none; display:none; }',
      '#portal-root .date-wrap .date-ph.is-visible { display:block; }',
      '#portal-root .date-wrap input.is-empty { color:transparent; }',
      '#portal-root .details-opt summary { cursor:pointer; color:var(--p-accent); font-size:13px; margin:10px 0 6px; }',
      '#portal-root .portal-edit-actions { display:flex; justify-content:flex-end; gap:8px; margin-top:12px; }',
      '#portal-root .img-grid-mini { display:grid; grid-template-columns:repeat(auto-fill,minmax(140px,1fr)); gap:10px; }',
      '#portal-root .img-mini { position:relative; border:1px solid var(--p-border); border-radius:8px; overflow:hidden; }',
      '#portal-root .img-mini img { width:100%; aspect-ratio:1/1; object-fit:cover; display:block; cursor:zoom-in; }',
      '#portal-root .img-mini-actions { position:absolute; left:0; right:0; bottom:0; display:none; align-items:center; justify-content:center; gap:8px; padding:8px 0; background:linear-gradient(transparent, rgba(0,0,0,.6)); }',
      '#portal-root .img-mini:hover .img-mini-actions { display:flex; }',
      '#portal-root .img-mini-actions button { border:0; border-radius:6px; padding:4px 10px; font-size:12px; cursor:pointer; }',
      '@media (hover: none) { #portal-root .img-mini-actions { display:flex; } }',
      '#portal-root .images-pagination { display:flex; align-items:center; justify-content:center; gap:12px; margin-top:16px; }',
      '#portal-root .images-pagination span { min-width:76px; text-align:center; font-size:13px; color:var(--p-text-2); }',
      '#portal-root .images-pagination .portal-btn { min-width:72px; }',
      '@media (max-width:700px) {',
      '  #portal-root { padding:10px 8px 12px; border-radius:12px; }',
      '  #portal-root .portal-shell { padding:0 8px 40px; }',
      '  #portal-root .view-btn { min-width:56px; font-size:13px; }',
      '  #portal-root .edit-body { min-height:240px; font-size:14px; }',
      '  #portal-root .memo-photos { grid-template-columns:repeat(3,1fr); }',
      '  #portal-root .portal-field input, #portal-root .portal-field textarea, #portal-root .portal-field select { font-size:16px; }',
      '  #portal-root .date-wrap .date-ph { font-size:16px; }',
      '}',
    ].join('\n');
    document.head.appendChild(style);
  }

  // =================================================================
  // 路由：挂载 / 卸载
  // =================================================================
  function isPortalHash() {
    return location.hash.indexOf(PORTAL_HASH) === 0;
  }

  function parsePortalQuery() {
    // 支持 ?tab=edit&slug=x（独立页面）与 #/portal?tab=edit&slug=x（站内视图）
    var q = '';
    if (location.search) {
      q = location.search.charAt(0) === '?' ? location.search.slice(1) : location.search;
    } else if (location.hash.indexOf(PORTAL_HASH) === 0) {
      q = location.hash.replace(PORTAL_HASH, '');
      if (q.charAt(0) === '?') q = q.slice(1);
    }
    var params = {};
    q.split('&').forEach(function (pair) {
      var idx = pair.indexOf('=');
      if (idx < 0) return;
      params[decodeURIComponent(pair.slice(0, idx))] = decodeURIComponent(pair.slice(idx + 1));
    });
    return params;
  }

  function route() {
    if (isPortalHash()) {
      mountPortal();
    } else {
      unmountPortal();
    }
  }

  function renderPortalContent() {
    renderShell();
    applyAuth();
    var params = parsePortalQuery();
    if (params.tab) {
      switchTab(params.tab);
      if (params.tab === 'edit' && params.slug) {
        loadPostForEdit(params.slug);
      }
    }
  }

  function mountPortal() {
    ensureCss();
    if (portalRoot && portalRoot.isConnected) return;

    // 已存在于 HTML（博客框架生成的 portal.html 提供 #portal-root 容器）
    var existing = document.getElementById('portal-root');
    if (existing) {
      portalRoot = existing;
      renderPortalContent();
      return;
    }

    portalRoot = document.createElement('div');
    portalRoot.id = 'portal-root';
    portalRoot.className = 'portal-root';

    // 站内视图：挂到 .layout-main 并隐藏原内容；独立页面：直接挂 body
    var layoutMain = document.querySelector('.layout-main');
    if (layoutMain) {
      var hiddenChildren = [];
      Array.prototype.forEach.call(layoutMain.children, function (child) {
        if (child.style.display === 'none') return;
        child.style.display = 'none';
        hiddenChildren.push(child);
      });
      portalRoot._hidden = hiddenChildren;
      layoutMain.appendChild(portalRoot);
    } else {
      document.body.appendChild(portalRoot);
    }

    renderPortalContent();
  }

  function unmountPortal() {
    if (!portalRoot) return;
    // 恢复原内容
    (portalRoot._hidden || []).forEach(function (child) {
      child.style.display = '';
    });
    portalRoot.parentNode && portalRoot.parentNode.removeChild(portalRoot);
    portalRoot = null;
  }

  // =================================================================
  // Shell 渲染
  // =================================================================
  // =================================================================
  // Now（关于页「在读 / 在看」）：搜豆瓣 → 点一条 → 立刻写 content/now.json
  // 搜索走 Vercel 同源函数（api/now-search.js 代理豆瓣，浏览器直连豆瓣会被 CORS 挡），
  // 所以是边打边出的即时结果；点一条就直接提交，Vercel / Pages 各自自动重建上线。
  // =================================================================
  var NOW_PATH = 'content/now.json';
  var NOW_SEARCH = BASE + 'api/now-search';
  var NOW_DETAIL = BASE + 'api/now-detail';
  var nowState = {
    items: [], loaded: false, bound: false,
    q: '', kind: 'all', hits: [], detailCache: {},
    seq: 0, timer: null, ctrl: null, prev: null, busy: false
  };

  function nowEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function nowFormHtml() {
    return '<div class="now-form">' +
      '<label class="portal-field"><span>类型</span><select id="now-kind">' +
        '<option value="book">书（在读）</option><option value="movie">影视（在看）</option>' +
      '</select></label>' +
      '<label class="portal-field"><span>标题</span><input type="text" id="now-title"></label>' +
      '<label class="portal-field"><span>副标题（作者 · 年份 · 页数 / 导演 · 年份 · 集数）</span><input type="text" id="now-sub"></label>' +
      '<div class="now-form-row">' +
        '<label class="portal-field"><span>评分（0-10）</span><input type="text" id="now-rating" placeholder="8.3"></label>' +
        '<label class="portal-field"><span>评价人数</span><input type="text" id="now-votes" placeholder="21813"></label>' +
      '</div>' +
      '<label class="portal-field"><span>豆瓣链接</span><input type="text" id="now-url" placeholder="https://book.douban.com/subject/…/"></label>' +
      '<label class="portal-field"><span>封面地址（可留空用默认图）</span><input type="text" id="now-cover" placeholder="https://img…doubanio.com/…"></label>' +
      '<div class="portal-actions">' +
        '<button class="portal-btn portal-btn-primary" id="now-save" type="button">保存到 Now</button>' +
        '<button class="portal-btn" id="now-cancel" type="button">收起</button>' +
      '</div>' +
      '<div class="portal-hint" id="now-form-hint"></div>' +
    '</div>';
  }

  function renderNowView() {
    return '<section class="portal-view" id="view-now" hidden>' +
      '<div class="portal-card">' +
        '<h2 class="portal-card-title">Now · 在读 / 在看</h2>' +
        '<p class="portal-hint">边打边搜，点一条就换上去；提交后约 1 分钟自动上线。</p>' +
        '<div class="now-searchbar">' +
          '<input type="search" id="now-q" class="portal-search" placeholder="搜书名 / 剧名…" autocomplete="off" spellcheck="false">' +
          '<div class="now-kinds" id="now-kinds" role="group" aria-label="搜索范围">' +
            '<button class="now-kind-btn is-active" data-now-kind="all" type="button">全部</button>' +
            '<button class="now-kind-btn" data-now-kind="book" type="button">书</button>' +
            '<button class="now-kind-btn" data-now-kind="movie" type="button">影视</button>' +
          '</div>' +
        '</div>' +
        '<div class="portal-hint" id="now-status"></div>' +
        '<div class="now-results" id="now-results"></div>' +
      '</div>' +
      '<div class="portal-card">' +
        '<h3 class="portal-card-title">当前</h3>' +
        '<div class="now-current" id="now-current"></div>' +
        '<div class="now-undo" id="now-undo" hidden><span>已更新</span>' +
          '<button class="portal-btn" id="now-undo-btn" type="button">撤销</button></div>' +
      '</div>' +
      '<details class="portal-card now-manual" id="now-manual">' +
        '<summary>手动填写 / 改字段</summary>' +
        nowFormHtml() +
      '</details>' +
    '</section>';
  }

  function renderNowCurrent() {
    var box = portalRoot.querySelector('#now-current');
    if (!box) return;
    if (!nowState.items.length) { box.innerHTML = '<p class="portal-hint">还没有条目。</p>'; return; }
    box.innerHTML = nowState.items.map(function (it, i) {
      var cover = it.cover ? '<img class="now-thumb" src="' + nowEsc(it.cover) + '" alt="" loading="lazy">' : '<span class="now-thumb"></span>';
      return '<div class="now-current-row">' + cover +
        '<span class="now-current-main"><b>' + nowEsc(it.title) + '</b>' +
        '<span>' + nowEsc(it.sub || '') + '</span>' +
        '<span class="now-current-meta">' + (it.kind === 'book' ? 'Reading' : 'Watching') +
        (it.rating ? ' · ' + nowEsc(it.rating) + ' 分' : '') + '</span></span>' +
        '<span class="now-current-actions">' +
        '<button class="portal-btn" data-now-edit="' + i + '" type="button">改字段</button>' +
        '<button class="portal-btn portal-btn-danger" data-now-del="' + i + '" type="button">删除</button>' +
        '</span></div>';
    }).join('');
  }

  function fillNowForm(item, index) {
    var card = portalRoot.querySelector('#now-manual');
    if (card) card.open = true;
    nowState.picked = typeof index === 'number' ? index : -1;
    portalRoot.querySelector('#now-kind').value = item.kind === 'movie' ? 'movie' : 'book';
    portalRoot.querySelector('#now-title').value = item.title || '';
    portalRoot.querySelector('#now-sub').value = item.sub || '';
    portalRoot.querySelector('#now-rating').value = item.rating || '';
    portalRoot.querySelector('#now-votes').value = item.votes || '';
    portalRoot.querySelector('#now-url').value = item.url || '';
    portalRoot.querySelector('#now-cover').value = item.cover || '';
    portalRoot.querySelector('#now-form-hint').textContent = '';
    if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function nowRenderHits() {
    var box = portalRoot.querySelector('#now-results');
    if (!box) return;
    var hits = nowState.hits;
    if (!nowState.q) { box.innerHTML = ''; return; }
    if (!hits.length) { box.innerHTML = '<p class="portal-hint">没有搜到，换个关键词试试。</p>'; return; }
    box.innerHTML = hits.map(function (h, i) {
      var d = nowState.detailCache[h.kind + ':' + h.id];
      var rating = d && d.rating ? '<span class="now-rating-pill">' + d.rating.toFixed(1) + '</span>' : '';
      var sub = (d && d.sub) || h.sub || '';
      var cover = h.cover ? '<img class="now-thumb" src="' + nowEsc(h.cover) + '" alt="" loading="lazy" decoding="async">' : '<span class="now-thumb"></span>';
      return '<button class="now-result" type="button" data-now-hit="' + i + '">' + cover +
        '<span class="now-result-main"><b>' + nowEsc(h.title) + '</b><span>' + nowEsc(sub) + '</span></span>' +
        '<span class="now-result-side">' + rating +
        '<span class="now-result-kind">' + (h.kind === 'book' ? '书' : '影剧') + '</span></span></button>';
    }).join('');
  }

  function nowSchedule() {
    if (nowState.timer) clearTimeout(nowState.timer);
    nowState.timer = setTimeout(nowSearchNow, 260);
  }

  function nowSearchNow() {
    var q = String(nowState.q || '').trim();
    var status = portalRoot.querySelector('#now-status');
    if (!q) {
      nowState.hits = [];
      nowRenderHits();
      if (status) status.textContent = '';
      return;
    }
    if (nowState.ctrl) { try { nowState.ctrl.abort(); } catch (_) { /* ignore */ } }
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    nowState.ctrl = ctrl;
    var seq = ++nowState.seq;
    if (status) status.textContent = '搜索中…';
    var url = NOW_SEARCH + '?q=' + encodeURIComponent(q) + '&kind=' + nowState.kind;
    fetch(url, { signal: ctrl ? ctrl.signal : undefined, cache: 'no-store' }).then(function (res) {
      if (!res.ok) { var e404 = new Error('HTTP ' + res.status); e404.status = res.status; throw e404; }
      return res.json();
    }).then(function (data) {
      if (seq !== nowState.seq) return;
      nowState.hits = (data && data.items) || [];
      nowRenderHits();
      if (status) status.textContent = nowState.hits.length ? '' : '没有搜到，换个关键词试试。';
      nowEnrich(nowState.hits);
    }).catch(function (err) {
      if (seq !== nowState.seq) return;
      if (err && err.name === 'AbortError') return;
      nowState.hits = [];
      nowRenderHits();
      var tip = err && err.status === 404
        ? '当前站点没有搜索接口（GitHub Pages 镜像不支持），请到 haelcy.cn 使用，或手动填写。'
        : '搜索服务不可用（' + ((err && err.message) || '网络错误') + '），请用手动填写。';
      if (status) status.textContent = tip;
    });
  }

  // 列表先用豆瓣建议接口的即时结果，评分/页数等详情再逐条补（两条并发，不阻塞）
  function nowEnrich(hits) {
    var queue = hits.filter(function (h) { return !nowState.detailCache[h.kind + ':' + h.id]; });
    var i = 0;
    function next() {
      if (i >= queue.length) return;
      var h = queue[i++];
      fetch(NOW_DETAIL + '?kind=' + h.kind + '&id=' + h.id + '&y=' + encodeURIComponent(h.year || ''), { cache: 'force-cache' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d) return;
          nowState.detailCache[h.kind + ':' + h.id] = d;
          nowRenderHits();
        }).catch(function () { /* 详情失败就保持列表里的简版信息 */ })
        .then(next);
    }
    next(); next();
  }

  function nowInlineCover(url) {
    if (!url) return Promise.resolve('');
    return fetch(url, { cache: 'force-cache' }).then(function (r) { return r.ok ? r.blob() : null; })
      .then(function (blob) {
        if (!blob || blob.size > 200 * 1024) return '';
        return new Promise(function (resolve) {
          var fr = new FileReader();
          fr.onload = function () { resolve(String(fr.result || '')); };
          fr.onerror = function () { resolve(''); };
          fr.readAsDataURL(blob);
        });
      }).catch(function () { return ''; });
  }

  function nowPick(idx) {
    var h = nowState.hits[idx];
    if (!h || nowState.busy) return;
    nowState.busy = true;
    var status = portalRoot.querySelector('#now-status');
    if (status) status.textContent = '正在读取《' + h.title + '》…';
    var key = h.kind + ':' + h.id;
    var cached = nowState.detailCache[key];
    var detailPromise = cached ? Promise.resolve(cached)
      : fetch(NOW_DETAIL + '?kind=' + h.kind + '&id=' + h.id + '&y=' + encodeURIComponent(h.year || ''))
        .then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
    detailPromise.then(function (d) {
      d = d || {};
      var item = {
        kind: h.kind,
        label: h.kind === 'book' ? '在读' : '在看',
        title: d.title || h.title,
        sub: d.sub || h.sub || '',
        cover: '',
        rating: d.rating || 0,
        votes: d.votes || 0,
        url: d.url || h.url,
        source: h.kind === 'book' ? '豆瓣读书' : '豆瓣电影'
      };
      if (status) status.textContent = '正在取封面…';
      return nowInlineCover(h.cover).then(function (dataUrl) {
        item.cover = dataUrl || '';
        var items = nowState.items.slice();
        var same = -1;
        for (var i = 0; i < items.length; i++) if (items[i].kind === item.kind) same = i;
        if (same >= 0) items[same] = item; else items.push(item);
        return commitNow(items, '换成' + item.label + '：' + item.title);
      });
    }).catch(function (err) {
      nowState.busy = false;
      if (status) status.textContent = '换不上：' + (err && err.message ? err.message : '未知错误');
    });
  }

  function nowSaveManual() {
    var item = {
      kind: portalRoot.querySelector('#now-kind').value,
      label: portalRoot.querySelector('#now-kind').value === 'book' ? '在读' : '在看',
      title: portalRoot.querySelector('#now-title').value.trim(),
      sub: portalRoot.querySelector('#now-sub').value.trim(),
      cover: portalRoot.querySelector('#now-cover').value.trim(),
      rating: Number(portalRoot.querySelector('#now-rating').value) || 0,
      votes: Number(portalRoot.querySelector('#now-votes').value) || 0,
      url: portalRoot.querySelector('#now-url').value.trim(),
      source: portalRoot.querySelector('#now-kind').value === 'book' ? '豆瓣读书' : '豆瓣电影'
    };
    if (!item.title || !item.url) {
      portalRoot.querySelector('#now-form-hint').textContent = '标题和豆瓣链接必填。';
      return;
    }
    var items = nowState.items.slice();
    if (nowState.picked >= 0) items[nowState.picked] = item;
    else {
      var same = -1;
      for (var i = 0; i < items.length; i++) if (items[i].kind === item.kind) same = i;
      if (same >= 0) items[same] = item; else items.push(item);
    }
    commitNow(items, '手动更新' + item.label);
  }

  function commitNow(items, message) {
    var payload = JSON.stringify({ updated: new Date().toISOString().slice(0, 10), items: items }, null, 2) + '\n';
    var status = portalRoot.querySelector('#now-status');
    var saveBtn = portalRoot.querySelector('#now-save');
    if (saveBtn) saveBtn.disabled = true;
    if (status) status.textContent = '正在提交…';
    return commitRepoFiles([{ path: NOW_PATH, content: payload }], 'now: ' + message).then(function () {
      nowState.prev = nowState.items.slice();
      nowState.items = items;
      renderNowCurrent();
      var undo = portalRoot.querySelector('#now-undo');
      if (undo) undo.hidden = false;
      var card = portalRoot.querySelector('#now-manual');
      if (card) card.open = false;
      if (status) status.textContent = '已提交，约 1 分钟自动上线。';
      toast('已提交，等构建完成就更新了');
      return true;
    }).catch(function (err) {
      if (status) status.textContent = '提交失败：' + err.message;
      toast('保存失败: ' + err.message, true);
      return false;
    }).then(function (ok) {
      nowState.busy = false;
      if (saveBtn) saveBtn.disabled = false;
      return ok;
    });
  }

  function nowUndo() {
    if (!nowState.prev || nowState.busy) return;
    var back = nowState.prev;
    nowState.prev = null;
    var undo = portalRoot.querySelector('#now-undo');
    if (undo) undo.hidden = true;
    commitNow(back, '撤销上一次修改');
  }

  function loadNow() {
    var current = portalRoot.querySelector('#now-current');
    if (current) current.innerHTML = '<p class="portal-hint">加载中…</p>';
    gh('/repos/' + state.repo + '/contents/' + NOW_PATH + '?ref=main').then(function (file) {
      var raw = '';
      try { raw = decodeURIComponent(escape(atob(file.content))); } catch (_) { /* ignore */ }
      var data = null;
      try { data = JSON.parse(raw); } catch (_) { /* ignore */ }
      nowState.items = (data && data.items) || [];
      nowState.loaded = true;
      renderNowCurrent();
    }).catch(function (err) {
      nowState.items = [];
      renderNowCurrent();
      toast('Now 数据读取失败: ' + err.message, true);
    });
    if (nowState.bound) return;
    nowState.bound = true;

    var input = portalRoot.querySelector('#now-q');
    if (input) {
      input.addEventListener('input', function () {
        nowState.q = input.value;
        nowSchedule();
      });
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (nowState.hits.length) nowPick(0);
        }
      });
    }
    var kinds = portalRoot.querySelector('#now-kinds');
    if (kinds) kinds.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-now-kind]');
      if (!btn) return;
      nowState.kind = btn.getAttribute('data-now-kind');
      Array.prototype.forEach.call(kinds.querySelectorAll('.now-kind-btn'), function (b) {
        b.classList.toggle('is-active', b === btn);
      });
      nowSearchNow();
    });
    var results = portalRoot.querySelector('#now-results');
    if (results) results.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-now-hit]');
      if (btn) nowPick(Number(btn.getAttribute('data-now-hit')));
    });
    portalRoot.querySelector('#now-current').addEventListener('click', function (e) {
      var edit = e.target.closest('[data-now-edit]');
      var del = e.target.closest('[data-now-del]');
      if (edit) { fillNowForm(nowState.items[Number(edit.getAttribute('data-now-edit'))], Number(edit.getAttribute('data-now-edit'))); return; }
      if (del) {
        var idx = Number(del.getAttribute('data-now-del'));
        var next = nowState.items.slice();
        next.splice(idx, 1);
        commitNow(next, '删除在读在看');
      }
    });
    portalRoot.querySelector('#now-save').addEventListener('click', nowSaveManual);
    portalRoot.querySelector('#now-cancel').addEventListener('click', function () {
      var card = portalRoot.querySelector('#now-manual');
      if (card) card.open = false;
    });
    portalRoot.querySelector('#now-undo-btn').addEventListener('click', nowUndo);
  }

  function renderShell() {
    portalRoot.innerHTML =
      '<div class="portal-shell' + (currentTab === 'edit' ? ' is-editing' : '') + '">' +
        '<header class="portal-header">' +
          '<h1 class="portal-title">Portal</h1>' +
          '<div class="portal-header-actions">' +
            '<span class="portal-account" id="portal-account" hidden></span>' +
            '<button id="portal-signout" type="button" hidden>Sign Out</button>' +
          '</div>' +
        '</header>' +
        '<nav class="portal-tabs" id="portal-tabs" hidden>' +
          '<button class="portal-tab is-active" data-tab="posts" type="button">Posts</button>' +
          '<button class="portal-tab" data-tab="edit" type="button">Edit</button>' +
          '<button class="portal-tab" data-tab="images" type="button">Images</button>' +
          '<button class="portal-tab" data-tab="now" type="button">Now</button>' +
          '<button class="portal-tab" data-tab="status" type="button">Status</button>' +
        '</nav>' +
        '<div class="build-chip" id="build-chip" hidden></div>' +
        '<main class="portal-main">' +
          renderLoginView() +
          renderPostsView() +
          renderEditView() +
          renderImagesView() +
          renderNowView() +
          renderStatusView() +
        '</main>' +
      '</div>' +
      '<div class="portal-toast" id="portal-toast" role="status" aria-live="polite" aria-atomic="true" hidden></div>';

    bindShellEvents();
  }

  function renderLoginView() {
    return '<section class="portal-view is-active" id="view-login">' +
      '<div class="portal-card">' +
        '<h2 class="portal-card-title">Sign in</h2>' +
        '<p class="portal-hint">使用 GitHub Personal Access Token 登录（需要 repo 读写权限）。</p>' +
        '<label class="portal-field"><span>Owner / Repo</span>' +
          '<input type="text" id="portal-repo" placeholder="username/repository" autocomplete="off"></label>' +
        '<label class="portal-field"><span>Personal Access Token</span>' +
          '<input type="password" id="portal-token" placeholder="github_pat_..." autocomplete="off"></label>' +
        '<label class="portal-field"><span>你的名字（署名）</span>' +
          '<input type="text" id="portal-author" placeholder="我的名字"></label>' +
        '<button class="portal-btn portal-btn-primary" id="portal-signin" type="button">Sign in</button>' +
      '</div>' +
    '</section>';
  }

  function renderPostsView() {
    return '<section class="portal-view" id="view-posts" hidden>' +
      '<div class="portal-toolbar">' +
        '<input type="search" id="posts-search" class="portal-search" placeholder="搜索文章标题…">' +
        '<button class="portal-btn portal-btn-primary" id="btn-new-post" type="button">+ New post</button>' +
      '</div>' +
      '<div class="portal-list" id="posts-list"></div>' +
      '<div class="portal-hint" id="posts-count"></div>' +
    '</section>';
  }

  function renderEditView() {
    return '<section class="portal-view" id="view-edit" hidden>' +
      '<div class="mode-switch">' +
        '<button class="mode-btn is-active" data-mode="post" type="button">发文章</button>' +
        '<button class="mode-btn" data-mode="memo" type="button">发说说</button>' +
      '</div>' +
      // 发文章模式（单卡片：标题/时间/工具栏/编辑区/更多选项）
      '<div id="post-fields">' +
        '<div class="portal-card edit-card">' +
          '<label class="portal-field"><span>标题</span>' +
            '<input type="text" id="edit-title" placeholder="文章标题"></label>' +
          '<label class="portal-field"><span>时间</span>' +
            '<span class="date-wrap"><input type="datetime-local" id="edit-date"><span class="date-ph" id="edit-date-ph">yy/mm/dd --:--</span></span></label>' +
          '<div class="editor-view-row">' +
            '<div class="view-switch">' +
              '<button type="button" class="view-btn is-active" data-view="edit">编辑</button>' +
              '<button type="button" class="view-btn" data-view="preview">预览</button>' +
            '</div>' +
            '<button type="button" class="view-btn" id="btn-insert-image" title="添加图片"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>' +
          '</div>' +
          '<textarea id="edit-body" class="edit-body" placeholder="用 Markdown 写点什么…"></textarea>' +
          '<div class="editor-preview-md" id="edit-preview-md" hidden></div>' +
          '<details class="details-opt">' +
            '<summary>更多选项（slug/分类/标签/摘要/封面）</summary>' +
            '<div class="portal-grid">' +
              '<label class="portal-field"><span>Slug（留空自动生成）</span>' +
                '<input type="text" id="edit-slug" placeholder="自动生成"></label>' +
              '<label class="portal-field"><span>分类</span>' +
                '<input type="text" id="edit-category" placeholder="留空默认小作文"></label>' +
            '</div>' +
            '<div class="portal-grid">' +
              '<label class="portal-field"><span>标签（逗号分隔）</span>' +
                '<input type="text" id="edit-tags" placeholder="tag1, tag2"></label>' +
              '<label class="portal-field"><span>摘要（可选）</span>' +
                '<input type="text" id="edit-excerpt" placeholder="留空自动截取"></label>' +
            '</div>' +
            '<label class="portal-field"><span>封面（可选）</span>' +
              '<input type="text" id="edit-banner" placeholder="/assets/img/post/cover.png"></label>' +
          '</details>' +
        '</div>' +
      '</div>' +
      // 发说说模式（微信朋友圈风格：顶栏 取消/发表，大输入区，方形九宫格照片）
      '<div id="memo-fields" style="display:none">' +
        '<div class="memo-composer">' +
          '<div class="memo-topbar">' +
            '<button class="memo-topbar-btn" id="btn-memo-cancel" type="button">取消</button>' +
            '<button class="memo-publish-btn" id="btn-memo-publish" type="button">发表</button>' +
          '</div>' +
          '<textarea id="memo-text" class="memo-textarea" placeholder="这一刻的想法…"></textarea>' +
          '<div class="memo-photos" id="memo-photos"></div>' +
          '<div class="memo-loc-row memo-dir-row">' +
            '<i class="fa-solid fa-folder-open" aria-hidden="true"></i>' +
            '<span class="memo-dir-label">图片存放</span>' +
            '<select id="memo-img-dir" class="memo-dir-select" aria-label="图片存放目录">' +
              '<option value="gallery">gallery</option>' +
              '<option value="movies">movies</option>' +
              '<option value="books">books</option>' +
            '</select>' +
          '</div>' +
          '<div class="memo-loc-row">' +
            '<i class="fa-solid fa-location-dot" aria-hidden="true"></i>' +
            '<input type="text" id="memo-loc" class="memo-loc-input" placeholder="所在位置（手动填写）">' +
          '</div>' +
          '<div class="memo-loc-row memo-tag-row">' +
            '<i class="fa-solid fa-tags" aria-hidden="true"></i>' +
            '<input type="text" id="memo-tags" class="memo-loc-input" placeholder="标签（逗号分隔，可留空）">' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="portal-edit-actions">' +
        '<button class="portal-btn portal-btn-lg" id="btn-cancel-edit" type="button">取消</button>' +
        '<button class="portal-btn portal-btn-primary portal-btn-lg" id="btn-save-post" type="button">发布</button>' +
      '</div>' +
    '</section>';
  }

  function renderImagesView() {
    return '<section class="portal-view" id="view-images" hidden>' +
      '<div class="portal-toolbar">' +
        '<button class="view-btn" id="btn-upload" type="button" title="上传图片"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>' +
        '<input type="file" id="img-file" multiple accept="image/*,video/mp4,video/webm" style="display:none">' +
      '</div>' +
      '<div class="portal-progress" id="img-progress" hidden></div>' +
      '<div class="img-grid-mini" id="images-grid"></div>' +
      '<div class="images-pagination" id="images-pagination" hidden>' +
        '<button class="portal-btn" id="images-prev" type="button">上一页</button>' +
        '<span id="images-page-info">1 / 1</span>' +
        '<button class="portal-btn" id="images-next" type="button">下一页</button>' +
      '</div>' +
    '</section>';
  }

  function renderStatusView() {
    return '<section class="portal-view" id="view-status" hidden>' +
      '<div class="portal-card">' +
        '<h2 class="portal-card-title">Build</h2>' +
        '<div class="portal-stat-row"><span class="portal-stat-label">当前状态</span>' +
          '<span class="portal-stat-value" id="status-build">-</span></div>' +
        '<div class="portal-stat-row"><span class="portal-stat-label">最新改动</span>' +
          '<span class="portal-stat-value" id="status-latest">-</span></div>' +
        '<div class="portal-stat-row"><span class="portal-stat-label">时间</span>' +
          '<span class="portal-stat-value" id="status-build-time">-</span></div>' +
        '<div class="portal-actions"><button class="portal-btn portal-btn-outline" id="btn-rebuild" type="button">Rebuild Site</button></div>' +
      '</div>' +
      '<div class="portal-card">' +
        '<h2 class="portal-card-title">Site Content</h2>' +
        '<div class="portal-stat-row"><span class="portal-stat-label">最新提交</span>' +
          '<span class="portal-stat-value portal-commit" id="status-commit">-</span></div>' +
        '<div class="portal-stat-row"><span class="portal-stat-label">提交时间</span>' +
          '<span class="portal-stat-value" id="status-commit-time">-</span></div>' +
      '</div>' +
    '</section>';
  }

  // =================================================================
  // Shell 事件
  // =================================================================

  function bindShellEvents() {
    portalRoot.querySelector('#portal-signin').addEventListener('click', signIn);
    portalRoot.querySelector('#portal-signout').addEventListener('click', signOut);
    portalRoot.querySelector('#btn-new-post').addEventListener('click', newPost);
    portalRoot.querySelector('#btn-cancel-edit').addEventListener('click', function () { switchTab('posts'); });
    portalRoot.querySelector('#btn-save-post').addEventListener('click', savePost);
    portalRoot.querySelector('#btn-upload').addEventListener('click', function () {
      portalRoot.querySelector('#img-file').click();
    });
    portalRoot.querySelector('#img-file').addEventListener('change', uploadImages);
    portalRoot.querySelector('#images-prev').addEventListener('click', function () {
      if (imagePage > 1) { imagePage--; renderImages(); }
    });
    portalRoot.querySelector('#images-next').addEventListener('click', function () {
      var totalPages = Math.max(1, Math.ceil(allImages.length / IMAGE_PAGE_SIZE));
      if (imagePage < totalPages) { imagePage++; renderImages(); }
    });
    portalRoot.querySelector('#btn-rebuild').addEventListener('click', rebuildSite);
    portalRoot.querySelector('#posts-search').addEventListener('input', function () {
      renderPosts(allPosts, this.value.trim().toLowerCase());
    });

    // 时间框：选值/清空时同步占位覆盖层
    var dateInput = portalRoot.querySelector('#edit-date');
    dateInput.addEventListener('input', syncDatePlaceholder);
    dateInput.addEventListener('change', syncDatePlaceholder);
    syncDatePlaceholder();

    // 编辑/预览切换
    portalRoot.querySelectorAll('.view-switch .view-btn').forEach(function (btn) {
      btn.addEventListener('click', function () { setEditorView(btn.dataset.view); });
    });
    portalRoot.querySelector('#btn-insert-image').addEventListener('click', openPicker);
    // 朋友圈风格发说说：顶栏发表/取消 + 九宫格 "+" 添加照片
    portalRoot.querySelector('#btn-memo-publish').addEventListener('click', savePost);
    portalRoot.querySelector('#btn-memo-cancel').addEventListener('click', function () { switchTab('posts'); });
    portalRoot.querySelector('#memo-photos').addEventListener('click', function (e) {
      if (e.target.closest('.memo-photo-add')) openPicker();
    });

    // 模式切换
    portalRoot.querySelectorAll('.mode-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        setEditMode(btn.dataset.mode);
      });
    });

    // 图片网格操作（Images 页）
    portalRoot.querySelector('#images-grid').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-act]');
      if (!btn) {
        // 点击图片本体（非按钮）→ 查看大图
        var pic = e.target.closest('.img-mini img');
        if (pic) openLightbox(pic.currentSrc || pic.getAttribute('src'));
        return;
      }
      var act = btn.dataset.act;
      if (act === 'delimg') {
        var repoPath = btn.dataset.repopath;
        var name = btn.dataset.name;
        if (!window.confirm('删除图片 ' + name + '？')) return;
        // 立即从本地列表与 DOM 移除（零延迟反馈）
        var idx = -1;
        allImages.forEach(function (img, i) { if (img.repoPath === repoPath) idx = i; });
        var removedImg = idx >= 0 ? allImages[idx] : null;
        if (idx >= 0) allImages.splice(idx, 1);
        renderImages();
        // 异步调 GitHub API 删除，失败则恢复
        localDeleted[repoPath] = 1; // 墓碑：防目录缓存复活
        getFile(repoPath).then(function (fd) {
          return deleteFile(repoPath, 'Delete image: ' + name, fd.sha);
        }).then(function () {
          // 实况照片的伴生文件一并删除：缩略图 .thumb.jpg、H.264 兼容版 .avc.mp4、
          // 原始 .mp4 / .webm（兼容历史遗留）。404 = 该图没有这个伴生文件，正常跳过；
          // 其他错误重试一次，仍失败则提示但不中断主流程
          var baseRepoPath = repoPath.replace(/\.[^.]+$/, '');
          var baseName = name.replace(/\.[^.]+$/, '');
          function tryDeletePair(vPath, label) {
            return getFile(vPath).then(function (fd) {
              return deleteFile(vPath, label, fd.sha);
            }).catch(function (err) {
              if (err && err.status === 404) return; // 没有这个伴生文件：正常
              // 瞬时错误（限流/抖动）等 1.5s 重试一次
              return new Promise(function (r) { setTimeout(r, 1500); }).then(function () {
                return getFile(vPath).then(function (fd2) {
                  return deleteFile(vPath, label, fd2.sha);
                });
              });
            });
          }
          var companionPaths = [
            [baseRepoPath + '.thumb.jpg', 'Delete thumbnail: ' + baseName + '.thumb.jpg'],
            [baseRepoPath + '.avc.mp4', 'Delete live video: ' + baseName + '.avc.mp4'],
            [baseRepoPath + '.mp4', 'Delete live video: ' + baseName + '.mp4'],
            [baseRepoPath + '.webm', 'Delete live video: ' + baseName + '.webm'],
          ];
          var chain = Promise.resolve();
          companionPaths.forEach(function (pair) {
            chain = chain.then(function () { return tryDeletePair(pair[0], pair[1]); });
          });
          return chain.catch(function (err) {
            toast('图片已删，但伴生文件删除失败：' + err.message, true);
          });
        }).then(function () {
          toast('已删除');
          noteAction();
        }).catch(function (err) {
          delete localDeleted[repoPath];
          if (removedImg) allImages.unshift(removedImg); // 列表已是时间倒序，失败恢复插回最前
          renderImages();
          toast('删除失败: ' + err.message, true);
        });
      }
    });

    // Tab 切换
    portalRoot.querySelectorAll('.portal-tab').forEach(function (tab) {
      tab.addEventListener('click', function () { switchTab(tab.dataset.tab); });
    });
  }

  function switchTab(name) {
    currentTab = name;
    var shell = portalRoot.querySelector('.portal-shell');
    shell.classList.toggle('is-editing', name === 'edit');
    portalRoot.querySelectorAll('.portal-tab').forEach(function (t) {
      t.classList.toggle('is-active', t.dataset.tab === name);
    });
    portalRoot.querySelectorAll('.portal-view').forEach(function (v) {
      v.classList.toggle('is-active', v.id === 'view-' + name);
      v.hidden = v.id !== 'view-' + name;
    });
    if (name === 'posts') renderPosts(allPosts, '');
    if (name === 'images') {
      if (!allImages.length) {
        loadAllImages().then(renderImages).catch(function (e) {
          toast('图片加载失败: ' + e.message, true);
          renderImages();
        });
      } else renderImages();
    }
    if (name === 'status') { loadStatus(); checkStuckRuns(); }
    if (name === 'now') loadNow();
    if (name === 'edit') {
      // 手机端打开 Edit 默认进发说说；正在编辑的内容不被打断
      var isEmpty = !editingSlug && !portalRoot.querySelector('#edit-title').value &&
        !portalRoot.querySelector('#edit-body').value && !portalRoot.querySelector('#memo-text').value;
      if (isEmpty) setEditMode(window.matchMedia && window.matchMedia('(max-width: 560px)').matches ? 'memo' : 'post');
      // 预加载图片列表：点 + 弹窗秒开
      if (!allImages.length) loadAllImages().catch(function () {});
    }
  }

  // =================================================================
  // 登录
  // =================================================================
  function applyAuth() {
    state.token = readLS(LS.token);
    state.repo = readLS(LS.repo);
    state.author = readLS(LS.author);
    var authed = !!(state.token && state.repo);
    var tabs = portalRoot.querySelector('#portal-tabs');
    var account = portalRoot.querySelector('#portal-account');
    var signout = portalRoot.querySelector('#portal-signout');
    tabs.hidden = !authed;
    signout.hidden = !authed;
    account.hidden = !authed;
    if (authed) {
      account.textContent = state.repo;
      switchTab(currentTab);
      loadPosts();
      // 打开时若有构建进行中，亮出构建指示器
      gh('/repos/' + state.repo + '/actions/runs?per_page=1').then(function (d) {
        var r = d.workflow_runs && d.workflow_runs[0];
        if (r && r.status !== 'completed') {
          buildWatch.sha = r.head_sha;
          watchLatestRun();
        }
      }).catch(function () { /* 静默 */ });
      // 侧边栏 Portal 链接显示（登录态）
      syncSidebarPortalLink(true);
    } else {
      showOnlyView('login');
      syncSidebarPortalLink(false);
    }
  }

  function showOnlyView(name) {
    portalRoot.querySelectorAll('.portal-view').forEach(function (v) {
      v.classList.toggle('is-active', v.id === 'view-' + name);
      v.hidden = v.id !== 'view-' + name;
    });
  }

  function syncSidebarPortalLink(visible) {
    document.querySelectorAll('.js-portal-nav-link, .js-fcircle-nav-link').forEach(function (link) {
      link.style.display = visible ? '' : 'none';
      link.setAttribute('aria-hidden', visible ? 'false' : 'true');
    });
  }

  function signIn() {
    var repo = portalRoot.querySelector('#portal-repo').value.trim();
    var token = portalRoot.querySelector('#portal-token').value.trim();
    var author = portalRoot.querySelector('#portal-author').value.trim();
    if (!repo || !token) { toast('请填写 Owner/Repo 和 Token', true); return; }
    state.repo = repo;
    state.token = token;
    state.author = author || state.author;
    writeLS(LS.repo, repo);
    writeLS(LS.token, token);
    writeLS(LS.author, state.author);
    writeLS(LS.email, state.author);
    applyAuth();
    toast('已登录');
  }

  function signOut() {
    clearLS(LS.token);
    clearLS(LS.repo);
    clearLS(LS.email);
    applyAuth();
    toast('已退出');
  }

  // =================================================================
  // Posts
  // =================================================================
  function renderPosts(posts, query) {
    var list = (posts || []).filter(function (p) {
      if (!query) return true;
      return p.title.toLowerCase().indexOf(query) >= 0;
    });
    var countEl = portalRoot.querySelector('#posts-count');
    countEl.textContent = list.length + ' / ' + posts.length + ' posts';
    var box = portalRoot.querySelector('#posts-list');
    box.innerHTML = '';
    list.forEach(function (p) {
      var item = document.createElement('div');
      item.className = 'post-item';
      item.innerHTML =
        '<div class="post-item-main">' +
          '<div class="post-item-title">' + esc(p.title) + '</div>' +
          '<div class="post-item-meta">' +
            '<span class="post-item-type">' + (p.type === 'memo' ? 'memo' : 'post') + '</span>' +
            '&nbsp;&nbsp;' + esc(p.dateFull || p.dateText) +
            '&nbsp;&nbsp;<span class="post-item-status">publish</span>' +
          '</div>' +
        '</div>' +
        '<div class="post-item-actions">' +
          '<button class="portal-btn" data-act="edit" data-slug="' + esc(p.slug) + '" type="button">Edit</button>' +
          '<button class="portal-btn" data-act="delete" data-slug="' + esc(p.slug) + '" type="button">Delete</button>' +
        '</div>';
      box.appendChild(item);
    });
  }

  function loadPosts() {
    var cached = {};
    try {
      var cachePayload = JSON.parse(readLS(LS.post_cache) || '{}');
      if (cachePayload.repo === state.repo && cachePayload.items) cached = cachePayload.items;
    } catch (_) { cached = {}; }

    listDir(POSTS_DIR).then(function (files) {
      var mdFiles = (files || []).filter(function (f) { return f.name.endsWith('.md'); });
      return mapLimit(mdFiles, 5, function (f) {
        if (cached[f.name] && cached[f.name].sha === f.sha) return cached[f.name].post;
        return getFile(POSTS_DIR + '/' + f.name).then(function (fileData) {
          var raw = '';
          try { raw = decodeURIComponent(escape(atob(fileData.content))); } catch (_) {}
          var parsed = parseFrontmatter(raw);
          var d = parsed.data;
          return {
            slug: f.name.replace(/\.md$/, ''),
            title: d.title || f.name,
            type: d.type === 'memo' ? 'memo' : 'post',
            dateText: (d.date || '').slice(0, 10),
            dateFull: d.date || '',
            dateMs: Date.parse(String(d.date || '').replace(' ', 'T')) || 0,
            sha: fileData.sha,
          };
        }).catch(function () { return null; }); // 单文件失败（如删除后目录缓存未更新致 404）只跳过该文件，不拖垮整个列表
      });
    }).then(function (list) {
      // 按真实时间戳倒序（localeCompare 会忽略时分，导致同日内容顺序错乱）
      allPosts = list.filter(Boolean).sort(function (a, b) { return (b.dateMs || 0) - (a.dateMs || 0); });
      var items = {};
      allPosts.forEach(function (post) {
        items[post.slug + '.md'] = { sha: post.sha, post: post };
      });
      writeLS(LS.post_cache, JSON.stringify({ repo: state.repo, items: items }));
      renderPosts(allPosts, '');
    }).catch(function (e) {
      toast('加载文章失败: ' + e.message, true);
      renderPosts([], '');
    });
  }

  function newPost() {
    editingSlug = null;
    editingDate = '';
    editingType = '';
    pendingEditorImages = [];
    setEditMode('post');
    portalRoot.querySelector('#edit-title').value = '';
    // 新建文章时间留空 → 显示自绘占位「yy/mm/dd --:--」，保存时自动用发布时刻
    portalRoot.querySelector('#edit-date').value = '';
    syncDatePlaceholder();
    portalRoot.querySelector('#edit-slug').value = '';
    portalRoot.querySelector('#edit-category').value = '';
    portalRoot.querySelector('#edit-tags').value = '';
    portalRoot.querySelector('#edit-excerpt').value = '';
    portalRoot.querySelector('#edit-banner').value = '';
    portalRoot.querySelector('#edit-body').value = '';
    setEditorView('edit');
    memoPhotos = [];
    renderMemoPhotos();
    portalRoot.querySelector('#memo-text').value = '';
    // 位置默认留空：以前会回填上次用的位置，手机端容易被误当成「定位」自动填写
    portalRoot.querySelector('#memo-loc').value = '';
    portalRoot.querySelector('#memo-tags').value = '';
    var memoDirSel = portalRoot.querySelector('#memo-img-dir');
    if (memoDirSel) memoDirSel.value = 'gallery';
    switchTab('edit');
  }

  function loadPostForEdit(slug) {
    pendingEditorImages = [];
    getFile(POSTS_DIR + '/' + slug + '.md').then(function (fileData) {
      var raw = '';
      try { raw = decodeURIComponent(escape(atob(fileData.content))); } catch (_) {}
      var parsed = parseFrontmatter(raw);
      var d = parsed.data;
      editingSlug = slug;
      var isMemo = d.type === 'memo';
      editingDate = d.date || '';
      editingType = isMemo ? 'memo' : 'post';
      setEditMode(isMemo ? 'memo' : 'post');
      portalRoot.querySelector('#edit-title').value = d.title || '';
      var dt = d.date ? new Date(String(d.date).replace(' ', 'T')) : null;
      portalRoot.querySelector('#edit-date').value = (dt && !isNaN(dt.getTime()))
        ? dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate()) + 'T' + pad2(dt.getHours()) + ':' + pad2(dt.getMinutes())
        : '';
      syncDatePlaceholder();
      portalRoot.querySelector('#edit-slug').value = slug;
      portalRoot.querySelector('#edit-category').value = d.category || '';
      portalRoot.querySelector('#edit-tags').value = Array.isArray(d.tags) ? d.tags.join(', ') : String(d.tags || '');
      portalRoot.querySelector('#edit-excerpt').value = d.excerpt || '';
      portalRoot.querySelector('#edit-banner').value = d.banner || '';
      portalRoot.querySelector('#memo-text').value = isMemo ? parsed.body.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim() : '';
      portalRoot.querySelector('#memo-loc').value = isMemo ? (d.location || '') : '';
      portalRoot.querySelector('#memo-tags').value = isMemo && Array.isArray(d.tags) ? d.tags.join(', ') : '';
      // 提取 memo 图片
      memoPhotos = [];
      if (isMemo) {
        var re = /!\[[^\]]*\]\(([^)]+)\)/g;
        var m;
        while ((m = re.exec(parsed.body)) !== null) {
          memoPhotos.push({ url: m[1], name: m[1].split('/').pop() });
        }
      }
      var memoDirSel = portalRoot.querySelector('#memo-img-dir');
      if (memoDirSel) {
        var dirMatch = isMemo && memoPhotos.length ? /\/assets\/img\/(gallery|movies|books)\//.exec(memoPhotos[0].url || '') : null;
        memoDirSel.value = dirMatch ? dirMatch[1] : 'gallery';
      }
      renderMemoPhotos();
      portalRoot.querySelector('#edit-body').value = parsed.body;
      setEditorView('edit');
      switchTab('edit');
      window.scrollTo(0, 0);
    }).catch(function (e) {
      toast('读取文章失败: ' + e.message, true);
    });
  }

  // =================================================================
  // 编辑器模式
  // =================================================================
  function setEditMode(mode) {
    editMode = mode;
    portalRoot.querySelectorAll('.mode-btn').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.dataset.mode === mode);
    });
    var isPost = mode === 'post';
    portalRoot.querySelector('#post-fields').style.display = isPost ? '' : 'none';
    portalRoot.querySelector('#memo-fields').style.display = isPost ? 'none' : '';
    // 朋友圈式发说说的顶栏自带 取消/发表，隐藏底部共用按钮行
    var actions = portalRoot.querySelector('.portal-edit-actions');
    if (actions) actions.hidden = !isPost;
    if (!isPost) renderMemoPhotos(); // 确保九宫格 "+" 格已渲染
  }

  // 编辑/预览切换：编辑 = Markdown 文本框，预览 = marked 渲染
  // 编辑器预览：把 Obsidian 双链 ![[文件名]] 转成图片语法（用本次已暂存图片的真实 URL，
  // 未命中时回退到 gallery 目录，与构建端 gallery 回退一致；构建产物以构建端解析为准）
  function wikiImagesToMd(s) {
    return (s || '').replace(/!\[\[([^\]]+)\]\]/g, function (m, n) {
      var hit = null;
      for (var i = 0; i < pendingEditorImages.length; i++) {
        if (pendingEditorImages[i].name === n) { hit = pendingEditorImages[i]; break; }
      }
      var url = hit ? hit.url : BASE + 'assets/img/gallery/' + n;
      return '![' + n.replace(/\.[^.]+$/, '') + '](' + url + ')';
    });
  }

  function setEditorView(view) {
    editorView = view;
    var body = portalRoot.querySelector('#edit-body');
    var preview = portalRoot.querySelector('#edit-preview-md');
    if (!body || !preview) return;
    portalRoot.querySelectorAll('.view-switch .view-btn').forEach(function (b) {
      b.classList.toggle('is-active', b.dataset.view === view);
    });
    if (view === 'preview') {
      body.hidden = true;
      loadMarked().then(function (md) {
        if (editorView !== 'preview') return; // 用户已切回编辑
        preview.innerHTML = md ? md.parse(wikiImagesToMd(body.value)) : '<p>' + esc(body.value || '') + '</p>';
        preview.hidden = false;
      });
    } else {
      preview.hidden = true;
      body.hidden = false;
    }
  }


  // =================================================================
  // 保存
  // =================================================================
  function savePost() {
    if (editMode === 'post') {
      savePostMode();
    } else {
      saveMemoMode();
    }
  }

  function savePostMode() {
    var title = portalRoot.querySelector('#edit-title').value.trim();
    if (!title) { toast('请填写标题', true); return; }
    var body = portalRoot.querySelector('#edit-body').value.replace(/\r\n/g, '\n');
    var slug = safeSlug(portalRoot.querySelector('#edit-slug').value) ||
      safeSlug(title.toLowerCase().replace(/\s+/g, '-')) ||
      'post-' + Date.now();
    var md = buildPostMarkdown({
      title: title,
      date: portalRoot.querySelector('#edit-date').value
        ? portalRoot.querySelector('#edit-date').value.replace('T', ' ') + ':00+08:00'
        : (function () {
            var n = new Date();
            return n.getFullYear() + '-' + pad2(n.getMonth() + 1) + '-' + pad2(n.getDate()) +
              ' ' + pad2(n.getHours()) + ':' + pad2(n.getMinutes()) + ':00+08:00';
          })(),
      slug: slug,
      type: 'post',
      category: portalRoot.querySelector('#edit-category').value.trim() || '小作文',
      tags: portalRoot.querySelector('#edit-tags').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean),
      excerpt: portalRoot.querySelector('#edit-excerpt').value.trim(),
      banner: portalRoot.querySelector('#edit-banner').value.trim(),
      body: body,
    });
    var images = pendingEditorImages.filter(function (img) {
      // 正文引用（双链 ![[文件名]] 或旧的完整链接 URL）→ 图片随文提交
      if (body.indexOf('![[' + img.name + ']]') >= 0 || body.indexOf(img.url) >= 0) return true;
      // 实况视频：正文里有其配对图片（同名 .jpg）时一并提交
      if (img.isVideo) {
        var pairName = img.name.replace(/\.mp4$/i, '.jpg');
        return pendingEditorImages.some(function (other) {
          return !other.isVideo && other.name === pairName &&
            (body.indexOf('![[' + pairName + ']]') >= 0 || body.indexOf(other.url) >= 0);
        });
      }
      return false;
    });
    commitPost(slug, md, title, images);
  }

  function saveMemoMode() {
    var text = portalRoot.querySelector('#memo-text').value.trim();
    if (!text && !memoPhotos.length) { toast('写点什么或传张图吧', true); return; }
    // 兜底：只认有 url 的图片。历史上出现过 entry 没 url 时写出 ![image](undefined) 的故障
    var validPhotos = memoPhotos.filter(function (p) { return p && p.url; });
    if (memoPhotos.length && !validPhotos.length) { toast('图片还没准备好，请重新添加', true); return; }
    var staged = validPhotos.filter(function (p) { return p.staged && !p.uploaded; });
    var photoMd = validPhotos.filter(function (p) { return !p.isVideo; }).map(function (p) {
      return '![' + (p.name || 'image').replace(/\.[^.]+$/, '') + '](' + p.url + ')';
    }).join('\n');
    var body = text + (text && photoMd ? '\n\n' : '') + photoMd;
    var slug, dateStr;
    if (editingSlug && editingType === 'memo') {
      slug = editingSlug;
      dateStr = editingDate;
    }
    if (!slug) {
      var now = new Date();
      slug = 'memo-' + now.getFullYear() + pad2(now.getMonth() + 1) + pad2(now.getDate()) +
        '-' + pad2(now.getHours()) + pad2(now.getMinutes());
      dateStr = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()) +
        ' ' + pad2(now.getHours()) + ':' + pad2(now.getMinutes()) + ':00+08:00';
    }
    var locVal = portalRoot.querySelector('#memo-loc').value.trim();
    var tags = portalRoot.querySelector('#memo-tags').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    var md = buildPostMarkdown({
      title: text.slice(0, 40) || 'memo',
      date: dateStr,
      slug: slug,
      type: 'memo',
      category: '碎碎念',
      location: locVal,
      tags: tags,
      excerpt: '',
      banner: '',
      body: body,
    });
    commitPost(slug, md, text.slice(0, 40) || 'memo', staged);
  }

  function commitPost(slug, md, title, images) {
    var btn = portalRoot.querySelector('#btn-save-post');
    var memoBtn = portalRoot.querySelector('#btn-memo-publish');
    if (btn) btn.disabled = true;
    if (memoBtn) { memoBtn.disabled = true; memoBtn.textContent = '提交中…'; }
    var path = POSTS_DIR + '/' + slug + '.md';
    var msg = (editingSlug ? 'Update post: ' : 'New post: ') + slug;
    var stagedImages = images || [];
    var files = [];
    stagedImages.forEach(function (img) {
      if (!img.repoPath) { img = { repoPath: IMG_DIR + '/' + img.dir + '/' + img.name, dataUrl: img.dataUrl }; }
      files.push.apply(files, entryCommitFiles(img));
    });
    files.push({ path: path, content: md });
    commitRepoFiles(files, msg).then(function (commit) {
      if (btn) btn.disabled = false;
      if (memoBtn) { memoBtn.disabled = false; memoBtn.textContent = '发表'; }
      toast('已发布，等待自动构建…');
      editingSlug = slug;
      stagedImages.forEach(function (img) { img.uploaded = true; });
      pendingEditorImages = [];
      clearLS(LS.post_cache);
      loadPosts();
      buildWatch.sha = commit.sha;
      watchLatestRun();
      setTimeout(function () { switchTab('posts'); }, 1200);
    }).catch(function (e) {
      if (btn) btn.disabled = false;
      if (memoBtn) { memoBtn.disabled = false; memoBtn.textContent = '发表'; }
      toast('发布失败: ' + e.message, true);
    });
  }

  // =================================================================
  // Images
  // =================================================================
  function imageSortValue(img) {
    var source = (img.name || '') + ' ' + (img.repoPath || '');
    var matched = source.match(/(20\d{2})[.\-_](\d{1,2})[.\-_](\d{1,2})(?:[-_](\d{1,4}))?/);
    if (!matched) return 0;
    return Number(matched[1]) * 100000000 + Number(matched[2]) * 1000000 +
      Number(matched[3]) * 10000 + Number(matched[4] || 0);
  }

  function sortImages() {
    allImages.sort(function (a, b) {
      return imageSortValue(b) - imageSortValue(a) ||
        b.name.localeCompare(a.name, undefined, { numeric: true }) ||
        b.repoPath.localeCompare(a.repoPath);
    });
  }

  function loadAllImages() {
    return gh('/repos/' + state.repo + '/git/trees/main?recursive=1').then(function (tree) {
      var items = (tree.tree || []).filter(function (n) {
        // 头像池（avatars/）不算站点图片，不进 Images 页；墓碑挡住已删图片因目录缓存复活；
        // *.thumb.jpg 是缩略图（一张图的伴生文件），不单独列出，否则同一张图会显示两份
        return n.type === 'blob' && n.path.indexOf(IMG_DIR + '/') === 0 && IMG_EXT.test(n.path) &&
          n.path.indexOf(IMG_DIR + '/avatars/') !== 0 && !localDeleted[n.path] &&
          !/\.thumb\.(jpe?g|png|webp)$/i.test(n.path);
      });
      // 按文件名倒序：日期序号命名（2026.09.05-01）天然按时间排，最新的在最前
      allImages = items.map(function (n) {
        return {
          repoPath: n.path,
          name: n.path.split('/').pop(),
          url: imgUrl(n.path),
          rawUrl: rawImgUrl(n.path),
          cdnUrl: cdnImgUrl(n.path),
        };
      });
      sortImages();
      return allImages;
    });
  }

  // 缩略图优先站点 URL；未部署或国内网络失败时依次尝试 jsDelivr 与 GitHub Raw
  function fallbackToRaw(imgEl, rawUrl, cdnUrl) {
    var fallbacks = [cdnUrl, rawUrl].filter(Boolean);
    var index = 0;
    imgEl.addEventListener('error', function () {
      if (index < fallbacks.length) imgEl.src = fallbacks[index++];
    });
  }

  function renderImages() {
    var grid = portalRoot.querySelector('#images-grid');
    var pagination = portalRoot.querySelector('#images-pagination');
    var totalPages = Math.max(1, Math.ceil(allImages.length / IMAGE_PAGE_SIZE));
    imagePage = Math.min(Math.max(1, imagePage), totalPages);
    sortImages();
    grid.innerHTML = '';
    allImages.slice((imagePage - 1) * IMAGE_PAGE_SIZE, imagePage * IMAGE_PAGE_SIZE).forEach(function (img) {
      var cell = document.createElement('div');
      cell.className = 'img-mini';
      cell.innerHTML =
        '<img src="' + esc(img.dataUrl || img.url) + '" alt="" loading="lazy">' +
        '<div class="img-mini-actions">' +
          '<button data-act="delimg" data-name="' + esc(img.name) + '" data-repopath="' + esc(img.repoPath) + '" type="button">删除</button>' +
        '</div>';
      fallbackToRaw(cell.querySelector('img'), img.dataUrl ? '' : img.rawUrl, img.dataUrl ? '' : img.cdnUrl);
      grid.appendChild(cell);
    });
    if (!allImages.length) {
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:24px 0;font-size:13px;color:var(--p-text-3);">暂无图片</div>';
    }
    pagination.hidden = allImages.length <= IMAGE_PAGE_SIZE;
    portalRoot.querySelector('#images-page-info').textContent = imagePage + ' / ' + totalPages;
    portalRoot.querySelector('#images-prev').disabled = imagePage <= 1;
    portalRoot.querySelector('#images-next').disabled = imagePage >= totalPages;
  }

  // 点击缩略图 → 黑底全屏查看大图，点任意处关闭
  function openLightbox(src) {
    var overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.88);z-index:300;display:flex;align-items:center;justify-content:center;cursor:zoom-out;';
    var img = document.createElement('img');
    img.src = src;
    img.style.cssText = 'max-width:92vw;max-height:92vh;border-radius:8px;box-shadow:0 8px 40px rgba(0,0,0,.4);';
    overlay.appendChild(img);
    overlay.addEventListener('click', function () { overlay.remove(); });
    document.body.appendChild(overlay);
  }

  // 压缩大图（手机原图动辄 3-8MB，是加载慢的主因）：
  // 长边压到 ≤1600px、转 JPEG 质量 0.85；GIF/SVG/小图/压不动的原图保持原样
  function compressImageFile(file) {
    return new Promise(function (resolve) {
      function fallback() { resolve({ name: file.name, blob: file }); }
      if (!/^image\//.test(file.type || '')) return fallback();
      if (/^image\/(gif|svg\+xml)$/.test(file.type)) return fallback();
      if (file.size <= 600 * 1024) return fallback();
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        try {
          var maxSide = 1600;
          var w = img.naturalWidth || img.width;
          var h = img.naturalHeight || img.height;
          var scale = Math.min(1, maxSide / Math.max(w, h, 1));
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob(function (blob) {
            if (!blob || blob.size >= file.size) return fallback(); // 没收益就用原图
            resolve({ name: file.name.replace(/\.[^.]+$/, '') + '.jpg', blob: blob });
          }, 'image/jpeg', 0.85);
        } catch (_) { fallback(); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); fallback(); };
      img.src = url;
    });
  }

  // =================================================================
  // 实况照片（Live Photo）：检测 / 预览确认 / 拆分 / 配对
  // 一加/OPPO 动态照片 = 单文件 [JPEG] + [MP4] + [尾缀]，靠 ftyp/oplus_ 标记识别，
  // 按 XMP OpCamera:VideoLength 精确切出纯视频（格式经真机文件验证）。
  // =================================================================

  // 去掉扩展名的小写基名，用于「图 + 视频」同名配对
  function baseNameOf(name) {
    return String(name || '').replace(/\.[^.]+$/, '').toLowerCase();
  }

  // 检测单个图片是否为动态照片（内嵌 MP4），返回拆分坐标与编码提示；
  // 视频文件返回 isVideo 标记并顺带嗅探 HEVC。
  function inspectLiveFile(file) {
    return new Promise(function (resolve) {
      function sniffCodec(buf, done) {
        var bytes = new Uint8Array(buf);
        var s = '';
        for (var j = 0; j < Math.min(bytes.length, 65536); j += 8192) {
          s += String.fromCharCode.apply(null, bytes.subarray(j, Math.min(j + 8192, bytes.length)));
        }
        done(s.indexOf('hvc1') >= 0 || s.indexOf('hev1') >= 0);
      }
      if (!/^image\//.test(file.type || '')) {
        if (/^video\/(mp4|webm)$/.test(file.type || '')) {
          var vr = new FileReader();
          vr.onload = function () {
            sniffCodec(vr.result, function (hevc) {
              resolve({ file: file, isVideo: true, live: false, hevc: hevc });
            });
          };
          vr.onerror = function () { resolve({ file: file, isVideo: true, live: false, hevc: false }); };
          vr.readAsArrayBuffer(file);
        } else {
          resolve({ file: file, isVideo: true, live: false, hevc: false });
        }
        return;
      }
      var reader = new FileReader();
      reader.onerror = function () { resolve({ file: file, isVideo: false, live: false, hevc: false }); };
      reader.onload = function () {
        try {
          var bytes = new Uint8Array(reader.result);
          var hex = '';
          for (var i = 0; i < bytes.length; i += 8192) {
            hex += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 8192, bytes.length)));
          }
          // 扫 MP4 ftyp 盒子（4字节长度 + 'ftyp'）
          var ftyp = -1, second = -1;
          for (var k = 0; k + 8 < bytes.length; k++) {
            if (hex.charCodeAt(k + 4) === 102 && hex.charCodeAt(k + 5) === 116 &&
                hex.charCodeAt(k + 6) === 121 && hex.charCodeAt(k + 7) === 112) {
              if (ftyp < 0) ftyp = k; else if (second < 0) second = k;
              k += 4;
            }
          }
          if (ftyp < 0) { resolve({ file: file, isVideo: false, live: false, hevc: false }); return; }
          // 视频长度：优先 XMP OpCamera:VideoLength，其次视频 Item:Length
          var vLen = -1;
          var m1 = /VideoLength="(\d+)"/.exec(hex);
          if (m1) vLen = parseInt(m1[1], 10);
          else {
            var vi = hex.indexOf('video/mp4');
            if (vi >= 0) {
              var m2 = /Item:Length="(\d+)"/.exec(hex.slice(vi, vi + 400));
              if (m2) vLen = parseInt(m2[1], 10);
            }
          }
          var vEnd = bytes.length;
          if (vLen > 0 && ftyp + vLen <= bytes.length) vEnd = ftyp + vLen;
          else if (second > ftyp) vEnd = second; // 双 ftyp：视频夹在中间，尾缀在后
          sniffCodec(reader.result.slice ? reader.result.slice(ftyp, Math.min(ftyp + 8192, vEnd)) : reader.result, function (hevc) {
            resolve({ file: file, isVideo: false, live: true, videoStart: ftyp, videoEnd: vEnd, hevc: hevc });
          });
        } catch (_) { resolve({ file: file, isVideo: false, live: false, hevc: false }); }
      };
      reader.readAsArrayBuffer(file);
    });
  }

  // 上传预览确认：每张缩略图带「实况」开关（默认=自动检测结果），
  // 确认返回 items（用户可改 live），取消返回 null。
  function showUploadPreview(items) {
    return new Promise(function (resolve) {
      var overlay = document.createElement('div');
      overlay.className = 'portal-picker-overlay';
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:220;display:flex;align-items:center;justify-content:center;';
      var cells = items.map(function (it, idx) {
        var thumb = it.isVideo
          ? '<div style="width:100%;height:84px;display:flex;align-items:center;justify-content:center;background:#0f0f14;color:#fff;font-size:12px;">🎬 ' + esc(it.file.name) + '</div>'
          : '<img src="' + URL.createObjectURL(it.file) + '" alt="" style="width:100%;height:84px;object-fit:cover;display:block;">';
        var liveBox = it.isVideo
          ? '<div style="font-size:11px;color:#eab308;">视频（配对用）</div>'
          : '<label style="display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;user-select:none;">' +
              '<input type="checkbox" data-idx="' + idx + '"' + (it.live ? ' checked' : '') + '> 实况' +
            '</label>';
        var hevcTag = it.hevc
          ? '<div style="font-size:10px;color:#eab308;line-height:1.3;">HEVC：发布后自动生成 H.264 兼容版<br>手机/电脑浏览器都能播放</div>'
          : '';
        var sizeText = (it.file.size / 1024 / 1024).toFixed(1) + 'MB';
        return '<div style="border:1px solid #e5e5e7;border-radius:10px;overflow:hidden;background:#fafafa;">' +
          thumb +
          '<div style="padding:6px 8px;">' +
            '<div style="font-size:11px;color:#6e6e73;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="' + esc(it.file.name) + '">' + esc(it.file.name) + ' · ' + sizeText + '</div>' +
            liveBox + hevcTag +
          '</div>' +
        '</div>';
      }).join('');
      overlay.innerHTML =
        '<div style="background:var(--p-card,#fff);border-radius:14px;padding:16px;width:min(680px,94vw);max-height:82vh;overflow:auto;box-shadow:0 12px 40px rgba(0,0,0,.2);">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
            '<b>确认上传（' + items.length + ' 个文件）</b>' +
            '<span style="font-size:12px;color:#6e6e73;">实况 = 手机长按 / 电脑点 ▶ 播放动图</span>' +
          '</div>' +
          '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:10px;margin-bottom:12px;">' + cells + '</div>' +
          '<div style="display:flex;justify-content:flex-end;gap:8px;">' +
            '<button type="button" class="portal-btn" id="live-preview-cancel">取消</button>' +
            '<button type="button" class="portal-btn portal-btn-primary" id="live-preview-ok">确认上传</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(overlay);
      overlay.querySelector('#live-preview-cancel').addEventListener('click', function () {
        overlay.remove(); resolve(null);
      });
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) { overlay.remove(); resolve(null); }
      });
      overlay.querySelector('#live-preview-ok').addEventListener('click', function () {
        overlay.querySelectorAll('input[type=checkbox][data-idx]').forEach(function (cb) {
          items[parseInt(cb.dataset.idx, 10)].live = cb.checked;
        });
        overlay.remove();
        resolve(items);
      });
    });
  }

  // 压缩封面（动态照片拆出的 JPEG 段同样压缩；GIF/SVG/小图保持原样）
  function compressCoverBlob(blob, origName) {
    if (!/^image\//.test(blob.type || '') || /^image\/(gif|svg\+xml)$/.test(blob.type || '') || blob.size <= 600 * 1024) {
      return Promise.resolve({ name: origName.replace(/\.[^.]+$/, '') + '.jpg', blob: blob });
    }
    return compressImageFile(new File([blob], origName, { type: blob.type || 'image/jpeg' }));
  }

  // 构造上传条目（图片/视频通用）；isVideo 由扩展名判定
  function buildEntry(fileLike, name, dir) {
    return new Promise(function (resolve, reject) {
      var repoPath = IMG_DIR + '/' + dir + '/' + name;
      var reader = new FileReader();
      reader.onload = function () {
        resolve({
          staged: true,
          isVideo: /\.(mp4|webm)$/i.test(name),
          blob: fileLike.blob,
          dataUrl: String(reader.result),
          name: name,
          dir: dir,
          repoPath: repoPath,
          url: ASSET_PREFIX + dir + '/' + name,
          rawUrl: rawImgUrl(repoPath),
          cdnUrl: cdnImgUrl(repoPath),
        });
      };
      reader.onerror = reject;
      reader.readAsDataURL(fileLike.blob);
    });
  }

  function makePlainJob(file, dir) {
    return compressImageFile(file).then(function (prepared) {
      var ext = ((prepared.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '')) || 'jpg';
      // buildEntry 是异步的：必须等它 resolve 再包成数组，否则 entries 里装的是 Promise，
      // p.url / p.name 全是 undefined，说说正文就会写成 ![image](undefined)，图片也不会被提交。
      return buildEntry(prepared, datedName(ext), dir)
        .then(attachThumb)
        .then(function (entry) { return [entry]; });
    });
  }

  // 实况对：封面压缩后与视频共用一个日期序号（X.jpg + X.mp4），视频原样不压缩
  function makeLiveJob(coverLike, videoLike, origName, dir) {
    return compressCoverBlob(coverLike, origName).then(function (prepared) {
      var imgName = datedName('jpg');
      var vidName = imgName.replace(/\.jpg$/i, '.mp4');
      return Promise.all([
        buildEntry(prepared, imgName, dir).then(attachThumb),
        buildEntry({ blob: videoLike }, vidName, dir),
      ]);
    });
  }

  // gallery 的图片必须带同名 .thumb.jpg，否则 CI 会判定「缺缩略图」去装 80MB 的 ffmpeg（要几分钟）。
  // 浏览器里直接用 canvas 生成 480px 缩略图，和 media-prep.mjs 的 scale='min(480,iw)':-2 对齐。
  function makeThumbDataUrl(dataUrl, maxW, quality) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        try {
          var scale = Math.min(1, maxW / (img.naturalWidth || maxW));
          var w = Math.max(1, Math.round((img.naturalWidth || maxW) * scale));
          var h = Math.max(1, Math.round((img.naturalHeight || maxW) * scale));
          var cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          var ctx = cv.getContext('2d');
          if (ctx.imageSmoothingQuality) ctx.imageSmoothingQuality = 'high';
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(cv.toDataURL('image/jpeg', quality || 0.8));
        } catch (_) { resolve(''); }
      };
      img.onerror = function () { resolve(''); };
      img.src = dataUrl;
    });
  }

  // 给 gallery 里的图片条目补上缩略图（视频不需要；文章配图目录不在 CI 判定范围内，也就不生成）
  function attachThumb(entry) {
    if (!entry || entry.isVideo || entry.dir !== 'gallery') return entry;
    return makeThumbDataUrl(entry.dataUrl, 480, 0.8).then(function (thumb) {
      if (thumb) {
        entry.thumbDataUrl = thumb;
        entry.thumbRepoPath = entry.repoPath.replace(/\.[a-z0-9]+$/i, '') + '.thumb.jpg';
      }
      return entry;
    });
  }

  // 条目 → 提交文件列表（图片带上伴生缩略图）
  function entryCommitFiles(entry) {
    var files = [{ path: entry.repoPath, dataUrl: entry.dataUrl }];
    if (entry.thumbDataUrl && entry.thumbRepoPath) {
      files.push({ path: entry.thumbRepoPath, dataUrl: entry.thumbDataUrl });
    }
    return files;
  }

  // 按「实况」开关拆分/配对，产出上传条目列表
  function prepareLiveAware(items, dir, progressEl) {
    var arr = (items || []).filter(function (it) { return it && it.file; });
    if (!arr.length) return Promise.reject(new Error('未选择文件'));
    if (progressEl) { progressEl.hidden = false; progressEl.textContent = '处理中…'; }
    var errors = [];
    var notes = [];
    var videoByName = {};
    arr.forEach(function (it) { if (it.isVideo) videoByName[baseNameOf(it.file.name)] = it; });
    var usedVideo = {};
    var jobs = [];
    arr.forEach(function (it) {
      if (it.isVideo) return;
      var base = baseNameOf(it.file.name);
      if (it.live && it.videoStart) {
        // 内嵌视频：拆成 封面(JPEG段) + 纯视频
        jobs.push(makeLiveJob(it.file.slice(0, it.videoStart), it.file.slice(it.videoStart, it.videoEnd), it.file.name, dir));
        if (videoByName[base]) notes.push('「' + it.file.name + '」已使用内嵌视频，外部同名视频已忽略');
        return;
      }
      if (it.live && videoByName[base]) {
        usedVideo[base] = true;
        jobs.push(makeLiveJob(it.file, videoByName[base].file, it.file.name, dir));
        return;
      }
      if (it.live) {
        errors.push('「' + it.file.name + '」勾选了实况，但未检测到内嵌视频、也没有同名视频文件');
        return;
      }
      jobs.push(makePlainJob(it.file, dir)); // 普通图片
    });
    arr.forEach(function (it) {
      if (it.isVideo && !usedVideo[baseNameOf(it.file.name)]) {
        notes.push('视频「' + it.file.name + '」没有配对的实况图片，已忽略');
      }
    });
    if (errors.length) {
      if (progressEl) { progressEl.hidden = true; progressEl.textContent = ''; }
      return Promise.reject(new Error(errors.join('；')));
    }
    if (notes.length && progressEl) progressEl.textContent = notes.join('；');
    return Promise.all(jobs).then(function (lists) {
      var entries = [];
      lists.forEach(function (list) { list.forEach(function (e) { entries.push(e); }); });
      return entries;
    });
  }

  // 统一的「选文件 → 检测 → 预览确认 → 处理」入口；mode: images / memoStage / postStage
  function handleFilesForUpload(files, mode, dir, progressEl) {
    var arr = Array.prototype.slice.call(files || []);
    if (!arr.length) return Promise.reject(new Error('未选择文件'));
    return mapLimit(arr, 3, inspectLiveFile).then(function (items) {
      return showUploadPreview(items);
    }).then(function (items) {
      if (!items) { if (progressEl) progressEl.hidden = true; return null; } // 用户取消
      return prepareLiveAware(items, dir, progressEl).then(function (entries) {
        if (mode === 'images') {
          if (progressEl) progressEl.textContent = '提交中…';
          var commitFiles = [];
          entries.forEach(function (entry) { commitFiles.push.apply(commitFiles, entryCommitFiles(entry)); });
          return commitRepoFiles(commitFiles, 'Upload ' + entries.length + ' file' + (entries.length > 1 ? 's' : '')).then(function (commit) {
            entries.forEach(function (e) { e.commitSha = commit.sha; });
            entries.filter(function (e) { return !e.isVideo; }).forEach(function (r) { allImages.unshift(r); }); // 视频不占图片格子
            imagePage = 1;
            renderImages();
            var imgCount = entries.filter(function (e) { return !e.isVideo; }).length;
            if (progressEl) progressEl.textContent = '上传完成';
            toast('已上传 ' + imgCount + ' 张图片' + (entries.length > imgCount ? '（含实况视频）' : ''));
            if (commit.sha) { buildWatch.sha = commit.sha; watchLatestRun(); }
            _datedSeq.prefix = '';
            setTimeout(function () { if (progressEl) progressEl.hidden = true; }, 1500);
            return entries;
          });
        }
        if (mode === 'memoStage') {
          entries.forEach(function (entry) { memoPhotos.push(entry); });
          renderMemoPhotos();
          var mImg = entries.filter(function (e) { return !e.isVideo; }).length;
          toast('已暂存 ' + mImg + ' 张图片' + (entries.length > mImg ? '（含实况视频）' : '') + '，发表时统一上传');
          return entries;
        }
        // postStage：图片插入正文，视频作为伴生文件一并暂存
        entries.forEach(function (r) {
          pendingEditorImages.push(r);
          if (!r.isVideo) useImage(r.url, r.rawUrl || r.url, r.name, r.dataUrl);
        });
        var pImg = entries.filter(function (e) { return !e.isVideo; }).length;
        toast('已暂存 ' + pImg + ' 张图片' + (entries.length > pImg ? '（含实况视频）' : '') + '，发布时一次提交');
        return entries;
      });
    }).catch(function (e) {
      if (progressEl) { progressEl.hidden = true; progressEl.textContent = ''; }
      toast((e && e.message ? e.message : '处理失败') + '，请重试', true);
      return null;
    });
  }

  function uploadImages() {
    var input = portalRoot.querySelector('#img-file');
    var files = input.files;
    if (!files || !files.length) { toast('请选择图片', true); return; }
    var progress = portalRoot.querySelector('#img-progress');
    progress.hidden = false;
    handleFilesForUpload(files, 'images', 'gallery', progress).then(function () {
      portalRoot.querySelector('#img-file').value = '';
    });
  }

  // =================================================================
  // 图片选择面板（编辑器内插入/说说添加）
  // =================================================================
  // 填充选择弹窗的图片网格（新图会自然出现在最前）
  function fillPickerGrid(overlay) {
    var grid = overlay.querySelector('#picker-grid');
    if (!grid) return;
    grid.innerHTML = '';
    allImages.slice(0, 40).forEach(function (img) {
      var item = document.createElement('div');
      item.className = 'picker-item';
      item.style.cssText = 'cursor:pointer;border:2px solid transparent;border-radius:8px;overflow:hidden;';
      item.innerHTML =
        '<img src="' + esc(img.url) + '" alt="" style="width:100%;height:80px;object-fit:cover;display:block;">' +
        '<div style="font-size:10px;color:#6e6e73;padding:4px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + esc(img.name) + '</div>';
      fallbackToRaw(item.querySelector('img'), img.rawUrl, img.cdnUrl);
      item.addEventListener('click', function () {
        useImage(img.url, img.rawUrl || img.url, img.name);
        overlay.remove();
      });
      grid.appendChild(item);
    });
    if (!allImages.length) {
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:24px 0;font-size:13px;color:var(--p-text-3);">暂无图片，可直接上传</div>';
    }
  }

  function openPicker() {
    showPicker(); // 立即弹出，图片列表后台加载
    if (!allImages.length) {
      var grid = portalRoot.querySelector('#picker-grid');
      if (grid) grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:24px 0;font-size:13px;color:var(--p-text-3);">图片列表加载中…</div>';
      loadAllImages().then(function () {
        if (document.body.contains(grid)) fillPickerGrid(grid);
      }).catch(function () {
        if (document.body.contains(grid)) grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:24px 0;font-size:13px;color:var(--p-text-3);">列表加载失败，可直接上传图片</div>';
      });
    }
  }

  function showPicker() {
    var overlay = document.createElement('div');
    overlay.className = 'portal-picker-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:200;display:flex;align-items:center;justify-content:center;';
    overlay.innerHTML =
      '<div class="portal-picker" style="background:var(--p-card,#fff);border-radius:14px;padding:16px;width:min(640px,92vw);max-height:78vh;overflow:auto;box-shadow:0 12px 40px rgba(0,0,0,.2);">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">' +
          '<b>添加图片</b>' +
          '<button type="button" class="portal-picker-close" style="border:0;background:none;font-size:18px;cursor:pointer;">✕</button>' +
        '</div>' +
        '<div class="upload-row" style="display:flex;gap:8px;align-items:center;margin-bottom:10px;">' +
          '<button type="button" class="portal-btn" id="picker-browse">上传图片</button>' +
          '<span style="font-size:13px;color:#6e6e73;" id="picker-file-name">选取文件：未选择文件</span>' +
          '<input type="file" id="picker-file" multiple accept="image/*,video/mp4,video/webm" style="display:none">' +
        '</div>' +
        '<div id="picker-progress" style="font-size:13px;color:#6e6e73;margin-bottom:8px;" hidden></div>' +
        '<div style="font-size:13px;color:#6e6e73;margin-bottom:8px;">或选择已有图片：</div>' +
        '<div class="picker-grid" id="picker-grid" style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px;"></div>' +
      '</div>';
    document.body.appendChild(overlay);

    overlay.querySelector('.portal-picker-close').addEventListener('click', function () {
      overlay.remove();
    });
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) overlay.remove();
    });

    var grid = overlay.querySelector('#picker-grid');
    fillPickerGrid(overlay);

    var browse = overlay.querySelector('#picker-browse');
    var fileInput = overlay.querySelector('#picker-file');
    browse.addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () {
      var files = fileInput.files;
      if (!files || !files.length) return;
      overlay.querySelector('#picker-file-name').textContent = '选取文件：' + Array.from(files).map(function (f) { return f.name; }).join(', ');
      // 说说模式：只本地暂存（拆分/压缩 + dataUrl 预览），发表时统一上传
      if (editMode === 'memo') {
        overlay.querySelector('#picker-file-name').textContent = '确认中…';
        var memoDirSel = portalRoot.querySelector('#memo-img-dir');
        var memoDir = memoDirSel && /^(gallery|movies|books)$/.test(memoDirSel.value) ? memoDirSel.value : 'gallery';
        handleFilesForUpload(files, 'memoStage', memoDir, overlay.querySelector('#picker-progress')).then(function (entries) {
          overlay.querySelector('#picker-file-name').textContent = entries
            ? '已暂存，发表时统一上传'
            : '选取文件：未选择文件';
        });
        return;
      }
      var dir = safeSlug(editingSlug) || safeSlug(portalRoot.querySelector('#edit-slug').value) || 'gallery';
      handleFilesForUpload(files, 'postStage', dir, overlay.querySelector('#picker-progress')).then(function (entries) {
        if (entries) setTimeout(function () { if (document.body.contains(overlay)) overlay.remove(); }, 600);
      });
    });
  }

  function useImage(siteUrl, rawUrl, name, dataUrl) {
    // 兜底：没有文件名/地址的条目直接拒绝，避免写出 ![[image]] / ![](undefined) 这种坏引用
    if (!name && !siteUrl) { toast('这张图还没准备好，请重新添加', true); return; }
    if (editMode === 'post') {
      // Markdown 光标处插入图片语法；若当前在预览则切回编辑
      // 统一采用 Obsidian 双链形式 ![[文件名]]，与手写博客一致（构建端会解析成图片）
      setEditorView('edit');
      var ta = portalRoot.querySelector('#edit-body');
      var mdText = '\n![[' + (name || 'image') + ']]\n';
      var start = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length;
      var end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : ta.value.length;
      ta.setRangeText(mdText, start, end, 'end');
      ta.focus();
    } else {
      // 说说模式：加入集中图集
      memoPhotos.push({ url: siteUrl, rawUrl: rawUrl || siteUrl, name: name, dataUrl: dataUrl || '' });
      renderMemoPhotos();
    }
  }

  function renderMemoPhotos() {
    var box = portalRoot.querySelector('#memo-photos');
    box.innerHTML = '';
    memoPhotos.forEach(function (p, idx) {
      if (p.isVideo) return; // 实况视频是伴生文件，不占格子
      var cell = document.createElement('div');
      cell.className = 'memo-photo';
      cell.innerHTML = '<img src="' + esc(p.dataUrl || p.url) + '" alt="">' +
        '<button class="memo-photo-rm" type="button">✕</button>';
      fallbackToRaw(cell.querySelector('img'), p.rawUrl || '', p.cdnUrl || '');
      cell.querySelector('.memo-photo-rm').addEventListener('click', function () {
        var removed = memoPhotos[idx];
        memoPhotos.splice(idx, 1);
        if (removed && !removed.isVideo) {
          // 连带移除配对的实况视频（同名 .mp4）
          var pairName = removed.name.replace(/\.jpg$/i, '.mp4');
          for (var i = memoPhotos.length - 1; i >= 0; i--) {
            if (memoPhotos[i].isVideo && memoPhotos[i].name === pairName) memoPhotos.splice(i, 1);
          }
        }
        renderMemoPhotos();
      });
      box.appendChild(cell);
    });
    // 微信式 "+" 格
    var add = document.createElement('div');
    add.className = 'memo-photo-add';
    add.innerHTML = '<i class="fa-solid fa-plus" aria-hidden="true"></i>';
    box.appendChild(add);
  }

  // =================================================================
  // Status
  // =================================================================
  // 构建队列自愈：连续快速删除/发布时 GitHub 偶发把一次构建挂住（占住队列），
  // 自动取消多余的、只留最新一条；最新一条也卡住（>5 分钟）则取消并重新触发构建
  function checkStuckRuns() {
    if (!state.token) return;
    gh('/repos/' + state.repo + '/actions/runs?per_page=8').then(function (d) {
      var runs = (d.workflow_runs || []).filter(function (r) {
        return r.status === 'in_progress' || r.status === 'pending' || r.status === 'queued';
      });
      if (!runs.length) return; // runs 按创建时间倒序，最新在前
      var now = Date.now();
      var STUCK_MS = 5 * 60 * 1000;
      var cancelList = runs.slice(1); // 除最新外的活跃构建（新构建已取代它们，属漏网之鱼）
      var needRedispatch = false;
      var newestAge = now - Date.parse(runs[0].created_at);
      if (newestAge > STUCK_MS) { // 最新一条也卡住：取消并重新触发
        cancelList.push(runs[0]);
        needRedispatch = true;
      }
      if (!cancelList.length) return;
      return Promise.all(cancelList.map(function (r) {
        return gh('/repos/' + state.repo + '/actions/runs/' + r.id + '/cancel', { method: 'POST' })
          .catch(function () { /* 已自然结束等情况忽略 */ });
      })).then(function () {
        toast('检测到 ' + cancelList.length + ' 个卡住的构建，已自动解除');
        if (needRedispatch) {
          return gh('/repos/' + state.repo + '/actions/workflows/' + WORKFLOW + '/dispatches', {
            method: 'POST',
            body: { ref: 'main' },
          });
        }
      }).catch(function () { /* 静默 */ });
    }).catch(function () { /* 静默 */ });
  }

  function fmtClock(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '-';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  // ===== 构建状态指示器：发布/删除后全程可见（构建中 → 已上线/失败） =====
  var buildWatch = { sha: '', timer: null, started: 0 };
  function setChip(cls, text, autoHide) {
    var chip = document.getElementById('build-chip');
    if (!chip) return;
    chip.className = 'build-chip' + (cls ? ' ' + cls : '');
    chip.textContent = text;
    chip.hidden = false;
    if (autoHide) setTimeout(function () { chip.hidden = true; }, 8000);
  }
  function noteAction() {
    // 发布/删除后会有一条新提交：盯住它的构建直到完成
    gh('/repos/' + state.repo + '/commits?per_page=1').then(function (cs) {
      var c = cs && cs[0];
      if (!c) return;
      buildWatch.sha = c.sha;
      watchLatestRun();
    }).catch(function () { /* 静默 */ });
  }
  function watchLatestRun() {
    if (buildWatch.timer) clearInterval(buildWatch.timer);
    buildWatch.started = Date.now();
    setChip('is-building', '⟳ 构建中…');
    function poll() {
      if (Date.now() - buildWatch.started > 240000) { // 超过 4 分钟：停止轮询
        clearInterval(buildWatch.timer);
        buildWatch.timer = null;
        setChip('is-building', '⟳ 构建时间较长，详见 Status');
        return;
      }
      gh('/repos/' + state.repo + '/actions/runs?per_page=1').then(function (d) {
        var r = d.workflow_runs && d.workflow_runs[0];
        if (!r) return;
        // 只有当结束的构建就是"目标提交"（含正文的最后一次提交）时才算终态；
        // 暂存图片等中间提交的构建成功不代表已上线
        var matched = !buildWatch.sha || (r.head_sha || '').indexOf(buildWatch.sha) === 0;
        if (r.status !== 'completed') {
          var sec = r.run_started_at
            ? Math.max(0, Math.round((Date.now() - Date.parse(r.run_started_at)) / 1000))
            : Math.round((Date.now() - buildWatch.started) / 1000);
          // 排队(queued/pending) 和 开跑(in_progress) 分开展示，读秒从构建真正开始算
          setChip('is-building', r.status === 'in_progress' ? '⟳ 构建中 ' + sec + 's' : '⟳ 排队构建中…');
          return;
        }
        if (!matched) {
          // 中间构建结束了，目标提交的构建还在后面 —— 继续等
          setChip('is-building', '⟳ 构建中 ' + Math.round((Date.now() - buildWatch.started) / 1000) + 's');
          return;
        }
        clearInterval(buildWatch.timer);
        buildWatch.timer = null;
        if (r.conclusion === 'success') {
          setChip('is-ok', '✓ 已上线', true);
        } else {
          setChip('is-fail', '✗ 构建失败，详见 Status');
        }
      }).catch(function () { /* 网络抖动静默，等下一轮 */ });
    }
    buildWatch.timer = setInterval(poll, 4000);
    poll();
  }

  function loadStatus() {
    Promise.all([
      gh('/repos/' + state.repo + '/commits?per_page=1'),
      gh('/repos/' + state.repo + '/actions/workflows/' + WORKFLOW + '/runs?per_page=3'),
    ]).then(function (res) {
      var cs = res[0] || [];
      var runs = (res[1] && res[1].workflow_runs) || [];
      var c = cs[0];
      var latest = runs[0];

      // Site Content
      portalRoot.querySelector('#status-commit').textContent = c
        ? (c.sha.slice(0, 7) + ' ' + (c.commit.message || '').split('\n')[0])
        : '-';
      portalRoot.querySelector('#status-commit-time').textContent = c ? '提交于 ' + fmtClock(c.commit.author.date) : '-';

      // Build
      var buildEl = portalRoot.querySelector('#status-build');
      var buildTimeEl = portalRoot.querySelector('#status-build-time');
      var latestEl = portalRoot.querySelector('#status-latest');
      if (!latest) {
        buildEl.textContent = '尚未构建';
        buildTimeEl.textContent = '-';
        latestEl.textContent = '-';
        return;
      }
      var building = latest.status !== 'completed';
      var ok = latest.conclusion === 'success';
      var dur = '';
      if (latest.run_started_at && latest.updated_at) {
        dur = Math.round((Date.parse(latest.updated_at) - Date.parse(latest.run_started_at)) / 1000) + 's';
      }
      buildEl.textContent = building ? '构建中…' : (ok ? '成功' : '失败') + (dur ? ' · 用时 ' + dur : '');
      buildTimeEl.textContent = building
        ? ('开始于 ' + fmtClock(latest.run_started_at))
        : ('完成于 ' + fmtClock(latest.updated_at));

      // 最新改动是否已构建上线（对比最新提交与最新构建的 sha）
      var commitSha = c ? c.sha : '';
      var runSha = latest.head_sha || '';
      var mine = commitSha && runSha.indexOf(commitSha) === 0;
      if (building) {
        latestEl.textContent = mine ? '⏳ 正在构建最新改动' : '⏳ 构建队列中，最新改动稍后构建';
        latestEl.className = 'portal-stat-value is-waiting';
      } else if (ok && mine) {
        latestEl.textContent = '✓ 最新改动已上线';
        latestEl.className = 'portal-stat-value is-ok';
      } else if (!ok) {
        latestEl.textContent = '✗ 最新一次构建失败';
        latestEl.className = 'portal-stat-value is-fail';
      } else {
        latestEl.textContent = '⏳ 最新改动等待构建（稍后自动构建）';
        latestEl.className = 'portal-stat-value is-waiting';
      }
    }).catch(function () {
      portalRoot.querySelector('#status-build').textContent = '获取失败';
      portalRoot.querySelector('#status-commit').textContent = '获取失败';
    });
  }

  function rebuildSite() {
    var btn = portalRoot.querySelector('#btn-rebuild');
    btn.disabled = true;
    gh('/repos/' + state.repo + '/actions/workflows/' + WORKFLOW + '/dispatches', {
      method: 'POST',
      body: { ref: 'main' },
    }).then(function () {
      toast('已触发重新构建');
      watchLatestRun();
      setTimeout(loadStatus, 1500);
    }).catch(function (e) {
      toast('触发失败: ' + e.message, true);
    }).finally(function () {
      btn.disabled = false;
    });
  }

  // =================================================================
  // Posts 列表事件（Edit/Delete）
  // =================================================================
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('#portal-root .post-item-actions button[data-act]');
    if (!btn) return;
    var act = btn.dataset.act;
    var slug = btn.dataset.slug;
    if (act === 'edit') {
      if (!state.token) { toast('请先登录', true); return; }
      loadPostForEdit(slug);
    }
    if (act === 'delete') {
      if (!window.confirm('确定删除文章 ' + slug + ' 吗？')) return;
      // 先从本地移除并立即重渲染（目录 API 有缓存，删除后立刻拉列表可能仍含已删文件导致 404）
      var idx = -1, removed = null;
      allPosts.forEach(function (p, i) { if (p.slug === slug) idx = i; });
      if (idx >= 0) {
        removed = allPosts[idx];
        allPosts.splice(idx, 1);
        var q = (portalRoot.querySelector('#posts-search') || {}).value || '';
        renderPosts(allPosts, q.trim().toLowerCase());
      }
      getFile(POSTS_DIR + '/' + slug + '.md').then(function (fileData) {
        return deleteFile(POSTS_DIR + '/' + slug + '.md', 'Delete post: ' + slug, fileData.sha);
      }).then(function () {
        toast('已删除');
        clearLS(LS.post_cache);
        loadPosts();
        noteAction();
      }).catch(function (err) {
        if (removed) {
          allPosts.push(removed);
          allPosts.sort(function (a, b) { return (b.dateMs || 0) - (a.dateMs || 0); });
          var q2 = (portalRoot.querySelector('#posts-search') || {}).value || '';
          renderPosts(allPosts, q2.trim().toLowerCase());
        }
        toast('删除失败: ' + err.message, true);
      });
    }
  });


  // ---------- 初始化 ----------
  function init() {
    // 博客框架内页面（存在 #portal-root 挂载点，如 portal.html）：直接挂载；
    // 否则保留 hash 站内视图路由
    if (document.getElementById('portal-root')) {
      mountPortal();
    } else {
      window.addEventListener('hashchange', route);
      route();
    }
  }

  init();
})();
