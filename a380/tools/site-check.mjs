#!/usr/bin/env node
// a380/tools/site-check.mjs (fu/f3-hosting): load the built site from a static server (a380/tools/serve-site.mjs) in
// headless Chrome, cold, and time it; or check it with JavaScript off.
//
//   node a380/tools/site-check.mjs --timing http://127.0.0.1:8741/a380/ [--runs 3] [--profiles desktop,phone,phone-slow]
//   node a380/tools/site-check.mjs --nojs http://127.0.0.1:8741/a380/ --out a380/tmp/site-work
//   node a380/tools/site-check.mjs --layout http://127.0.0.1:8741/a380/ [--out a380/tmp/site-work]
//   node a380/tools/site-check.mjs --interactions http://127.0.0.1:8741/a380/
//
// Layout (fu/f4-hosting; the theme switch): the single page in each theme (?theme=dark, ?theme=light) at 320 × 568, 390 × 844 and 844 × 390 (touch, mobile) and 1280 × 800 and
// 1440 × 900 (mouse): the page, the figure and the switch carry that theme; every site-bar target (the System, Light
// and Dark choices and the Credits link) lies on the page (top ≥ 0), is inside the viewport once scrolled to, and is
// the element at its own centre; touch links are at least 44 px tall; the card (.iso-plate) is not moved by the site
// layer (its rect equals the one with the layer removed) and, with the no-WebGL note shown, the card still ends where
// it ended without it. Exits 1 on any failure. --nojs also checks that the Credits link can be reached.
//
// Timing: each run is a fresh Chrome profile with the cache disabled, navigating to the URL given (index.html follows
// index.html is the figure itself, its theme picked in <head>). Times are from the navigation request: the HTML received,
// DOMContentLoaded, first contentful paint, the figure mounted (window.__a380.controller), and first light: every WebGL
// program linked and GL faded in (glShare ≥ 0.999), the moment the page's lights are whole (the measure turn-check
// reports as "GL ready … after the mount"). Profiles:
//   desktop     1440 × 1100 at DPR 2, no throttling
//   phone       390 × 844 at DPR 3, mobile, 4× CPU throttle, a 4G network (9 Mbps down, 1.5 up, 60 ms RTT)
//   phone-slow  the same on Lighthouse's slow 4G (1.6 Mbps down, 750 kbps up, 150 ms RTT)
// The renderer is printed; a SwiftShader run is flagged. Medians and every run go to stdout and --json file.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";


function chromePath() {
  const candidates = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean);
  const cache = join(homedir(), ".cache/ms-playwright");
  if (existsSync(cache)) for (const dir of readdirSync(cache).sort().reverse()) for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) candidates.push(join(cache, dir, sub));
  return candidates.find((p) => existsSync(p));
}

async function open() {
  const profile = mkdtempSync(join(tmpdir(), "site-check-"));
  const linux = process.platform === "linux" ? ["--no-sandbox", "--use-angle=gl-egl"] : [];
  const chrome = spawn(chromePath(), ["--headless=new", ...linux, "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--hide-scrollbars", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "about:blank"], { windowsHide: true });
  const reap = () => {
    try {
      chrome.kill("SIGKILL");
    } catch {}
  };
  process.on("exit", reap);
  const port = await new Promise((done, fail) => {
    let text = "";
    const timer = setTimeout(() => fail(new Error("Chrome did not start")), 20000);
    chrome.stderr.on("data", (chunk) => {
      text += chunk;
      const m = text.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        done(Number(m[1]));
      }
    });
  });
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = pages.find((p) => p.type === "page" && p.url === "about:blank") ?? await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const problems = [];
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data);
    if (data.id && pending.has(data.id)) {
      pending.get(data.id)(data);
      pending.delete(data.id);
    } else if (data.method === "Runtime.consoleAPICalled" && /error|warning/.test(data.params.type)) problems.push(`console.${data.params.type}: ${data.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300)}`);
    else if (data.method === "Runtime.exceptionThrown") problems.push(`exception: ${data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text}`.slice(0, 300));
    else if (data.method === "Network.loadingFailed" && !/net::ERR_ABORTED/.test(data.params.errorText)) problems.push(`request failed: ${data.params.errorText}`);
    else if (data.method === "Network.responseReceived" && data.params.response.status >= 400) problems.push(`HTTP ${data.params.response.status} ${data.params.response.url}`);
  };
  await new Promise((done) => (socket.onopen = done));
  const send = (method, params = {}) =>
    new Promise((done) => {
      const call = ++id;
      pending.set(call, done);
      socket.send(JSON.stringify({ id: call, method, params }));
    });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const close = async () => {
    // Let Chrome release the temporary profile before removing it, especially on Windows.
    if (chrome.exitCode === null && socket.readyState === WebSocket.OPEN) {
      await new Promise((done) => {
        const timer = setTimeout(done, 3000);
        chrome.once("exit", () => {
          clearTimeout(timer);
          done();
        });
        send("Browser.close");
      });
    }
    socket.close();
    reap();
    process.off("exit", reap);
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {}
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Network.enable");
  await send("Network.setCacheDisabled", { cacheDisabled: true });
  return { send, evaluate, close, problems };
}

