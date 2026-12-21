/*!
 * festival.js — 节日提醒卡片 + 全屏烟花（Haelcy Blog，2026-12-21）
 * ------------------------------------------------------------------
 * 玩法参考 fomal.cc 的 festival.js / celebrate.js（hexo-theme-fomalhaut，Apache-2.0），
 * 按本站改写：数据仍是一张 FESTIVALS 表，日期写法 solar / term / lunar / week。
 * 命中当天：左上角一张通知卡（10 秒自动消失，可点 ×），celebrate:true 时再放全屏烟花。
 * 调试：console 里 haelcyFestival.list 看全表；haelcyFestival.preview('national') 强制预览；
 *       任意页面地址加 ?festival=national 或 #festival=national 也能直接看。
 * ------------------------------------------------------------------ */
(function () {
  'use strict';

  var FESTIVALS = [
  {
    "id": "new-year",
    "title": "元旦",
    "message": "{year}年元旦快乐，新的一年开始了。",
    "type": "success",
    "celebrate": true,
    "colors": [
      "#ffd166",
      "#ff6b6b",
      "#ffd700",
      "#fff1a8"
    ],
    "solar": [
      [
        1,
        1
      ]
    ]
  },
  {
    "id": "valentine",
    "title": "情人节",
    "message": "今天是情人节\n愿真心都不被辜负。",
    "type": "success",
    "celebrate": true,
    "colors": [
      "#ff7eb6",
      "#ff5c8a",
      "#ffc2dd",
      "#fff0f6"
    ],
    "solar": [
      [
        2,
        14
      ]
    ]
  },
  {
    "id": "womens-day",
    "title": "妇女节",
    "message": "今天是妇女节\n祝大家节日愉快。",
    "type": "success",
    "solar": [
      [
        3,
        8
      ]
    ]
  },
  {
    "id": "april-fool",
    "title": "愚人节",
    "type": "warning",
    "solar": [
      [
        4,
        1
      ]
    ],
    "pick": [
      "非常抱歉，因为一些不可控的原因，博客可能要停更三天。",
      "友情提示：今天遇到的消息，建议都先怀疑一下。",
      "据说今天许的愿都不作数，明天再许一次吧。",
      "刚刚那条更新日志说错了，其实什么也没改。",
      "本条通知不承担任何法律责任。",
      "原计划今天发布新文章，后来想想还是算了。",
      "今天的烦恼，一句「开玩笑的」就能化解。",
      "愚人节最早的玩笑，大概是把日期写错。"
    ]
  },
  {
    "id": "labour-day",
    "title": "劳动节",
    "message": "劳动节快乐\n向每一位认真生活的人致敬。",
    "type": "success",
    "celebrate": true,
    "solar": [
      [
        5,
        1
      ]
    ]
  },
  {
    "id": "youth-day",
    "title": "青年节",
    "message": "青年节快乐\n青春不是回忆逝去，而是把握现在。",
    "type": "success",
    "solar": [
      [
        5,
        4
      ]
    ]
  },
  {
    "id": "valentine-520",
    "title": "520 情人节",
    "message": "今天是 520\n愿你有想见的人，也有想去的地方。",
    "type": "success",
    "celebrate": true,
    "colors": [
      "#ff7eb6",
      "#ff5c8a",
      "#ffc2dd",
      "#fff0f6"
    ],
    "solar": [
      [
        5,
        20
      ]
    ]
  },
  {
    "id": "childrens-day",
    "title": "儿童节",
    "message": "儿童节快乐\n愿你心里那个小孩一直没有走远。",
    "type": "success",
    "celebrate": true,
    "solar": [
      [
        6,
        1
      ]
    ]
  },
  {
    "id": "party-day",
    "title": "建党节",
    "message": "祝中国共产党{since:1921}岁生日快乐。",
    "type": "success",
    "celebrate": true,
    "solar": [
      [
        7,
        1
      ]
    ]
  },
  {
    "id": "army-day",
    "title": "建军节",
    "message": "八一建军节\n向守卫安宁的人致敬。",
    "type": "success",
    "celebrate": true,
    "solar": [
      [
        8,
        1
      ]
    ]
  },
  {
    "id": "surrender",
    "title": "日本投降纪念日",
    "message": "今天是日本宣布无条件投降{since:1945}周年。",
    "type": "info",
    "solar": [
      [
        8,
        15
      ]
    ]
  },
  {
    "id": "teachers-day",
    "title": "教师节",
    "message": "教师节快乐\n感谢每一位认真教书的人。",
    "type": "success",
    "solar": [
      [
        9,
        10
      ]
    ]
  },
  {
    "id": "national",
    "title": "国庆节",
    "message": "祝祖国{since:1949}岁生日快乐！",
    "type": "success",
    "celebrate": true,
    "colors": [
      "#ffd166",
      "#ff6b6b",
      "#ffd700",
      "#fff1a8"
    ],
    "solar": [
      [
        10,
        1
      ],
      [
        10,
        2
      ],
      [
        10,
        3
      ]
    ]
  },
  {
    "id": "christmas-eve",
    "title": "平安夜",
    "message": "平安夜\n愿平安与你同行。",
    "type": "info",
    "celebrate": true,
    "colors": [
      "#a5d8ff",
      "#74c0fc",
      "#e9ecef",
      "#ffd166"
    ],
    "solar": [
      [
        12,
        24
      ]
    ]
  },
  {
    "id": "christmas",
    "title": "圣诞节",
    "message": "圣诞节快乐\n愿你这个冬天顺利。",
    "type": "success",
    "celebrate": true,
    "colors": [
      "#a5d8ff",
      "#74c0fc",
      "#e9ecef",
      "#ffd166"
    ],
    "solar": [
      [
        12,
        25
      ]
    ]
  },
  {
    "id": "mothers-day",
    "title": "母亲节",
    "message": "母亲节\n如果有空，记得跟妈妈说句话。",
    "type": "success",
    "week": [
      5,
      0,
      2
    ]
  },
  {
    "id": "fathers-day",
    "title": "父亲节",
    "message": "父亲节\n如果有空，记得陪爸爸说说话。",
    "type": "success",
    "week": [
      6,
      0,
      3
    ]
  },
  {
    "id": "thanksgiving",
    "title": "感恩节",
    "message": "感恩节\n谢谢你还在这里。",
    "type": "info",
    "week": [
      11,
      4,
      4
    ]
  },
  {
    "id": "qingming",
    "title": "清明",
    "message": "今日清明\n春和景明，记得问候远方的亲人。",
    "type": "info",
    "term": [
      4,
      7
    ]
  },
  {
    "id": "dongzhi",
    "title": "冬至",
    "message": "今日冬至\n记得吃一碗热汤圆或饺子。",
    "type": "info",
    "term": [
      12,
      24
    ]
  },
  {
    "id": "spring-festival",
    "title": "春节",
    "message": "{year}年新春快乐\n愿你心想事成，诸事顺利。",
    "type": "success",
    "celebrate": true,
    "colors": [
      "#ff4d4f",
      "#ffd166",
      "#ffa940",
      "#fff1a8"
    ],
    "lunar": [
      [
        "腊月",
        "廿九"
      ],
      [
        "腊月",
        "三十"
      ],
      [
        "正月",
        "初一"
      ],
      [
        "正月",
        "初二"
      ],
      [
        "正月",
        "初三"
      ],
      [
        "正月",
        "初四"
      ],
      [
        "正月",
        "初五"
      ],
      [
        "正月",
        "初六"
      ]
    ]
  },
  {
    "id": "lantern",
    "title": "元宵节",
    "message": "元宵节快乐\n愿灯火可亲，所愿皆成。",
    "type": "success",
    "celebrate": true,
    "colors": [
      "#ff4d4f",
      "#ffd166",
      "#ffa940",
      "#fff1a8"
    ],
    "lunar": [
      [
        "正月",
        "十五"
      ]
    ]
  },
  {
    "id": "dragon-boat",
    "title": "端午节",
    "message": "端午安康\n记得吃一只粽子。",
    "type": "success",
    "celebrate": true,
    "lunar": [
      [
        "五月",
        "初五"
      ]
    ]
  },
  {
    "id": "qixi",
    "title": "七夕节",
    "message": "又到七夕\n黄昏后，柳梢头，人间自有相逢。",
    "type": "success",
    "celebrate": true,
    "colors": [
      "#ff7eb6",
      "#ff5c8a",
      "#ffc2dd",
      "#fff0f6"
    ],
    "lunar": [
      [
        "七月",
        "初七"
      ]
    ]
  },
  {
    "id": "mid-autumn",
    "title": "中秋节",
    "message": "中秋快乐\n愿你与牵挂的人共此一轮月。",
    "type": "success",
    "celebrate": true,
    "lunar": [
      [
        "八月",
        "十五"
      ]
    ]
  },
  {
    "id": "chongyang",
    "title": "重阳节",
    "message": "重阳\n天高秋深，宜登高，也宜问候家里的长辈。",
    "type": "success",
    "lunar": [
      [
        "九月",
        "初九"
      ]
    ]
  },
  {
    "id": "laba",
    "title": "腊八节",
    "message": "腊八节\n记得喝一碗腊八粥。",
    "type": "success",
    "lunar": [
      [
        "腊月",
        "初八"
      ]
    ]
  }
];

  var STORAGE_KEY = 'haelcy-festival-shown';
  var ICON = {
    success: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M7.2 12.4l3.1 3.1 6.4-6.6" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    warning: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M12 6.6v7" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="17" r="1.35" fill="#fff"/></svg>',
    info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor"/><circle cx="12" cy="7.4" r="1.35" fill="#fff"/><path d="M12 10.6v7" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/></svg>',
    error: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M8.4 8.4l7.2 7.2M15.6 8.4l-7.2 7.2" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/></svg>'
  };

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function today() {
    try {
      var parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      var m = {};
      parts.forEach(function (p) { m[p.type] = p.value; });
      return { y: Number(m.year), m: Number(m.month), d: Number(m.day) };
    } catch (e) {
      var d = new Date();
      return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() };
    }
  }
  function dateKey(t) { return t.y + '-' + pad2(t.m) + '-' + pad2(t.d); }

  function lunarOf(t) {
    if (typeof solar2lunar !== 'function') return null;
    try { return solar2lunar(t.y, t.m, t.d); } catch (e) { return null; }
  }
  function nthWeekday(t, month, weekday, nth) {
    var first = new Date(Date.UTC(t.y, month - 1, 1)).getUTCDay();
    var day = 1 + (weekday - first + 7) % 7 + 7 * (nth - 1);
    var dim = new Date(Date.UTC(t.y, month, 0)).getUTCDate();
    return day <= dim ? day : -1;
  }
  function match(f, t, l) {
    var k;
    if (f.solar) for (k = 0; k < f.solar.length; k++) if (f.solar[k][0] === t.m && f.solar[k][1] === t.d) return true;
    if (f.term && f.term[0] === t.m && typeof getTerm === 'function' && getTerm(t.y, f.term[1]) === t.d) return true;
    if (f.week && f.week[0] === t.m && nthWeekday(t, f.week[0], f.week[1], f.week[2]) === t.d) return true;
    if (f.lunar && l) for (k = 0; k < f.lunar.length; k++) if (f.lunar[k][0] === l.IMonthCn && f.lunar[k][1] === l.IDayCn) return true;
    return false;
  }
  function fill(text, t) {
    return String(text == null ? '' : text)
      .replace(/\{year\}/g, String(t.y))
      .replace(/\{since:(\d{4})\}/g, function (_, y) { return String(Math.max(0, t.y - Number(y))); });
  }
  function bodyText(f, t) {
    if (f.pick && f.pick.length) return fill(f.pick[Math.floor(Math.random() * f.pick.length)], t);
    return fill(f.message || '', t);
  }
  function describe(f) {
    if (f.solar) return f.solar.map(function (p) { return p[0] + ' 月 ' + p[1] + ' 日'; }).join('、');
    if (f.term) return f.term[0] + ' 月第 ' + f.term[1] + ' 个节气';
    if (f.lunar) return f.lunar.map(function (p) { return '农历' + p[0] + p[1]; }).join('、');
    if (f.week) return f.week[0] + ' 月第 ' + f.week[2] + ' 个星期' + '日一二三四五六'.charAt(f.week[1]);
    return '未设置条件';
  }
  function byId(id) {
    for (var i = 0; i < FESTIVALS.length; i++) if (FESTIVALS[i].id === id) return FESTIVALS[i];
    return null;
  }
  function findToday(t) {
    t = t || today();
    var l = lunarOf(t);
    for (var i = 0; i < FESTIVALS.length; i++) if (match(FESTIVALS[i], t, l)) return FESTIVALS[i];
    return null;
  }

  // ---------- 左上角通知卡 ----------
  var toastEl = null;
  var toastTimer = 0;
  function clearToast() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = 0; }
    if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
    toastEl = null;
  }
  function showToast(f, t) {
    t = t || today();
    clearToast();
    var wrap = document.getElementById('festival-toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'festival-toast-wrap';
      wrap.className = 'festival-toast-wrap';
      document.body.appendChild(wrap);
    }
    var type = ICON[f.type] ? f.type : 'success';
    var el = document.createElement('div');
    el.className = 'festival-toast festival-toast--' + type;
    el.setAttribute('role', 'alert');
    el.innerHTML = '<span class="festival-toast__icon">' + ICON[type] + '</span>' +
      '<div class="festival-toast__group"><h2 class="festival-toast__title"></h2><div class="festival-toast__content"></div></div>' +
      '<button type="button" class="festival-toast__close" aria-label="关闭">×</button>';
    el.querySelector('.festival-toast__title').textContent = fill(f.title, t);
    el.querySelector('.festival-toast__content').textContent = bodyText(f, t);
    el.querySelector('.festival-toast__close').addEventListener('click', clearToast);
    wrap.appendChild(el);
    toastEl = el;
    el.classList.add('is-in');
    toastTimer = setTimeout(clearToast, typeof f.duration === 'number' ? f.duration : 10000);
    return el;
  }

  // ---------- 全屏烟花：只在 celebrate 节日按需加载 celebrate.js ----------
  var fxLoading = false;
  function loadFx(cb) {
    if (typeof window.fomalCelebrate === 'function') { cb(); return; }
    if (fxLoading) return;
    fxLoading = true;
    var src = (document.currentScript && document.currentScript.src) || '';
    var base = src ? src.replace(/[^/]*$/, '') : '/assets/js/';
    var s = document.createElement('script');
    s.src = base + 'celebrate.js' + (src.indexOf('?') >= 0 ? src.slice(src.indexOf('?')) : '');
    s.async = true;
    s.onload = function () { fxLoading = false; if (typeof window.fomalCelebrate === 'function') cb(); };
    s.onerror = function () { fxLoading = false; };
    (document.head || document.documentElement).appendChild(s);
  }
  function fireworksColors(f) {
    var arr = (f.colors && f.colors.length) ? f.colors : ['#ffd166', '#ff6b6b', '#4dabf7', '#b197fc', '#69db7c', '#ffa94d'];
    if (document.documentElement.getAttribute('data-theme') !== 'light') return arr;
    return arr.map(function (h) {
      var m = /^#?([0-9a-f]{6})$/i.exec(h || '');
      if (!m) return h;
      return '#' + m[1].match(/../g).map(function (x) { return ('0' + Math.max(0, Math.round(parseInt(x, 16) * 0.62)).toString(16)).slice(-2); }).join('');
    });
  }
  function celebrate(f) {
    if (!f || !f.celebrate) return;
    loadFx(function () { window.fomalCelebrate({ colors: fireworksColors(f) }); });
  }

  function preview(id) {
    var f = byId(id);
    if (!f) {
      try { console.table(FESTIVALS.map(function (x) { return { id: x.id, title: x.title, 什么时候弹: describe(x) }; })); } catch (e) {}
      return null;
    }
    showToast(f);
    celebrate(f);
    return f;
  }

  function check() {
    var t = today();
    var f = findToday(t);
    if (!f) return null;
    var key = dateKey(t);
    try { if (sessionStorage.getItem(STORAGE_KEY) === key) return f; } catch (e) {}
    showToast(f, t);
    celebrate(f);
    try { sessionStorage.setItem(STORAGE_KEY, key); } catch (e) {}
    return f;
  }

  function fromQuery() {
    try {
      var q = new URLSearchParams(location.search).get('festival');
      if (q) return q;
    } catch (e) {}
    var m = /festival=([\w-]+)/.exec(location.hash || '');
    return m ? m[1] : '';
  }

  window.haelcyFestival = { list: FESTIVALS, check: check, preview: preview, describe: describe, today: today, findToday: findToday };
  window.hfPreviewFestival = preview;

  function boot() {
    var id = fromQuery();
    if (id) { preview(id); return; }
    check();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
