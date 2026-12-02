// ==UserScript==
// @name         郑大网课自动播放监控
// @namespace    https://ols.v.zzu.edu.cn/
// @version      1.3.2
// @description  每 15 秒检查播放状态：暂停续播 / 异常刷新重播 / 完成自动下一节（含跨章节自动展开目录）；点击事件驱动，适配 Edge 防自动播放策略
// @author       jasenwdh by deepseek
// @match        https://ols.v.zzu.edu.cn/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ==================== 可调参数 ==================== */
  const CFG = {
    checkMs: 15000,        // 检查间隔：15 秒
    stallMs: 45000,        // 进度停滞超过该时长判为异常（卡住/加载失败）
    endGap: 2,             // 距片尾多少秒视为播放完成
    startDelay: 2500,      // 页面就绪后多久自动开播
    maxReloads: 5,         // 同一节课最多自动刷新次数，防止死循环
    clickWaitMs: 1200,     // 点击播放器后等待多久确认是否真的播起来
    muteFallback: true,    // 点击仍被拦截时，是否静音播放兜底（Edge 允许静音自动播放）
    skipDone: true,        // 目录已标记"已完成"但视频没播完时，直接跳到下一课
    doneSkipGapMs: 6000,   // 两次"已完成跳过"之间的最小间隔，防止连续跳课
    panel: true,           // 是否显示右下角控制面板
  };

  /* ==================== 运行状态 ==================== */
  let timer = null;
  let lastTime = -1;
  let lastProgressAt = Date.now();
  let currentLesson = '';
  let reloadCount = 0;
  let monitoring = true;
  let startTries = 0;
  let logs = [];
  let pauseLogged = false;      // 暂停只在状态变化时打印一次，避免刷屏
  let gestureArmed = false;     // 是否已挂上"等待用户手势解锁"的监听
  let mutedByUs = false;        // 是否由本脚本临时静音
  let unseenErr = false;        // 折叠状态下是否有未查看的错误日志

  // 折叠状态持久化（同一域名下刷新后保持上次状态）
  const FOLD_KEY = 'zzu-auto-collapsed';
  let collapsed = (() => {
    try { return localStorage.getItem(FOLD_KEY) === '1'; } catch (e) { return false; }
  })();

  const $log = (msg, kind) => {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const line = '[' + time + '] ' + msg;
    console.log('[auto-play] ' + line);
    logs.unshift({ line: line, kind: kind || '' });
    if (logs.length > 9) logs.pop();
    if (collapsed && kind === 'err') unseenErr = true;   // 折叠时用红点提示有异常
    renderPanel();
  };

  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  };

  const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const getVideo = () => document.querySelector('video');

  /* ==================== 点击模拟 ==================== */
  // 派发完整的指针事件序列，比单发 click 更接近真实操作，命中率更高
  function simulateClick(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2) || 1;
    const y = Math.round(r.top + r.height / 2) || 1;
    const base = {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x, screenY: y, button: 0, detail: 1,
    };
    const seq = [
      ['pointerover', { buttons: 0 }],
      ['pointerenter', { buttons: 0, bubbles: false }],
      ['pointerdown', { buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true }],
      ['mousedown', { buttons: 1 }],
      ['pointerup', { buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }],
      ['mouseup', { buttons: 0 }],
      ['click', { buttons: 0 }],
    ];
    try {
      for (const [type, extra] of seq) {
        const opt = Object.assign({}, base, extra);
        let ev;
        if (type.startsWith('pointer')) {
          ev = new PointerEvent(type, opt);
        } else {
          ev = new MouseEvent(type, opt);
        }
        el.dispatchEvent(ev);
      }
    } catch (e) {
      // 极老内核不支持 PointerEvent 时退回原生 click
      try { el.click(); } catch (_) {}
    }
    return true;
  }

  /* ==================== 播放器按钮定位 ==================== */
  const PLAY_BTN_SEL = [
    '.vjs-big-play-button',          // video.js 中央大按钮
    '.prism-big-play-btn',           // PrismPlayer
    '.vjs-play-control',             // video.js 控制条播放/暂停
    '[class*="big-play"]',
    '[class*="bigPlay"]',
    '[class*="big-play-btn"]',
    '[class*="play-btn"]',
    '[class*="playBtn"]',
    '[class*="play-button"]',
    '[aria-label*="播放"]',
    '[title*="播放"]',
    'button[class*="play"]',
  ].join(',');

  function pickPlayButton(v) {
    const scope = v ? (v.closest('[class*="player"],[class*="video"],[class*="prism"],div') || document) : document;
    // 先在本播放器容器内找，避免点到别的区域
    let list = [];
    try { list = Array.from(scope.querySelectorAll(PLAY_BTN_SEL)); } catch (e) { list = []; }
    if (!list.length) {
      try { list = Array.from(document.querySelectorAll(PLAY_BTN_SEL)); } catch (e) { list = []; }
    }
    // 过滤掉不可见的（大按钮在播放中会 opacity 0 / display none）
    const visible = list.filter(el => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      return true;
    });
    // 大按钮优先，其次控制条
    visible.sort((a, b) => {
      const score = (el) => {
        const c = el.className || '';
        if (/big-play|bigPlay|prism-big/i.test(String(c))) return 0;
        if (/play-control/i.test(String(c))) return 2;
        return 1;
      };
      return score(a) - score(b);
    });
    return visible[0] || null;
  }

  /* ==================== 真实手势解锁 ==================== */
  // 关键：只有真实用户操作才能拿到 user activation。
  // 一旦用户在页面上做过任意交互，Edge 就允许后续脚本调用 play()。
  function armGestureOnce() {
    if (gestureArmed) return;
    gestureArmed = true;
    const unlock = (e) => {
      document.removeEventListener('pointerdown', unlock, true);
      document.removeEventListener('keydown', unlock, true);
      gestureArmed = false;
      const v = getVideo();
      if (!v) return;
      if (mutedByUs) { v.muted = false; mutedByUs = false; }   // 用户操作后顺手恢复声音
      if (v.paused) {
        $log('捕获到用户操作 → 立即播放', 'ok');
        const p = v.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    };
    document.addEventListener('pointerdown', unlock, true);
    document.addEventListener('keydown', unlock, true);
  }

  /* ==================== 核心动作：播放 ==================== */
  // 三条路径依次尝试：
  //   1) 模拟点击播放器按钮 / 视频画面（最贴近真实操作）
  //   2) 延时后仍暂停 → 静音 play() 兜底（Edge 允许 muted 自动播放）
  //   3) 仍失败 → 提示用户点一下页面，并挂手势监听自动续播
  function playVideo(v, fromCheck) {
    if (!v) return;

    // 路径 1：点击
    const btn = pickPlayButton(v);
    if (btn) {
      simulateClick(btn);
      $log('已点击播放器按钮：' + (btn.className || btn.tagName).toString().slice(0, 30), 'ok');
    } else {
      simulateClick(v);
      $log('未找到播放按钮 → 点击视频画面', 'warn');
    }

    // 路径 2：确认是否真的播起来了
    setTimeout(() => {
      if (!v.paused) {
        pauseLogged = false;
        return;
      }
      // 点击没生效（被策略拦下）
      if (CFG.muteFallback) {
        $log('点击被拦截 → 静音兜底播放', 'warn');
        mutedByUs = true;
        v.muted = true;
        const p = v.play();
        if (p && typeof p.catch === 'function') {
          p.then(() => {
            $log('静音播放已启动（点击页面可恢复声音）', 'ok');
            pauseLogged = false;
          }).catch(() => {
            $log('静音播放也被拒绝 → 等待用户操作', 'err');
            armGestureOnce();
          });
        }
        return;
      }
      $log('浏览器拦截自动播放 → 请点击页面任意位置（点一次后即可自动续播）', 'err');
      armGestureOnce();
    }, CFG.clickWaitMs);

    // 路径 3：兜底提示（静音也失败时）
    setTimeout(() => {
      if (v.paused && !gestureArmed) armGestureOnce();
    }, CFG.clickWaitMs + 1500);
  }

  /* ==================== 课程列表定位 ==================== */
  // 找到页面里所有 .mp4 课程项，并向上定位到"最小课程行"容器
  function findLessons() {
    const seen = {};
    const out = [];
    const nodes = document.querySelectorAll('div, li, tr, span, a, p, td');
    for (const el of nodes) {
      const text = (el.textContent || '').trim();
      if (!/\.mp4/i.test(text) || text.length > 120) continue;
      // 跳过还包含子课程的容器，只取最内层
      let hasChild = false;
      for (const c of el.children) {
        if (/\.mp4/i.test(c.textContent || '')) { hasChild = true; break; }
      }
      if (hasChild) continue;
      if (seen[text]) continue;
      seen[text] = 1;

      // 向上找到只含这一节课的最小行容器
      let row = el;
      while (row.parentElement) {
        const parent = row.parentElement;
        const count = ((parent.textContent || '').match(/\.mp4/ig) || []).length;
        if (count > 1) break;
        row = parent;
      }
      // 状态优先取行内 .item-status，避免课程名里恰好含"已完成"三字被误判
      const statusEl = row.querySelector('.item-status');
      const scopeText = statusEl ? (statusEl.textContent || '') : (row.textContent || '');
      // 只有明确"已完成"才算 done；未完成、百分比进度（如 52%）、识别不出的一律 todo
      const status = /已完成/.test(scopeText) ? 'done' : 'todo';
      out.push({ name: text, el: el, row: row, status: status });
    }
    return out;
  }

  /* ==================== 章节目录展开 ==================== */
  // 课程列表是 Element UI 的 el-collapse。折叠的章节 display:none，里面的条目
  // 能被 findLessons() 扫到，但 getBoundingClientRect() 全是 0，点了等于点在 (1,1)，
  // 所以跨章节切课时必须先把这个章节展开。
  function isElementVisible(el) {
    if (!el) return false;
    if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden';
  }

  // 元素是否位于一个处于折叠状态的章节里
  function isInCollapsedChapter(el) {
    let node = el;
    while (node && node !== document.body) {
      if (node.classList && node.classList.contains('el-collapse-item__wrap')) {
        return !isElementVisible(node);
      }
      node = node.parentElement;
    }
    return false;
  }

  // 点开元素所在的章节标题，返回章节名（失败返回空串）
  function expandChapterOf(el) {
    let node = el;
    while (node && node !== document.body) {
      if (node.classList && node.classList.contains('el-collapse-item')) {
        const header = node.querySelector('.el-collapse-item__header');
        if (!header) return '';
        simulateClick(header);
        return (header.textContent || '').trim().slice(0, 20);
      }
      node = node.parentElement;
    }
    return '';
  }

  function clickLesson(lesson, retry) {
    retry = retry || 0;
    const anchor = lesson.row || lesson.el;

    // 目标在折叠章节内：先展开，等折叠动画（约 300ms）结束后再点
    if (retry < 2 && isInCollapsedChapter(anchor)) {
      const title = expandChapterOf(anchor);
      $log('目标在折叠章节「' + title + '」→ 自动展开目录', 'ok');
      setTimeout(() => {
        try { if (anchor.scrollIntoView) anchor.scrollIntoView({ block: 'center' }); } catch (e) {}
        clickLesson(lesson, retry + 1);
      }, 600);
      return true;
    }

    // 优先点击该行内的"播放"按钮
    const btns = Array.from(lesson.row.querySelectorAll('button, a'));
    const playBtn = btns.find(b => /^\s*播放\s*$|play/i.test(b.textContent || ''));
    if (playBtn) { simulateClick(playBtn); return true; }
    simulateClick(lesson.el);
    return true;
  }

  /* ==================== 流程控制 ==================== */
  // why：切换原因，只用于日志，默认是正常播完
  function nextLesson(why) {
    setTimeout(() => {
      const lessons = findLessons();
      // 从当前课之后往下找，避免回头跳到前面漏掉的课；后面没有才全局兜底（排除自己，
      // 防止状态还没刷新成"已完成"时点回同一节）
      const cur = lessons.findIndex(l => l.name === currentLesson);
      const after = cur >= 0 ? lessons.slice(cur + 1) : lessons;
      const next = after.find(l => l.status === 'todo')
                || lessons.find(l => l.status === 'todo' && l.name !== currentLesson);
      if (!next) {
        $log('所有课程均已完成，停止监控', 'ok');
        stop();
        return;
      }
      $log((why || '本节完成') + ' → 切换下一节：' + next.name.slice(0, 40), 'ok');
      currentLesson = next.name;
      reloadCount = 0;
      saveReloadCount(0);   // 换课后重置本课额度
      pauseLogged = false;
      clickLesson(next);
      startTries = 0;
      setTimeout(autoStart, CFG.startDelay);
    }, 800);   // 等列表状态异步刷新，避免又点回已完成的那一节
  }

  /* ==================== 刷新计数（跨刷新保留） ==================== */
  // reloadCount 原来只存内存，location.reload() 后归零，maxReloads 永远触发不了，
  // 卡死的视频会被无限刷新。sessionStorage 在同一个标签页内刷新时保留、关掉标签页自动清空，
  // 正好是"本节课本标签页内已经刷了几次"这个语义。
  const RELOAD_KEY = 'zzu-auto-reload';

  function readReloadCount(lesson) {
    try {
      const d = JSON.parse(sessionStorage.getItem(RELOAD_KEY) || 'null');
      if (d && d.lesson === lesson && typeof d.count === 'number') return d.count;
    } catch (e) {}
    return 0;
  }

  function saveReloadCount(count) {
    try {
      sessionStorage.setItem(RELOAD_KEY, JSON.stringify({ lesson: currentLesson, count: count }));
    } catch (e) {}
  }

  function handleBroken(reason) {
    const n = reloadCount + 1;
    if (n > CFG.maxReloads) {
      $log('异常（' + reason + '），本课已刷新 ' + CFG.maxReloads + ' 次，停止以免死循环', 'err');
      stop();
      return;
    }
    reloadCount = n;
    saveReloadCount(n);   // 必须先落盘，location.reload() 会清空内存
    $log('异常（' + reason + '）→ 刷新页面重播 ' + n + '/' + CFG.maxReloads, 'err');
    location.reload();
  }

  /* ==================== 已完成课跳过 ==================== */
  // 平台是在学习时长达标时就把目录状态改成"已完成"的，此时视频往往还剩一大截。
  // 继续挂着播纯粹空耗时间，所以巡检时顺带看一眼目录：本节若已完成，直接切下一课。
  const doneSkipped = {};        // 已因"已完成"跳过的课，防止同一节反复触发
  let lastDoneSkipAt = 0;        // 上次跳过的时间，用于限制连跳间隔

  function skipIfDone() {
    if (!CFG.skipDone || !monitoring) return false;
    // 当前课名来自脚本自己的点击/切课记录，没记到就无从判断，跳过检查
    if (!currentLesson || doneSkipped[currentLesson]) return false;
    if (Date.now() - lastDoneSkipAt < CFG.doneSkipGapMs) return false;

    const cur = findLessons().find(l => l.name === currentLesson);
    if (!cur || cur.status !== 'done') return false;

    doneSkipped[currentLesson] = 1;
    lastDoneSkipAt = Date.now();
    $log('目录已标记「已完成」→ 跳过本节剩余内容，直接下一课', 'ok');
    nextLesson('本节已完成（目录）');
    return true;
  }

  function check() {
    if (!monitoring) return;
    const v = getVideo();
    if (!v) { $log('未找到 video 元素，等待下次检查', 'warn'); return; }

    // 异常：播放器报错或媒体源丢失
    if (v.error || v.networkState === 3) {
      handleBroken('视频源错误 code=' + ((v.error && v.error.code) || '?'));
      return;
    }

    const t = v.currentTime || 0;
    const dur = (isFinite(v.duration) && v.duration > 0) ? v.duration : 0;

    // 完成： ended 或进度到片尾
    if (v.ended || (dur > 0 && t >= dur - CFG.endGap)) {
      $log('本节播放完成', 'ok');
      nextLesson();
      return;
    }

    // 目录已完成但视频没播完：平台记账早于片尾，剩下的不用再播
    if (skipIfDone()) return;

    // 进度停滞判定（仅在应播放状态下）
    if (Math.abs(t - lastTime) > 0.3) {
      lastTime = t;
      lastProgressAt = Date.now();
      if (mutedByUs && !v.muted) mutedByUs = false;
    } else if (!v.paused && Date.now() - lastProgressAt > CFG.stallMs) {
      handleBroken('播放进度停滞超过 ' + CFG.stallMs / 1000 + ' 秒');
      return;
    }

    // 暂停 → 继续播放
    if (v.paused) {
      if (!pauseLogged) {
        $log('检测到暂停 → 尝试点击续播');
        pauseLogged = true;
      }
      playVideo(v, true);
      return;
    }

    pauseLogged = false;
    $log('播放中 ' + fmt(t) + ' / ' + fmt(dur), 'ok');
  }

  function autoStart() {
    const v = getVideo();
    if (v && !v.paused) { $log('视频已在播放', 'ok'); return; }
    if (v) {
      playVideo(v);
      $log('尝试自动开始播放', 'ok');
      return;
    }
    // 视频元素还没出现：点击第一个"未完成"课程
    if (startTries++ < 6) {
      const lessons = findLessons();
      const todo = lessons.find(l => l.status === 'todo');
      if (todo) {
        if (!currentLesson) currentLesson = todo.name;
        clickLesson(todo);
      }
      setTimeout(autoStart, CFG.startDelay);
    } else {
      $log('多次尝试仍未加载出视频，停止自动开播', 'warn');
    }
  }

  // reset 为 true 表示用户手动点了「继续」，此时重置本课刷新额度
  function start(reset) {
    const lessons = findLessons();
    const todo = lessons.find(l => l.status === 'todo');
    currentLesson = todo ? todo.name : (lessons[0] ? lessons[0].name : '');
    reloadCount = reset ? 0 : readReloadCount(currentLesson);
    saveReloadCount(reloadCount);
    monitoring = true;
    lastProgressAt = Date.now();
    pauseLogged = false;
    clearInterval(timer);
    timer = setInterval(check, CFG.checkMs);
    $log('监控启动：每 ' + CFG.checkMs / 1000 + ' 秒检查一次', 'ok');
    if (reloadCount > 0) {
      $log('本课刷新前已重试 ' + reloadCount + '/' + CFG.maxReloads + ' 次，继续累计', 'warn');
    }
    setTimeout(autoStart, CFG.startDelay);
  }

  function stop() {
    monitoring = false;
    clearInterval(timer);
    renderPanel();
  }

  /* ==================== 控制面板 ==================== */
  function initPanel() {
    if (!CFG.panel) return;
    if (document.getElementById('zzu-auto-panel')) return;
    const box = document.createElement('div');
    box.id = 'zzu-auto-panel';
    box.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;width:300px;' +
      'background:rgba(24,26,32,.94);color:#e8e8e8;border:1px solid #444;border-radius:10px;' +
      'box-shadow:0 6px 24px rgba(0,0,0,.45);font:12px/1.5 -apple-system,Microsoft YaHei,sans-serif;overflow:hidden';
    box.innerHTML =
      '<div id="zap-head" style="padding:8px 10px;background:#2b2f38;border-bottom:1px solid #444;display:flex;align-items:center;gap:6px">' +
        '<span id="zap-title" title="点击折叠 / 展开" style="font-weight:600;cursor:pointer;user-select:none;white-space:nowrap">网课自动播放</span>' +
        '<span id="zap-dot" style="width:8px;height:8px;border-radius:50%;background:#4caf50;cursor:pointer;flex:none"></span>' +
        '<span style="flex:1"></span>' +
        '<button id="zap-play" style="cursor:pointer;border:0;background:#2e7d32;color:#fff;border-radius:4px;padding:2px 8px">播放</button>' +
        '<button id="zap-toggle" style="cursor:pointer;border:0;background:#3a4150;color:#fff;border-radius:4px;padding:2px 8px">暂停</button>' +
        '<button id="zap-next" style="cursor:pointer;border:0;background:#3a4150;color:#fff;border-radius:4px;padding:2px 8px">下一节</button>' +
        '<button id="zap-fold" title="折叠" style="cursor:pointer;border:0;background:#4a5263;color:#fff;border-radius:4px;padding:2px 7px;line-height:1.3">▾</button>' +
      '</div>' +
      '<div id="zap-body" style="padding:8px 10px"></div>';
    document.body.appendChild(box);

    // 按钮不许被压缩，折叠收窄时才能保持一排
    ['zap-play', 'zap-toggle', 'zap-next', 'zap-fold'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) { el.style.flex = '0 0 auto'; el.style.whiteSpace = 'nowrap'; }
    });

    // 标题 / 圆点 / 箭头 三处都能切换折叠
    const toggleFold = () => setCollapsed(!collapsed);
    document.getElementById('zap-title').onclick = toggleFold;
    document.getElementById('zap-dot').onclick = toggleFold;
    document.getElementById('zap-fold').onclick = toggleFold;

    // 这个按钮是最关键的一环：点它属于真实用户手势，点一次即可解锁本页面的自动播放
    document.getElementById('zap-play').onclick = () => {
      const v = getVideo();
      if (!v) { $log('页面上还没有 video 元素', 'warn'); return; }
      if (mutedByUs) { v.muted = false; mutedByUs = false; }
      const p = v.play();
      if (p && typeof p.catch === 'function') {
        p.then(() => $log('手动播放成功（本页已解锁自动播放）', 'ok'))
         .catch((e) => $log('手动播放失败：' + (e && e.name), 'err'));
      }
      pauseLogged = false;
    };

    document.getElementById('zap-toggle').onclick = () => {
      if (monitoring) { stop(); } else { start(true); }
      document.getElementById('zap-toggle').textContent = monitoring ? '暂停' : '继续';
    };
    document.getElementById('zap-next').onclick = () => nextLesson();
    applyCollapse();   // 恢复上次的折叠状态
    renderPanel();
  }

  // 折叠 / 展开：折叠后只留标题栏，面板宽度收窄到刚好放下一排按钮
  function setCollapsed(v) {
    collapsed = !!v;
    if (!collapsed) unseenErr = false;   // 展开即视为已读
    try { localStorage.setItem(FOLD_KEY, collapsed ? '1' : '0'); } catch (e) {}
    applyCollapse();
    renderPanel();
  }

  function applyCollapse() {
    const box = document.getElementById('zzu-auto-panel');
    const head = document.getElementById('zap-head');
    const body = document.getElementById('zap-body');
    const btn = document.getElementById('zap-fold');
    if (body) body.style.display = collapsed ? 'none' : 'block';
    if (btn) {
      btn.textContent = collapsed ? '▸' : '▾';
      btn.title = collapsed ? '展开' : '折叠';
    }
    if (head) head.style.borderBottom = collapsed ? '0' : '1px solid #444';
    if (box) {
      box.style.width = collapsed ? 'auto' : '300px';
      box.style.minWidth = collapsed ? '0' : '';
    }
  }

  function renderPanel() {
    const body = document.getElementById('zap-body');
    if (!body) return;
    const dot = document.getElementById('zap-dot');
    if (dot) {
      dot.style.background = unseenErr ? '#ff5252' : (monitoring ? '#4caf50' : '#9e9e9e');
      dot.style.boxShadow = unseenErr ? '0 0 0 3px rgba(255,82,82,.35)' : 'none';
      dot.title = unseenErr ? '有未查看的异常日志（点击展开）' : (monitoring ? '监控中（点击可折叠）' : '已暂停');
    }
    const colors = { ok: '#7fd18a', warn: '#e8c56a', err: '#ff8a80' };
    const rows = logs.map(l =>
      '<div style="color:' + (colors[l.kind] || '#c8c8c8') + ';margin:1px 0;word-break:break-all">' + esc(l.line) + '</div>'
    ).join('');
    body.innerHTML = rows || '<div style="color:#888">等待检查…</div>';
  }

  /* ==================== 启动 ==================== */
  initPanel();
  // 页面一打开就直接挂手势监听，任何一次真实点击都当作解锁信号
  armGestureOnce();
  // 课程列表可能异步渲染，等列表出现后再启动，最多等 15 秒
  let bootTries = 0;
  const boot = () => {
    if (findLessons().length || bootTries++ > 15) start();
    else setTimeout(boot, 1000);
  };
  boot();
})();