// recorded in every document from its start: absolute times (epoch ms) of the milestones
const PROBE = `(() => {
  const T = (window.__siteT = { origin: performance.timeOrigin, href: location.href });
  const now = () => performance.timeOrigin + performance.now();
  try { new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.name === "first-contentful-paint") T.fcp = performance.timeOrigin + e.startTime; }).observe({ type: "paint", buffered: true }); } catch {}
  document.addEventListener("DOMContentLoaded", () => (T.dcl = now()));
  const tick = setInterval(() => {
    const A = window.__a380;
    if (!T.mount && A && A.controller) T.mount = now();
    const g = A && A.glInfo;
    if (!T.light && g && g.pending === 0 && (!g.ok || (A.pv && A.pv.glShare >= 0.999))) { T.light = now(); T.glOk = g.ok; T.renderer = g.renderer; clearInterval(tick); }
  }, 20);
})();`;

const PROFILES = {
  desktop: { width: 1440, height: 1100, scale: 2, mobile: false, cpu: 1, net: null },
  phone: { width: 390, height: 844, scale: 3, mobile: true, cpu: 4, net: { latency: 60, downloadThroughput: (9e6 / 8) | 0, uploadThroughput: (1.5e6 / 8) | 0 } },
  "phone-slow": { width: 390, height: 844, scale: 3, mobile: true, cpu: 4, net: { latency: 150, downloadThroughput: (1.6e6 / 8) | 0, uploadThroughput: (750e3 / 8) | 0 } },
};

async function timing(url, runs, names, jsonOut) {
  const all = {};
  for (const name of names) {
    const P = PROFILES[name];
    all[name] = [];
    for (let r = 0; r < runs; r++) {
      const b = await open();
      await b.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
      await b.send("Emulation.setDeviceMetricsOverride", { width: P.width, height: P.height, deviceScaleFactor: P.scale, mobile: P.mobile });
      if (P.mobile) await b.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      if (P.cpu > 1) await b.send("Emulation.setCPUThrottlingRate", { rate: P.cpu });
      if (P.net) await b.send("Network.emulateNetworkConditions", { offline: false, ...P.net });
      const t0 = Date.now();
      await b.send("Page.navigate", { url });
      let T = null;
      for (let waited = 0; waited < 180000; waited += 250) {
        await new Promise((d) => setTimeout(d, 250));
        T = await b.evaluate("window.__siteT && window.__siteT.light ? JSON.stringify({ ...window.__siteT, nav: performance.getEntriesByType('navigation')[0]?.toJSON() }) : null").catch(() => null);
        if (T) break;
      }
      if (!T) {
        console.log(`${name} run ${r + 1}: no first light in 180 s · ${b.problems.join(" | ")}`);
        await b.close();
        continue;
      }
      T = JSON.parse(T);
      const n = T.nav;
      const at = (abs) => (abs ? Math.round(abs - t0) : null);
      const row = {
        html: at(T.origin + n.responseEnd),
        dcl: at(T.dcl),
        fcp: at(T.fcp),
        mount: at(T.mount),
        light: at(T.light),
        lightAfterMount: T.mount ? Math.round(T.light - T.mount) : null,
        transfer: n.transferSize,
        encoded: n.encodedBodySize,
        decoded: n.decodedBodySize,
        page: T.href.replace(/^.*\//, ""),
        renderer: T.renderer,
        glOk: T.glOk,
        problems: [...b.problems],
      };
      all[name].push(row);
      console.log(`${name} run ${r + 1}: ${row.page} · HTML received ${row.html} ms (${(row.transfer / 1024).toFixed(0)} KB on the wire, ${(row.decoded / 1024).toFixed(0)} KB) · DOMContentLoaded ${row.dcl} · first contentful paint ${row.fcp} · mounted ${row.mount} · first light ${row.light} ms (${row.lightAfterMount} after the mount) · ${row.renderer ?? "no WebGL"}${/SwiftShader/i.test(row.renderer ?? "") ? " (SWIFTSHADER)" : ""}${row.problems.length ? ` · ${row.problems.join(" | ")}` : " · clean"}`);
      await b.close();
    }
    const med = (key) => {
      const v = all[name].map((x) => x[key]).filter((x) => x != null).sort((a, b) => a - b);
      return v.length ? v[(v.length - 1) >> 1] : null;
    };
    if (all[name].length) console.log(`${name} median of ${all[name].length}: HTML ${med("html")} ms · DCL ${med("dcl")} · FCP ${med("fcp")} · mounted ${med("mount")} · first light ${med("light")} ms (${med("lightAfterMount")} after the mount)`);
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ url, runs, at: new Date().toISOString(), profiles: PROFILES, results: all }, null, 1));
}

