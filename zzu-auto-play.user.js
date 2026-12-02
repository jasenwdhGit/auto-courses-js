// ==UserScript==
// @name         郑大网课自动播放监控
// @namespace    https://ols.v.zzu.edu.cn/
// @version      1.1.0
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
    minDuration: 10,       // 视频短于此长度不判完成（防止切换瞬间误判）
    switchGuardMs: 12000,  // 切换/刷新后的完成判定保护期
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
  let switchGuardUntil = 0;
  let playFailStreak = 0;
  let logs = [];

  const $log = (msg, kind) => {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const line = '[' + time + '] ' + msg;
    console.log('[auto-play] ' + line);
    logs.unshift({ line: line, kind: kind || '' });
    if (logs.length > 11) logs.pop();
    renderPanel();
  };

  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  };

  const getVideo = () => document.querySelector('video');

  /* ==================== 课程列表定位 ==================== */
  function findLessons() {
    const seen = {};
    const out = [];
    const nodes = document.querySelectorAll('div, li, tr, span, a, p, td');
    for (const el of nodes) {
      const text = (el.textContent || '').trim();
      if (!/\.mp4/i.test(text) || text.length > 120) continue;
      let hasChild = false;
      for (const c of el.children) {
        if (/\.mp4/i.test(c.textContent || '')) { hasChild = true; break; }
      }
      if (hasChild) continue;
      if (seen[text]) continue;
      seen[text] = 1;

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
    const btns = Array.from(lesson.row.querySelectorAll('button, a'));
    const playBtn = btns.find(b => /^\s*播放\s*$|play/i.test(b.textContent || ''));
    if (playBtn) { playBtn.click(); return true; }
    lesson.el.click();
    return true;
  }

  /* ==================== 播放核心 ==================== */
  // 浏览器自动播放策略会拦截脚本发起的有声 play()。
  // 解决：先静音播放（浏览器允许），成功后再恢复声音；仍失败则点击播放器按钮。
  function tryPlay(v, mode, onDone) {
    if (mode === 'muted') v.muted = true;
    let p = null;
    try { p = v.play(); } catch (e) { /* ignore */ }
    if (!p || typeof p.then !== 'function') {
      onDone && onDone(!v.paused, mode);
      return;
    }
    p.then(() => {
      if (mode === 'muted') {
        setTimeout(() => { try { v.muted = false; } catch (e) {} }, 1000);
      }
      playFailStreak = 0;
      onDone && onDone(true, mode);
    }).catch(() => {
      if (mode === 'direct') {
        tryPlay(v, 'muted', onDone);      // 被拦截 → 静音重试
      } else {
        clickPlayButton(v);               // 还失败 → 点播放器按钮
        onDone && onDone(!v.paused, 'click');
      }
    });
  }

  function clickPlayButton(v) {
    const sels = [
      '.vjs-big-play-button', '.prism-big-play-btn', '.xgplayer-play',
      '[class*=big-play]', '[class*=play-btn]', '[class*=playButton]',
      '[class*=play_button]', '[class*=play-icon]', '.play-btn', '.btn-play',
      'button[aria-label*=play i]', 'button[title*=play i]'
    ];
    for (const s of sels) {
      const els = document.querySelectorAll(s);
      for (const el of els) {
        if (el.getBoundingClientRect().width > 0) { el.click(); return true; }
      }
    }
    const r = v.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (el && el !== v) el.click();
    }
    try { v.click(); } catch (e) {}
    return false;
  }

  function playVideo(v, quiet) {
    if (!v) return;
    tryPlay(v, 'direct', (ok, mode) => {
      if (quiet) return;
      if (ok) {
        const tail = mode === 'muted' ? '（静音绕过浏览器拦截，稍后恢复声音）'
                   : mode === 'click' ? '（点击播放器按钮）' : '';
        $log('播放已启动' + tail, 'ok');
      } else {
        playFailStreak++;
        $log('播放启动失败 ' + playFailStreak + ' 次，下轮继续重试', 'warn');
      }
    });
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
    // 切换后进入保护期，避免视频未加载完时误判完成/异常
    switchGuardUntil = Date.now() + CFG.switchGuardMs;
    currentLesson = next.name;
    reloadCount = 0;
    playFailStreak = 0;
    lastTime = -1;
    lastProgressAt = Date.now();
    clickLesson(next);
    startTries = 0;
    setTimeout(() => autoStart(true), CFG.startDelay);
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

    if (v.error || v.networkState === 3) {
      handleBroken('视频源错误 code=' + ((v.error && v.error.code) || '?'));
      return;
    }

    const t = v.currentTime || 0;
    const dur = v.duration || 0;
    const inGuard = Date.now() < switchGuardUntil;

    // 完成判定加严：时长足够 + 有进度 + 到片尾/ended，且不在切换保护期
    if (!inGuard && dur >= CFG.minDuration && t > 0 && (v.ended || t >= dur - CFG.endGap)) {
      nextLesson();
      return;
    }

    // 进度停滞判定（保护期内不判异常）
    if (!inGuard) {
      if (Math.abs(t - lastTime) > 0.3) {
        lastTime = t;
        lastProgressAt = Date.now();
      } else if (!v.paused && Date.now() - lastProgressAt > CFG.stallMs) {
        handleBroken('播放进度停滞超过 ' + CFG.stallMs / 1000 + ' 秒');
        return;
      }
    }

    // 暂停 → 继续播放
    if (v.paused) {
      $log('检测到暂停 → 继续播放');
      playVideo(v);
      return;
    }

    $log('播放中 ' + fmt(t) + ' / ' + fmt(dur), 'ok');
  }

  function autoStart(quiet) {
    const v = getVideo();
    if (v && !v.paused) {
      if (!quiet) $log('视频已在播放', 'ok');
      return;
    }
    if (v) { playVideo(v, quiet); return; }
    if (startTries++ < 6) {
      const lessons = findLessons();
      const todo = lessons.find(l => l.status === 'todo');
      if (todo) {
        if (!currentLesson) currentLesson = todo.name;
        clickLesson(todo);
      }
      setTimeout(() => autoStart(quiet), CFG.startDelay);
    } else {
      $log('多次尝试仍未加载出视频，停止自动开播', 'warn');
    }
  }

  function start() {
    const lessons = findLessons();
    const todo = lessons.find(l => l.status === 'todo');
    currentLesson = todo ? todo.name : (lessons[0] ? lessons[0].name : '');
    monitoring = true;
    switchGuardUntil = Date.now() + CFG.switchGuardMs;
    lastProgressAt = Date.now();
    lastTime = -1;
    clearInterval(timer);
    timer = setInterval(check, CFG.checkMs);
    $log('监控启动：每 ' + CFG.checkMs / 1000 + ' 秒检查一次', 'ok');
    setTimeout(() => autoStart(), CFG.startDelay);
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
    box.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;width:310px;' +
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
  let bootTries = 0;
  const boot = () => {
    if (findLessons().length || bootTries++ > 15) start();
    else setTimeout(boot, 1000);
  };
  boot();
})();