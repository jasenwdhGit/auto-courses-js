// ==UserScript==
// @name         郑大网课自动播放监控
// @namespace    https://ols.v.zzu.edu.cn/
// @version      1.0.0
// @description  每 15 秒检查播放状态：暂停续播 / 异常刷新重播 / 完成自动下一节
// @author       WorkBuddy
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

  const $log = (msg, kind) => {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const line = '[' + time + '] ' + msg;
    console.log('[auto-play] ' + line);
    logs.unshift({ line: line, kind: kind || '' });
    if (logs.length > 9) logs.pop();
    renderPanel();
  };

  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  };

  const getVideo = () => document.querySelector('video');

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
      const scopeText = row.textContent || '';
      const status = /未完成/.test(scopeText) ? 'todo'
                   : /已完成/.test(scopeText) ? 'done' : 'unknown';
      out.push({ name: text, el: el, row: row, status: status });
    }
    return out;
  }

  function clickLesson(lesson) {
    // 优先点击该行内的"播放"按钮
    const btns = Array.from(lesson.row.querySelectorAll('button, a'));
    const playBtn = btns.find(b => /^\s*播放\s*$|play/i.test(b.textContent || ''));
    if (playBtn) { playBtn.click(); return true; }
    lesson.el.click();
    return true;
  }

  /* ==================== 核心动作 ==================== */
  function playVideo(v) {
    if (!v) return;
    try {
      const p = v.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // 浏览器拦截自动播放时，回退为点击播放器中央按钮
          const big = document.querySelector('.vjs-big-play-button, .prism-big-play-btn, [class*=big-play], [class*=play-btn]');
          if (big) big.click(); else v.click();
        });
      }
    } catch (e) {
      v.click();
    }
  }

  function nextLesson() {
    const lessons = findLessons();
    const next = lessons.find(l => l.status === 'todo');
    if (!next) {
      $log('所有课程均已完成，停止监控', 'ok');
      stop();
      return;
    }
    $log('本节完成 → 切换下一节：' + next.name.slice(0, 40), 'ok');
    currentLesson = next.name;
    reloadCount = 0;
    clickLesson(next);
    startTries = 0;
    setTimeout(autoStart, CFG.startDelay);
  }

  function handleBroken(reason) {
    const n = reloadCount + 1;
    if (n > CFG.maxReloads) {
      $log('异常（' + reason + '），本课已刷新 ' + CFG.maxReloads + ' 次，停止以免死循环', 'err');
      stop();
      return;
    }
    reloadCount = n;
    $log('异常（' + reason + '）→ 刷新页面重播 ' + n + '/' + CFG.maxReloads, 'err');
    location.reload();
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
    const dur = v.duration || 0;

    // 完成： ended 或进度到片尾
    if (v.ended || (dur > 0 && t >= dur - CFG.endGap)) {
      nextLesson();
      return;
    }

    // 进度停滞判定（仅在应播放状态下）
    if (Math.abs(t - lastTime) > 0.3) {
      lastTime = t;
      lastProgressAt = Date.now();
    } else if (!v.paused && Date.now() - lastProgressAt > CFG.stallMs) {
      handleBroken('播放进度停滞超过 ' + CFG.stallMs / 1000 + ' 秒');
      return;
    }

    // 暂停 → 继续播放
    if (v.paused) {
      $log('检测到暂停 → 继续播放');
      playVideo(v);
      return;
    }

    $log('播放中 ' + fmt(t) + ' / ' + fmt(dur), 'ok');
  }

  function autoStart() {
    const v = getVideo();
    if (v && !v.paused) { $log('视频已在播放', 'ok'); return; }
    if (v) {
      playVideo(v);
      $log('已自动开始播放', 'ok');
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

  function start() {
    const lessons = findLessons();
    const todo = lessons.find(l => l.status === 'todo');
    currentLesson = todo ? todo.name : (lessons[0] ? lessons[0].name : '');
    monitoring = true;
    lastProgressAt = Date.now();
    clearInterval(timer);
    timer = setInterval(check, CFG.checkMs);
    $log('监控启动：每 ' + CFG.checkMs / 1000 + ' 秒检查一次', 'ok');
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
      '<div style="padding:8px 10px;background:#2b2f38;border-bottom:1px solid #444;display:flex;align-items:center;gap:6px">' +
        '<span style="font-weight:600">网课自动播放</span>' +
        '<span id="zap-dot" style="width:8px;height:8px;border-radius:50%;background:#4caf50"></span>' +
        '<span style="flex:1"></span>' +
        '<button id="zap-toggle" style="cursor:pointer;border:0;background:#3a4150;color:#fff;border-radius:4px;padding:2px 8px">暂停</button>' +
        '<button id="zap-next" style="cursor:pointer;border:0;background:#3a4150;color:#fff;border-radius:4px;padding:2px 8px">下一节</button>' +
      '</div>' +
      '<div id="zap-body" style="padding:8px 10px"></div>';
    document.body.appendChild(box);
    document.getElementById('zap-toggle').onclick = () => {
      if (monitoring) { stop(); } else { start(); }
      document.getElementById('zap-toggle').textContent = monitoring ? '暂停' : '继续';
    };
    document.getElementById('zap-next').onclick = () => nextLesson();
    renderPanel();
  }

  function renderPanel() {
    const body = document.getElementById('zap-body');
    if (!body) return;
    const dot = document.getElementById('zap-dot');
    if (dot) dot.style.background = monitoring ? '#4caf50' : '#9e9e9e';
    const colors = { ok: '#7fd18a', warn: '#e8c56a', err: '#ff8a80' };
    const rows = logs.map(l =>
      '<div style="color:' + (colors[l.kind] || '#c8c8c8') + ';margin:1px 0;word-break:break-all">' + l.line + '</div>'
    ).join('');
    body.innerHTML = rows || '<div style="color:#888">等待检查…</div>';
  }

  /* ==================== 启动 ==================== */
  initPanel();
  // 课程列表可能异步渲染，等列表出现后再启动，最多等 15 秒
  let bootTries = 0;
  const boot = () => {
    if (findLessons().length || bootTries++ > 15) start();
    else setTimeout(boot, 1000);
  };
  boot();
})();