const failures = [];

const VIEWPORTS = [
  ["320x568", 320, 568, true],
  ["390x844", 390, 844, true],
  ["844x390", 844, 390, true],
  ["1280x800", 1280, 800, false],
  ["1440x900", 1440, 900, false],
];
// measured in the page: the bar's links (on the page, in view once scrolled to, hit at their centre, height), the card's
// rect at scroll 0 with the layer, with the no-WebGL note shown, and with the whole site layer removed
const MEASURE = `(async () => {
  const frame = () => new Promise((d) => requestAnimationFrame(() => requestAnimationFrame(d)));
  const R = (e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height), b: Math.round(r.bottom + scrollY) }; };
  const plate = document.querySelector('.iso-plate');
  const out = { inner: [innerWidth, innerHeight], coarse: matchMedia('(any-pointer: coarse)').matches, links: [] };
  scrollTo(0, 0); await frame();
  out.plate = R(plate);
  for (const a of document.querySelectorAll('.site-bar a, .site-theme label')) {
    const page = R(a);
    a.scrollIntoView({ block: 'center' }); await frame();
    const r = a.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    out.links.push({ text: a.textContent, page, inView: r.top >= -0.5 && r.left >= -0.5 && r.bottom <= innerHeight + 0.5 && r.right <= innerWidth + 0.5, rect: [r.x, r.y, r.right, r.bottom].map((v) => Math.round(v * 10) / 10), scroll: scrollY, hit: !!hit && (hit === a || a.contains(hit)), h: Math.round(r.height) });
  }
  scrollTo(0, 0); await frame();
  const nogl = document.getElementById('site-nogl');
  nogl.hidden = false; await frame(); out.plateNogl = R(plate); out.nogl = R(nogl); nogl.hidden = true;
  const layer = [...document.querySelectorAll('.site-bar, .site-note')];
  const marks = layer.map((e) => { const m = document.createComment('site'); e.replaceWith(m); return [m, e]; });
  await frame(); out.plateBare = R(plate);
  for (const [m, e] of marks) m.replaceWith(e);
  await frame();
  return JSON.stringify(out);
})()`;

async function layout(url, out) {
  mkdirSync(out, { recursive: true });
  const base = url.replace(/[^/]*$/, "");
  // the single page in each theme (the theme switch: ?theme= picks and stores it)
  for (const page of ["?theme=dark", "?theme=light"])
    for (const [name, width, height, touch] of VIEWPORTS) {
      const b = await open();
      await b.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: touch ? 3 : 1, mobile: touch });
      if (touch) await b.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await b.send("Page.navigate", { url: base + page });
      let ready = false;
      for (let waited = 0; waited < 120000 && !ready; waited += 250) {
        await new Promise((d) => setTimeout(d, 250));
        ready = await b.evaluate("!!(window.__a380 && window.__a380.controller && document.fonts && document.fonts.status === 'loaded')").catch(() => false);
      }
      const where = `${page} ${name}${touch ? " touch" : ""}`;
      if (!ready) {
        failures.push(`${where}: the figure did not mount in 120 s`);
        await b.close();
        continue;
      }
      await new Promise((d) => setTimeout(d, 600));
      const m = JSON.parse(await b.evaluate(MEASURE));
      const bad = [];
      if (m.links.length !== 4) bad.push(`${m.links.length} site-bar targets, not 4 (System, Light, Dark, Credits)`);
      const want = page.split("=")[1];
      const themes = await b.evaluate("document.body.dataset.theme + ' ' + document.querySelector('.a3-theme-host').dataset.theme + ' ' + (document.querySelector('input[name=a3-theme]:checked') || {}).value");
      if (themes !== `${want} ${want} ${want}`) bad.push(`theme: page, figure and switch read ${themes}, not ${want}`);
      for (const l of m.links) {
        if (l.page.y < 0) bad.push(`${l.text} above the page (top ${l.page.y})`);
        if (!l.inView) bad.push(`${l.text} not inside the viewport when scrolled to (at ${l.rect.join(',')} scrolled ${l.scroll})`);
        if (!l.hit) bad.push(`${l.text} not the element at its centre`);
        if (touch && l.h < 44) bad.push(`${l.text} ${l.h} px tall (< 44)`);
      }
      if (touch && !m.coarse) bad.push("touch emulation did not give any-pointer: coarse");
      const same = (p, q) => p.x === q.x && p.y === q.y && p.w === q.w && p.h === q.h;
      if (!same(m.plate, m.plateBare)) bad.push(`the site layer moves the card: ${JSON.stringify(m.plate)} against ${JSON.stringify(m.plateBare)} without it`);
      if (!same(m.plateNogl, m.plate)) bad.push(`the no-WebGL note moves the card: ${JSON.stringify(m.plateNogl)} against ${JSON.stringify(m.plate)}`);
      const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.min(4000, Math.max(height, m.links.reduce((y, l) => Math.max(y, l.page.b), 0) + 24)), scale: 1 } });
      const file = join(out, `layout-${page.split("=")[1]}-${name}.png`);
      writeFileSync(file, Buffer.from(shot.result.data, "base64"));
      if (b.problems.length) bad.push(...b.problems);
      console.log(`${where}: plate ${m.plate.x},${m.plate.y} ${m.plate.w}x${m.plate.h} (bottom ${m.plate.b} of ${height}) · links ${m.links.map((l) => `${l.text}@${l.page.x},${l.page.y} ${l.page.w}x${l.h}${l.inView && l.hit ? "" : " (!)"}`).join(", ")} · no-WebGL note at ${m.nogl.y}..${m.nogl.b} · ${bad.length ? "FAIL: " + bad.join("; ") : "ok"} · ${file}`);
      for (const x of bad) failures.push(`${where}: ${x}`);
      await b.close();
    }
}

async function nojs(url, out) {
  mkdirSync(out, { recursive: true });
  const base = url.replace(/[^/]*$/, "");
  for (const [name, path, width] of [["index", "", 1440], ["phone", "", 390]]) {
    const b = await open();
    await b.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: width < 600 });
    await b.send("Emulation.setScriptExecutionDisabled", { value: true });
    await b.send("Page.navigate", { url: base + path });
    await new Promise((d) => setTimeout(d, 3000));
    const credits = await b.evaluate(`(() => { const a = [...document.querySelectorAll('a[href="credits.html"]')].find((e) => e.offsetParent); if (!a) return 'no Credits link shown'; a.scrollIntoView({ block: 'center' }); const r = a.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return hit && (hit === a || a.contains(hit)) ? 'ok' : 'Credits link covered or off screen'; })()`);
    if (credits !== "ok") failures.push(`nojs ${name}: ${credits}`);
    await b.evaluate("scrollTo(0, 0)");
    const info = await b.evaluate("JSON.stringify({ credits: " + JSON.stringify(credits) + ", href: location.href, noscriptShown: [...document.querySelectorAll('.site-note, .card')].filter((e) => e.offsetParent).map((e) => e.textContent.slice(0, 60)), figure: document.querySelector('.iso-figure') ? getComputedStyle(document.querySelector('.iso-figure')).display : null, imgs: [...document.images].filter((i) => i.offsetParent).map((i) => i.naturalWidth + 'x' + i.naturalHeight) })");
    const shot = await b.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(join(out, `nojs-${name}.png`), Buffer.from(shot.result.data, "base64"));
    console.log(`nojs ${name}: ${info} · ${b.problems.length ? b.problems.join(" | ") : "clean"} · ${join(out, `nojs-${name}.png`)}`);
    await b.close();
  }
}

// Runs in the page. Drive the actual controls and follow state changes instead of assuming a frame rate.
async function checkInteractions() {
  const assert = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const until = async (test, message) => {
    const start = performance.now();
    while (!test()) {
      assert(performance.now() - start < 45000, message);
      await new Promise((done) => setTimeout(done, 40));
    }
  };
  const choose = (value) => document.querySelector('input[name="a3-theme"][value="' + value + '"]').click();
  const hosts = () => document.querySelectorAll(".a3-theme-host");
  const showing = (t) => window.__a380Figure?.theme === t && document.body.dataset.theme === t && hosts().length === 1;
  const checkClip = (host) => {
    const id = host.querySelector('clipPath[id^="a3-dk-clip"]')?.id;
    const ref = host.querySelector(".a3-dk-base")?.parentElement.getAttribute("clip-path");
    assert(id && ref === "url(#" + id + ")" && host.contains(document.getElementById(id)), "deck lost its circular clip");
  };
  await until(() => showing("dark"), "early System selection was lost");
  assert(window.__early && localStorage.getItem("a380-theme") === "system", "early selection was not saved");
  const old = window.__a380Figure;
  const host = hosts()[0];
  const { A3 } = old;
  if (!A3.pv.paused) A3.actions.pause();
  const seats = () => A3.inspect.step(1, "upper");
  // A camera-only move through the open cabin exercises the cached geometry, its
  // blend and stencil commands, and the parts newly visible at the edge of the view.
  const checkPan = () => {
    const c = A3.canvas;
    const gp = c?.glContexts?.[0];
    if (!gp) return;
    const gl = gp.gl;
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    const vb = host.querySelector('svg[data-live="deck"]').viewBox.baseVal;
    const [x, y] = A3.controller.viewMap(vb.width / 2, vb.height / 2);
    const zoom = c.base()[0] / (c.fit * c.ratio);
    const draw = (pixels) => {
      const ops = c.paint().ops;
      gp.commit();
      if (pixels) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return ops;
    };
    const cached = new Uint8Array(w * h * 4);
    const fresh = new Uint8Array(cached.length);
    try {
      c.setView(zoom, x, y);
      draw();
      draw();
      c.setView(zoom, x + 7.25, y - 2.5);
      const replayed = draw(cached);
      gp.runCopy = undefined;
      assert(draw(fresh) > replayed, "camera pan did not reuse any drawing");
      assert(gl.getError() === gl.NO_ERROR, "WebGL error drawing the upper deck");
      // Moving in the vertex shader rounds a few edge samples differently from
      // transforming in JS. A misplaced part or a stale buffer changes whole regions.
      let different = 0;
      for (let i = 0; i < fresh.length; i++) if (Math.abs(cached[i] - fresh[i]) > 8) different++;
      assert(fresh.some(Boolean) && different < w * h * 0.001, "cached pan differs from fresh drawing");
    } finally {
      delete gp.runCopy;
      c.setView(zoom, x, y);
      draw();
    }
  };
  const checkUpper = () => {
    const { controller } = A3;
    assert(A3.pv.cabin === 1 && controller.values["cut.up"] > 0, "zoom arrived before the upper roof opened");
    // The business and economy seat blocks share a destination. Check their actual projected bounds.
    const map = host.querySelector('svg[data-live="deck"] .a3-zoom').getScreenCTM();
    const stage = host.querySelector(".a3-stage").getBoundingClientRect();
    const plate = host.querySelector(".iso-plate").getBoundingClientRect();
    const bays = new Set();
    for (const run of controller.scene().runs) {
      const match = /^cabin\.(u|uy)\..*\.(seat|pan)$/.exec(run.name);
      if (!match) continue;
      bays.add(match[1]);
      const [x0, y0, x1, y1] = controller.frames()[run.index].box;
      const a = new DOMPoint(x0, y0).matrixTransform(map);
      const b = new DOMPoint(x1, y1).matrixTransform(map);
      for (const clip of [stage, plate]) assert(a.x >= clip.left && b.x <= clip.right && a.y >= clip.top && b.y <= clip.bottom, `${run.name} outside Upper deck`);
    }
    assert(bays.size === 2, "missing an upper-deck seating area");
  };
  const upper = A3.inspect.views.find((v) => v.id === "upper");
  A3.tick(A3.controller.scene().P.azimuth - upper.bearing + 4);
  seats();
  seats();
  const opening = old.snapshot().transit;
  assert(opening?.from === null, "reselecting seats replaced an active zoom");
  assert(opening.dTurn === 0, "a four-degree turn delayed the start of the zoom");
  await until(() => A3.pv.zoom === 4, "seats did not settle");
  checkUpper();
  checkPan();
  seats();
  assert(!old.snapshot().transit, "reselecting seats restarted the zoom");
  A3.inspect.leave();
  await until(() => A3.pv.zoom < 1.05, "Back did not zoom out");
  seats();
  assert(old.snapshot().transit?.direct, "already aligned seats did not use the timed zoom");
  await until(() => A3.pv.zoom === 4, "aligned seats did not settle");
  checkUpper();

  const checkOld = () => {
    assert(host === hosts()[0] && !host.querySelector(".iso-figure").inert, "old controls unavailable");
    assert(window.__a380Figure === old && window.__a380 === A3 && window.__isoTurn?.controller === A3.controller, "old figure lost its hooks");
    checkClip(host);
  };
  choose("light");
  await until(() => hosts().length === 2, "switch did not start");
  checkClip(host);
  choose("system");
  await until(() => showing("dark"), "switch did not cancel");
  checkOld();

  // Fail late, after the new painter and its listeners exist. The old figure must survive a retry.
  let calls = 0;
  const snapshot = old.snapshot;
  old.snapshot = () => {
    if (++calls === 2) throw new Error("site-check simulated handoff failure");
    return snapshot();
  };
  try {
    choose("light");
    await until(() => calls === 2 && showing("dark"), "switch did not recover");
  } finally {
    old.snapshot = snapshot;
  }
  checkOld();
  assert(localStorage.getItem("a380-theme") === "system" && document.querySelector('input[value="system"]').checked, "preference did not recover");
  choose("light");
  await until(() => showing("light"), "retry did not finish");
  checkClip(hosts()[0]);
  const { pv, canvas, glInfo } = window.__a380;
  await until(() => !glInfo?.pending, "lighting programs did not finish compiling after retry");
  assert(pv.paused && pv.inspect === "upper" && pv.zoom === 4, "retry lost the paused view");
  assert(Path2D === window.__nativePath, "a painter changed the global Path2D");
  assert(!canvas?.glStats?.some((s) => s.unsupported.includes("native Path2D")), "WebGL missed a recorded path");
  // The hosted painter can start with no airframe DOM. Export must still
  // restore the live paths, per-part fades and all the wheel hubs on demand.
  const plan = window.__a380.data.plan;
  if (plan) {
    const controller = window.__a380.controller;
    const indices = controller.orderIndex("airframe");
    assert(indices.length === Object.keys(plan.parts).length, "incomplete airframe drawing");
    const svg = canvas.exportSvg({ gl: false, background: false });
    const root = controller.node(controller.scene().runs[indices[0]].name).parentElement;
    assert(root.children.length === indices.length && root.querySelector(".a3-fd"), "incomplete SVG export");
    assert(root.querySelectorAll("[data-hub]").length === plan.hubs.length, "missing wheel hubs");
    assert(svg.includes('data-layer="airframe"') && !/ d="\d+"/.test(svg), "unresolved SVG path reference");
  }
  return (canvas?.painter ?? "canvas") + " painter, " + (glInfo?.ok ? "WebGL lights" : "fallback lights");
}

// Use native capture. Sample both angles when their events arrive so a
// still-settling camera doesn't change the expected turn between events.
async function checkDrag(b) {
  const [x, to, y] = await b.evaluate(`(() => {
    const { controller, pv } = window.__a380;
    const stage = document.querySelector(".a3-stage");
    const r = stage.getBoundingClientRect();
    const angle = e => controller.angleAt(e.clientX, e.clientY, 0, "air");
    stage.addEventListener("pointerdown", e => {
      const start = pv.turn;
      const from = angle(e);
      const follow = move => {
        const target = start + angle(move) - from;
        window.__dragFrame = new Promise(done => requestAnimationFrame(() =>
          done(Math.abs(target - start) > 1.5 && Math.abs(controller.values.air - target) < 1e-6)));
      };
      stage.addEventListener("pointermove", follow);
      stage.addEventListener("pointerup", () => stage.removeEventListener("pointermove", follow), { once: true });
    }, { once: true });
    return [r.left + r.width * 0.3, r.left + r.width * 0.65, r.top + r.height * 0.7];
  })()`);
  const mouse = (type, x, buttons) => b.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1 });
  await mouse("mousePressed", x, 1);
  await mouse("mouseMoved", to, 1);
  const followed = await b.evaluate("window.__dragFrame");
  if (!followed) throw new Error("aircraft did not follow the pointer on the next frame");
  // Settle the camera immediately, keeping capture throughout. An idle
  // pointer should allow the full-resolution frame, then wake on the next move.
  await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const rested = await b.evaluate(`(async () => {
    const { quality } = window.__a380;
    const until = performance.now() + 2000;
    while (quality.rest < 7 && performance.now() < until) await new Promise(requestAnimationFrame);
    window.__dragFrame = null;
    return quality.rest >= 7;
  })()`);
  if (!rested) throw new Error("stationary pointer kept the aircraft in motion");
  const next = x + 0.75 * (to - x);
  await mouse("mouseMoved", next, 1);
  const resumed = await b.evaluate("window.__dragFrame");
  await mouse("mouseReleased", next, 0);
  if (!resumed) throw new Error("aircraft did not wake on the first move after a hold");
}

async function interactions(url) {
  const b = await open();
  try {
    await b.send("Emulation.setDeviceMetricsOverride", { width: 840, height: 800, deviceScaleFactor: 1, mobile: false });
    await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "no-preference" }] });
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.__nativePath = Path2D;
      document.addEventListener("readystatechange", () => {
        if (document.readyState !== "interactive") return;
        window.__early = !window.__a380Figure;
        document.querySelector('input[name="a3-theme"][value="system"]').click();
      });` });
    const page = new URL(url);
    page.searchParams.set("theme", "light");
    await b.send("Page.navigate", { url: page.href });
    for (let i = 0; i < 300 && !(await b.evaluate("window.__early")); i++) await new Promise((done) => setTimeout(done, 50));
    const { result } = await b.send("Runtime.evaluate", { expression: `(${checkInteractions})()`, awaitPromise: true, returnByValue: true });
    if (result?.exceptionDetails || !result?.result?.value) failures.push(result?.exceptionDetails?.exception?.description || "interaction check did not run");
    else {
      await checkDrag(b);
      console.log(`Inspect, theme cancellation, recovery, retry and dragging passed (${result.result.value})`);
    }
    failures.push(...b.problems.filter((p) => !p.includes("site-check simulated handoff failure")));
  } finally {
    await b.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const value = (flag, fallback) => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : fallback;
  };
  if (argv.includes("--timing")) await timing(value("--timing"), Number(value("--runs", 3)), value("--profiles", "desktop,phone,phone-slow").split(","), value("--json", null));
  else if (argv.includes("--nojs")) await nojs(value("--nojs"), value("--out", "a380/tmp/site-work"));
  else if (argv.includes("--layout")) await layout(value("--layout"), value("--out", "a380/tmp/site-work"));
  else if (argv.includes("--interactions")) await interactions(value("--interactions"));
  else console.log("usage: site-check.mjs --timing <url> [--runs 3] [--profiles desktop,phone,phone-slow] [--json file] | --nojs <url> [--out dir] | --layout <url> [--out dir] | --interactions <url>");
  if (failures.length) {
    console.log(`site-check: FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  if (argv.includes("--layout") || argv.includes("--nojs") || argv.includes("--interactions")) console.log("site-check: passed");
  process.exit(0);
}

// run (at the end, after the constants above are initialised)
if (typeof WebSocket === "undefined" && !process.execArgv.includes("--experimental-websocket")) {
  const child = spawn(process.execPath, ["--experimental-websocket", ...process.argv.slice(1)], { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code) => process.exit(code ?? 1));
} else await main();
